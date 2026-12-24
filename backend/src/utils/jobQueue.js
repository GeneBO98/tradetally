const db = require('../config/database');
const logger = require('./logger');
const marketData = require('./finnhub');
const { PARALLEL_JOB_TYPES } = require('./jobQueueConfig');
const { publishEnrichmentCompleted } = require('../events/enrichmentEvents');
const { scheduleEnrichmentStatusPush } = require('../services/enrichmentStatusPush');

class JobQueue {
  constructor() {
    this.isProcessing = false;
    this.pollTimer = null;
    this.pollInFlight = false;
    // Idle backoff: after idleThreshold consecutive empty polls the interval
    // doubles per empty poll up to maxPollIntervalMs; any claimed job (or an
    // in-process enqueue) resets it to basePollIntervalMs.
    this.basePollIntervalMs = 5000;
    this.maxPollIntervalMs = 30000;
    this.idleThreshold = 6;
    this.consecutiveEmptyPolls = 0;
    this.currentPollIntervalMs = this.basePollIntervalMs;
  }

  /**
   * Add a job to the queue
   * @param {string} type - Job type (cusip_resolution, strategy_classification, news_enrichment, news_backfill, quality_backfill, mae_recalc, leaderboard_update, revenge_analysis, verification_email, password_reset_email, account_lockout_email, support_request_email)
   * @param {object} data - Job data
   * @param {number} priority - Priority (1=highest, 5=lowest)
   * @param {string} userId - User ID for the job
   */
  async addJob(type, data, priority = 3, userId = null) {
    const query = `
      INSERT INTO job_queue (type, data, priority, user_id, status, created_at)
      VALUES ($1, $2, $3, $4, 'pending', CURRENT_TIMESTAMP)
      RETURNING id
    `;
    
    try {
      let serializedData;
      try {
        serializedData = JSON.stringify(data);
      } catch (stringifyError) {
        logger.logError(`Failed to serialize job data: ${stringifyError.message}`);
        logger.logError(`Job data: ${data}`);
        throw new Error(`Cannot serialize job data: ${stringifyError.message}`);
      }
      const result = await db.query(query, [type, serializedData, priority, userId]);
      logger.logImport(`Added job ${result.rows[0].id} of type ${type} to queue`);

      // Start processing if not already running
      this.startProcessing();
      // Wake the owning poller back up to its fast interval
      this.notifyJobEnqueued([type]);

      return result.rows[0].id;
    } catch (error) {
      logger.logError(`Failed to add job to queue: ${error.message}`);
      throw error;
    }
  }

  /**
   * Add multiple jobs in batch
   */
  async addBatchJobs(jobs) {
    if (!jobs || jobs.length === 0) return [];

    const values = [];
    const placeholders = [];
    
    jobs.forEach((job, index) => {
      const baseIndex = index * 5;
      placeholders.push(`($${baseIndex + 1}, $${baseIndex + 2}, $${baseIndex + 3}, $${baseIndex + 4}, $${baseIndex + 5})`);
      values.push(job.type, JSON.stringify(job.data), job.priority || 3, job.userId || null, 'pending');
    });

    const query = `
      INSERT INTO job_queue (type, data, priority, user_id, status)
      VALUES ${placeholders.join(', ')}
      RETURNING id, type
    `;

    try {
      const result = await db.query(query, values);
      logger.logImport(`Added ${result.rows.length} jobs to queue`);

      // Start processing if not already running
      this.startProcessing();
      // Wake the owning pollers back up to their fast interval
      this.notifyJobEnqueued([...new Set(result.rows.map(row => row.type))]);

      return result.rows;
    } catch (error) {
      logger.logError(`Failed to add batch jobs to queue: ${error.message}`);
      throw error;
    }
  }

  /**
   * Notify pollers that new jobs were enqueued in-process so backoff resets
   * and the next poll happens at the fast interval. Types owned by the
   * parallel queue nudge that queue's worker instead of this one.
   */
  notifyJobEnqueued(types = []) {
    try {
      const parallelTypes = types.filter(type => PARALLEL_JOB_TYPES.includes(type));
      const sequentialTypes = types.filter(type => !PARALLEL_JOB_TYPES.includes(type));

      if (sequentialTypes.length > 0) {
        this.resetBackoff();
      }
      if (parallelTypes.length > 0) {
        // Lazy require to avoid a module cycle (parallelJobQueue requires
        // this module inside its job processor)
        const parallelJobQueue = require('./parallelJobQueue');
        for (const type of parallelTypes) {
          parallelJobQueue.nudge(type);
        }
      }
    } catch (error) {
      logger.logError(`Failed to notify pollers of enqueued jobs: ${error.message}`);
    }
  }

  /**
   * Reset idle backoff to the fast polling interval
   */
  resetBackoff() {
    this.consecutiveEmptyPolls = 0;
    const wasSlow = this.currentPollIntervalMs !== this.basePollIntervalMs;
    this.currentPollIntervalMs = this.basePollIntervalMs;
    // If a slow poll is already scheduled, pull it forward. When a poll is
    // in flight its completion handler reschedules using the (now reset)
    // interval, which also covers processMAERecalc re-enqueueing itself.
    if (this.isProcessing && wasSlow && !this.pollInFlight) {
      this.scheduleNextPoll(this.currentPollIntervalMs);
    }
  }

  /**
   * Get next job to process. Job types owned by the parallel queue
   * (see utils/jobQueueConfig.js) are excluded so each type has exactly
   * one owner.
   */
  async getNextJob() {
    const query = `
      UPDATE job_queue
      SET status = 'processing', started_at = CURRENT_TIMESTAMP
      WHERE id = (
        SELECT id FROM job_queue
        WHERE status = 'pending'
          AND NOT (type = ANY($1))
        ORDER BY priority ASC, created_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      RETURNING *
    `;

    try {
      const result = await db.query(query, [PARALLEL_JOB_TYPES]);
      
      if (result.rows[0]) {
        logger.logImport(`Claimed job ${result.rows[0].id} of type ${result.rows[0].type}`);
        return result.rows[0];
      }
      
      // No jobs found - this is normal when queue is empty, don't log it
      return null;
    } catch (error) {
      logger.logError(`[ERROR] Failed to get next job: ${error.message}`);
      return null;
    }
  }

  /**
   * Mark job as completed
   */
  async completeJob(jobId, result = null) {
    const query = `
      UPDATE job_queue 
      SET status = 'completed', completed_at = CURRENT_TIMESTAMP, result = $2
      WHERE id = $1
      RETURNING *
    `;

    try {
      const jobResult = await db.query(query, [jobId, result ? JSON.stringify(result) : null]);
      const job = jobResult.rows[0];
      logger.logImport(`Job ${jobId} completed successfully`);
      
      // Check if this job was for trade enrichment
      if (job && job.data) {
        const data = typeof job.data === 'string' ? JSON.parse(job.data) : job.data;
        const tradesToCheck = new Set();
        
        // Collect all trade IDs that need enrichment status check
        if (data.tradeId) {
          tradesToCheck.add(data.tradeId);
        }
        if (data.tradeIds) {
          data.tradeIds.forEach(id => tradesToCheck.add(id));
        }
        
        // Also check trades affected by CUSIP resolution
        if (result && result.affectedTradeIds) {
          result.affectedTradeIds.forEach(id => tradesToCheck.add(id));
        }
        
        // Check enrichment status for all affected trades
        for (const tradeId of tradesToCheck) {
          await this.checkAndUpdateTradeEnrichmentStatus(tradeId);
        }
      }
    } catch (error) {
      logger.logError(`Failed to complete job ${jobId}: ${error.message}`);
    }
  }

  /**
   * Mark job as failed
   */
  async failJob(jobId, error) {
    const query = `
      UPDATE job_queue 
      SET status = 'failed', completed_at = CURRENT_TIMESTAMP, error = $2, retry_count = retry_count + 1
      WHERE id = $1
    `;

    try {
      const errorMessage = typeof error === 'string' ? error : error.message || JSON.stringify(error);
      await db.query(query, [jobId, errorMessage]);
      logger.logError(`Job ${jobId} failed: ${errorMessage}`);
    } catch (dbError) {
      logger.logError(`Failed to mark job ${jobId} as failed: ${dbError.message}`);
    }
  }

  /**
   * Start processing jobs (self-scheduling poll loop with idle backoff)
   */
  startProcessing() {
    if (process.env.DISABLE_BACKGROUND_JOBS === 'true') return;
    if (this.isProcessing) {
      return;
    }

    this.isProcessing = true;
    this.consecutiveEmptyPolls = 0;
    this.currentPollIntervalMs = this.basePollIntervalMs;
    logger.logImport('[START] Starting job queue processing');

    this.scheduleNextPoll(this.currentPollIntervalMs);

    logger.logImport(`[SUCCESS] Job queue polling started (base ${this.basePollIntervalMs}ms, idle backoff up to ${this.maxPollIntervalMs}ms)`);
  }

  /**
   * Schedule the next poll, replacing any pending timer
   */
  scheduleNextPoll(delayMs) {
    if (!this.isProcessing) return;

    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
    }
    this.pollTimer = setTimeout(() => this.pollOnce(), delayMs);
    if (typeof this.pollTimer.unref === 'function') {
      this.pollTimer.unref();
    }
  }

  /**
   * Run a single poll, adjust backoff based on the outcome, reschedule
   */
  async pollOnce() {
    if (!this.isProcessing) return;

    this.pollInFlight = true;
    let processed = false;
    try {
      processed = await this.processNextJob();
    } catch (error) {
      logger.logError(`[ERROR] Error in job processing: ${error.message}`);
      logger.logError(`Stack trace: ${error.stack}`);
    } finally {
      this.pollInFlight = false;
    }

    if (processed) {
      this.consecutiveEmptyPolls = 0;
      this.currentPollIntervalMs = this.basePollIntervalMs;
    } else {
      this.consecutiveEmptyPolls++;
      if (this.consecutiveEmptyPolls >= this.idleThreshold) {
        this.currentPollIntervalMs = Math.min(this.currentPollIntervalMs * 2, this.maxPollIntervalMs);
      }
    }

    this.scheduleNextPoll(this.currentPollIntervalMs);
  }

  /**
   * Stop processing jobs
   */
  stopProcessing() {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.isProcessing = false;
    logger.logImport('Stopped job queue processing');
  }

  /**
   * Process the next job in queue
   */
  async processNextJob() {
    const job = await this.getNextJob();
    if (!job) {
      return false; // No job found - this is normal, don't log it
    }

    logger.logImport(`[START] Processing job ${job.id} of type ${job.type}`);

    try {
      let data;
      // Handle both string (text) and object (jsonb) data types
      if (typeof job.data === 'string') {
        try {
          data = JSON.parse(job.data);
        } catch (parseError) {
          logger.logError(`Failed to parse job data for job ${job.id}: ${parseError.message}`);
          logger.logError(`Raw job data: ${job.data}`);
          throw new Error(`Invalid job data format: ${parseError.message}`);
        }
      } else if (typeof job.data === 'object' && job.data !== null) {
        // Data is already parsed (jsonb column type)
        data = job.data;
      } else {
        logger.logError(`Unexpected job data type for job ${job.id}: ${typeof job.data}`);
        logger.logError(`Raw job data: ${job.data}`);
        throw new Error(`Unexpected job data type: ${typeof job.data}`);
      }
      let result = null;

      switch (job.type) {
        case 'cusip_resolution':
          result = await this.processCusipResolution(data);
          break;
        case 'strategy_classification':
          result = await this.processStrategyClassification(data);
          break;
        case 'news_backfill':
          result = await this.processNewsBackfill(data);
          break;
        case 'news_enrichment':
          result = await this.processNewsEnrichment(data);
          break;
        case 'quality_backfill':
        case 'quality_backfill_page':
          result = await this.processQualityBackfill(data);
          break;
        case 'mae_recalc':
          result = await this.processMAERecalc(data);
          break;
        case 'option_reclassification':
          result = await require('../services/optionReclassification').reclassify(data.userId);
          break;
        case 'tradingview_side_repair':
          result = await require('../services/tradingViewSideRepair').repair(data.userId);
          break;
        case 'position_repair':
          result = await this.processPositionRepair(data.userId);
          break;
        case 'r_value_backfill':
          result = await this.processRValueBackfill(data);
          break;
        case 'leaderboard_update':
          result = await this.processLeaderboardUpdate(data);
          break;
        case 'revenge_analysis':
          result = await this.processRevengeAnalysis(data);
          break;
        case 'verification_email':
          result = await this.processVerificationEmail(data);
          break;
        case 'password_reset_email':
          result = await this.processPasswordResetEmail(data);
          break;
        case 'account_lockout_email':
          result = await this.processAccountLockoutEmail(data);
          break;
        case 'support_request_email':
          result = await this.processSupportRequestEmail(data);
          break;
        default:
          throw new Error(`Unknown job type: ${job.type}`);
      }

      await this.completeJob(job.id, result);
      logger.logImport(`Job ${job.id} completed successfully`);
      return true; // Job was processed
    } catch (error) {
      logger.logError(`[ERROR] Job ${job.id} failed: ${error.message}`);
      logger.logError(`Stack trace: ${error.stack}`);
      await this.failJob(job.id, error.message);
      return true; // Job was processed (but failed)
    }
  }

  /**
   * Process CUSIP resolution job
   */
  async processCusipResolution(data) {
    const cusipResolver = require('./cusipResolver');
    const { cusips, userId } = data;
    
    logger.logImport(`Resolving ${cusips.length} CUSIPs for user ${userId}`);
    
    // Use the full CusipResolver process which handles mapping storage
    await cusipResolver.processCusipResolution(userId, cusips);
    
    // Return simple success result
    return { success: true, cusipCount: cusips.length };
  }

  /**
   * Process strategy classification job
   */
  async processStrategyClassification(data) {
    const Trade = require('../models/Trade');
    const enrichmentCacheService = require('../services/enrichmentCacheService');
    
    // Handle both single trade and batch formats
    let tradesToProcess = [];
    if (data.tradeIds) {
      // Old batch format
      tradesToProcess = data.tradeIds.map(id => ({ tradeId: id }));
    } else if (data.tradeId) {
      // New single trade format
      tradesToProcess = [data];
    } else {
      throw new Error('No trade ID(s) provided in strategy classification job');
    }
    
    logger.logImport(`Classifying strategies for ${tradesToProcess.length} trades`);
    
    for (const tradeData of tradesToProcess) {
      try {
        // Use provided trade data if available, otherwise fetch from DB
        let trade;
        if (tradeData.symbol && tradeData.entry_time) {
          // Use the provided trade data directly
          trade = {
            id: tradeData.tradeId,
            symbol: tradeData.symbol,
            entry_time: tradeData.entry_time,
            exit_time: tradeData.exit_time,
            entry_price: tradeData.entry_price,
            exit_price: tradeData.exit_price,
            quantity: tradeData.quantity,
            side: tradeData.side,
            pnl: tradeData.pnl,
            hold_time_minutes: tradeData.hold_time_minutes
          };
        } else {
          // Fetch from database
          trade = await Trade.findById(tradeData.tradeId);
        }
        
        // Current-state check: never reclassify trades the user manually
        // controls. Jobs carrying stale trade snapshots (built before a
        // manual bulk edit) lack manual_override, so they fall through to
        // the UPDATE below, whose `manual_override = false` write condition
        // is the authoritative guard.
        // A trade with no entry price has no real hold time to classify.
        if (trade && !trade.manual_override && trade.entry_price !== null &&
            (!trade.strategy || trade.strategy === 'day_trading' ||
            (trade.classification_metadata && JSON.parse(trade.classification_metadata).needsFullClassification))) {
          
          const classification = await Trade.classifyTradeStrategyWithAnalysis(trade);
          
          if (classification && typeof classification === 'object') {
            await db.query(`
              UPDATE trades 
              SET strategy = $1, strategy_confidence = $2, classification_method = $3, classification_metadata = $4
              WHERE id = $5 AND manual_override = false
            `, [
              classification.strategy,
              Math.round((classification.confidence || 0.5) * 100),
              classification.method || 'background_analysis',
              JSON.stringify({
                signals: classification.signals || [],
                holdTimeMinutes: classification.holdTimeMinutes,
                priceMove: classification.priceMove,
                analysisTimestamp: new Date().toISOString(),
                backgroundProcessed: true
              }),
              trade.id
            ]);
            
            logger.logImport(`Updated strategy for trade ${trade.id}: ${classification.strategy} (${Math.round((classification.confidence || 0.5) * 100)}% confidence)`);
            
            // Store the classification data in enrichment cache
            try {
              await enrichmentCacheService.storeTradeEnrichmentData(trade, 'strategy_classification', {
                strategy: classification.strategy,
                confidence: classification.confidence,
                method: classification.method,
                signals: classification.signals,
                api_provider: marketData.providerName || 'finnhub'
              });
            } catch (cacheError) {
              logger.logError(`Failed to cache strategy classification for trade ${trade.id}: ${cacheError.message}`);
            }
          }
        }
      } catch (error) {
        logger.logError(`Failed to classify trade ${tradeData.tradeId}: ${error.message}`);
      }
    }
    
    return { processed: tradesToProcess.length };
  }

  /**
   * Get queue status
   */
  async getQueueStatus() {
    const query = `
      SELECT 
        status,
        COUNT(*) as count,
        MIN(created_at) as oldest_job
      FROM job_queue 
      GROUP BY status
    `;

    try {
      const result = await db.query(query);
      return result.rows;
    } catch (error) {
      logger.logError(`Failed to get queue status: ${error.message}`);
      return [];
    }
  }

  /**
   * Check if all enrichment jobs for a trade are completed and update status
   */
  async checkAndUpdateTradeEnrichmentStatus(tradeId) {
    try {
      // First check if the trade still exists
      const tradeExistsQuery = `SELECT id, user_id FROM trades WHERE id = $1`;
      const tradeExists = await db.query(tradeExistsQuery, [tradeId]);
      
      if (tradeExists.rows.length === 0) {
        logger.logImport(`Trade ${tradeId} no longer exists - skipping enrichment status update`);
        return;
      }
      
      // Check if there are any pending or processing jobs for this trade
      const pendingJobsQuery = `
        SELECT COUNT(*) as pending_count
        FROM job_queue
        WHERE status IN ('pending', 'processing')
        AND (
          (data->>'tradeId' = $1)
          OR (data->'tradeIds' ? $1)
        )
      `;
      
      const pendingResult = await db.query(pendingJobsQuery, [tradeId]);
      const pendingCount = parseInt(pendingResult.rows[0].pending_count);
      
      if (pendingCount === 0) {
        // No pending jobs, update trade enrichment status to completed
        const updateQuery = `
          UPDATE trades
          SET enrichment_status = 'completed',
              enrichment_completed_at = CURRENT_TIMESTAMP
          WHERE id = $1
          AND enrichment_status != 'completed'
        `;
        
        const updateResult = await db.query(updateQuery, [tradeId]);
        
        if (updateResult.rowCount > 0) {
          const userId = tradeExists.rows[0].user_id;
          logger.logImport(`Trade ${tradeId} enrichment completed - all background jobs finished`);
          publishEnrichmentCompleted(userId, [tradeId], 'jobs_finished', 'jobQueue');
          scheduleEnrichmentStatusPush(userId);
        }
      }
    } catch (error) {
      logger.logError(`Failed to update trade enrichment status for ${tradeId}: ${error.message}`);
    }
  }

  /**
   * Clean up jobs for deleted trades
   */
  async cleanupJobsForDeletedTrades() {
    try {
      // Find jobs that reference trades that no longer exist
      const staleJobsQuery = `
        SELECT DISTINCT jq.id, jq.data
        FROM job_queue jq
        WHERE jq.status IN ('pending', 'processing', 'completed')
        AND (
          (jq.data->>'tradeId' IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM trades t WHERE t.id = (jq.data->>'tradeId')::uuid
          ))
        )
      `;
      
      const staleJobs = await db.query(staleJobsQuery);
      
      if (staleJobs.rows.length > 0) {
        // Update these jobs to 'cancelled' status
        const jobIds = staleJobs.rows.map(job => job.id);
        
        await db.query(`
          UPDATE job_queue 
          SET status = 'failed', 
              completed_at = CURRENT_TIMESTAMP,
              error = 'Trade no longer exists'
          WHERE id = ANY($1)
        `, [jobIds]);
        
        logger.logImport(`Cancelled ${staleJobs.rows.length} jobs for deleted trades`);
        return staleJobs.rows.length;
      }
      
      return 0;
    } catch (error) {
      logger.logError(`Failed to cleanup jobs for deleted trades: ${error.message}`);
      return 0;
    }
  }

  /**
   * Process news backfill job
   */
  async processNewsBackfill(data) {
    const newsEnrichmentService = require('../services/newsEnrichmentService');
    const { userId, batchSize = 50, maxTrades = null } = data;

    logger.logImport(`Starting news backfill for user ${userId || 'all users'}`);

    await newsEnrichmentService.backfillTradeNews({
      userId,
      batchSize,
      maxTrades
    });

    return { message: 'News backfill completed' };
  }

  /**
   * Process quality backfill job
   */
  async processQualityBackfill(data) {
    const tradeQualityService = require('../services/tradeQuality.service');
    // Without maxTrades the whole history is covered, one page per job, so a
    // long history does not hold up the rest of the queue. regradeOnly limits
    // the work to trades that already have a grade. Both run as
    // quality_backfill_page, so a pending page never stands in for the full
    // backfill that other repairs queue.
    const { userId, batchSize = 10, maxTrades = null, regradeOnly = false, cursorDate = null, cursorId = null } = data;
    const staleQualityCondition = tradeQualityService.getStaleQualityCondition();
    const cappedLimit = parseInt(maxTrades, 10);
    const paged = !(cappedLimit > 0);
    const tradeLimit = paged ? 100 : cappedLimit;

    logger.logImport(`Starting quality backfill for user ${userId}`);

    // Get trades that need quality grading
    const tradesQuery = `
      SELECT id, symbol, entry_time, entry_price, side, news_sentiment,
             instrument_type, underlying_symbol, strike_price, expiration_date, option_type,
             quality_grade, quality_metrics, trade_date::text AS trade_day
      FROM trades
      WHERE user_id = $1
        AND ${staleQualityCondition}
        AND (instrument_type IS NULL OR instrument_type != 'future')
        ${regradeOnly ? 'AND quality_grade IS NOT NULL' : ''}
        ${cursorId ? 'AND (trade_date, id) < ($2::date, $3::uuid)' : ''}
      ORDER BY trade_date DESC, id DESC
      LIMIT ${tradeLimit}
    `;

    const result = await db.query(tradesQuery, cursorId ? [userId, cursorDate, cursorId] : [userId]);
    const trades = result.rows;

    logger.logImport(`Found ${trades.length} trades to grade for quality`);

    let graded = 0;
    let skipped = 0;

    // Process in batches to avoid overwhelming the Finnhub API
    for (let i = 0; i < trades.length; i += batchSize) {
      const batch = trades.slice(i, i + batchSize);

      for (const trade of batch) {
        try {
          const quality = await tradeQualityService.calculateQuality(
            trade.symbol,
            trade.entry_time,
            trade.entry_price,
            trade.side,
            userId,
            trade.news_sentiment,
            {
              instrumentType: trade.instrument_type,
              underlyingSymbol: trade.underlying_symbol,
              strikePrice: trade.strike_price,
              expirationDate: trade.expiration_date,
              optionType: trade.option_type
            }
          );

          // A failed market-data request must not replace a grade that had
          // more to go on. The trade stays stale, so a later run retries it.
          const known = trade.quality_grade && trade.quality_metrics?.missingMetrics;
          const lostData = Array.isArray(known)
            && quality?.metrics?.missingMetrics?.some(metric => !known.includes(metric));

          if (!lostData && quality && (quality.grade || quality.metrics)) {
            // Update trade with quality data, including partial metrics when
            // coverage is insufficient so a later threshold change can re-grade.
            await db.query(
              `UPDATE trades
               SET quality_grade = $1,
                   quality_score = $2,
                   quality_metrics = $3
               WHERE id = $4`,
              [quality.grade, quality.score, JSON.stringify(quality.metrics), trade.id]
            );
            if (quality.grade) graded++;
            else skipped++;
          } else {
            skipped++;
          }
        } catch (error) {
          logger.logError(`Failed to grade quality for trade ${trade.id}: ${error.message}`);
          skipped++;
        }
      }

      // Add delay between batches to respect API rate limits
      if (i + batchSize < trades.length) {
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }

    if (graded) await require('../services/analyticsCache').invalidate(userId);
    if (paged && trades.length === tradeLimit) {
      const last = trades[trades.length - 1];
      await this.addJob('quality_backfill_page',
        { userId, batchSize, regradeOnly, cursorDate: last.trade_day, cursorId: last.id }, 5, userId);
    }

    logger.logImport(`Quality backfill completed: ${graded} graded, ${skipped} skipped`);
    return { message: `Quality backfill completed: ${graded} graded, ${skipped} skipped` };
  }

  /**
   * Restore missing persisted R values using the same net calculation as a
   * normal trade update. A cursor ensures invalid rows cannot cause retries
   * to loop on the same batch.
   */
  async processRValueBackfill(data) {
    if (!data?.userId) throw new Error('R-value backfill requires a user ID');
    const result = await require('../services/rValueBackfillService')
      .runBatch(data.userId, data.afterId);
    if (result.next_after) {
      await this.addJob('r_value_backfill', {
        userId: data.userId,
        afterId: result.next_after
      }, 4, data.userId);
    }
    return result;
  }

  /**
   * Recalculate persisted MAE/MFE for a user's trades where the fields are
   * NULL. NULL is the system's "needs recalculation" marker, so data-fix
   * migrations invalidate derived values by nulling them and enqueue one of
   * these jobs per affected user (see migration 222).
   *
   * Processes up to maxTrades per run and re-enqueues itself while it is
   * still making progress; a pass with zero successful updates stops the
   * chain so trades whose candle data simply doesn't exist (delisted or
   * too-old symbols) can't cause an infinite requeue loop.
   */
  /**
   * Enqueue an MAE/MFE recalculation for a user, skipping the insert when a
   * pending mae_recalc job for that user already exists (the job sweeps ALL
   * of the user's trades with NULL mae/mfe, so one pending job covers any
   * number of newly created/imported trades).
   */
  async enqueueMAERecalc(userId, { batchSize = 5, maxTrades = 50, importId = null, includePostExit = false } = {}) {
    // Only the generic user-wide root sweep dedupes; import-scoped jobs and
    // already-paginated cursor follow-ups cover different work.
    if (!importId && !includePostExit) {
      const existing = await db.query(
        `SELECT 1 FROM job_queue
         WHERE type = 'mae_recalc'
           AND user_id = $1
           AND status = 'pending'
           AND (data->>'importId') IS NULL
           AND (data->'tradeIds') IS NULL
           AND (data->>'cursorId') IS NULL
         LIMIT 1`,
        [userId]
      );
      if (existing.rows.length > 0) {
        return null;
      }
    }
    return this.addJob('mae_recalc', { userId, batchSize, maxTrades, importId, includePostExit }, 4, userId);
  }

  // Each step stands alone: a failure in one must not keep the owner from
  // hearing about what is left. The job still fails, so it is retried.
  async processPositionRepair(user_id) {
    let failure;
    const repaired = await require('../services/positionRepair').repair(user_id).catch(error => { failure = error; });
    const { open } = await require('../services/splitPositions').applyToTrades({ user_id });
    const { flagged, waiting } = await require('../services/tradeReview').review(user_id, { unresolved: open.filter(item => !item.failed) });
    if (failure) throw failure;
    return { ...repaired, flagged, waiting: waiting + open.filter(item => item.failed).length };
  }

  // Migrations can run while the previous release is still taking jobs. A repair
  // it finished lacks the count of the step a migration added, so run it again.
  async reclaimRepairs() {
    const { rowCount } = await db.query(`UPDATE job_queue j SET status = 'pending', started_at = NULL, completed_at = NULL
      FROM (VALUES ('964_profit_repairs.sql', 'correctProfits'), ('969_index_cfds_and_point_values.sql', 'correctPointValues')) AS added(file, step)
      JOIN migrations m ON m.filename = added.file WHERE j.type = 'position_repair' AND j.status = 'completed'
        AND j.completed_at > m.applied_at - INTERVAL '1 minute' AND NOT COALESCE(j.result ? added.step, false)`);
    return rowCount;
  }

  async processMAERecalc(data) {
    const MAEEstimator = require('./maeEstimator');
    const AnalyticsCache = require('../services/analyticsCache');
    const { resolvePostExitWindow } = require('./postExitWindow');
    const TierService = require('../services/tierService');
    const {
      userId,
      batchSize = 5,
      maxTrades = 50,
      importId = null,
      tradeIds = null,
      includePostExit = false,
      cursorEntryTime = null,
      cursorId = null,
      batchesRun = 0,
      maxBatches = 20,
      consecutiveEmptyBatches = 0,
      maxEmptyBatches = 4
    } = data;

    // MAE/MFE is a Pro feature and every recalc hits market-data APIs, so
    // stop (without re-enqueueing) for users who are not currently Pro.
    // isProUser resolves to true for everyone when billing is disabled.
    if (!(await TierService.isProUser(userId))) {
      logger.logImport(`MAE recalc skipped for user ${userId}: not a Pro user`);
      return { message: 'MAE recalc skipped: user is not Pro', skipped: true };
    }

    const limit = Math.max(1, parseInt(maxTrades, 10) || 50);

    // Post-exit windows are only computed when the enqueue site asks for them
    // (import backfill scoped by importId). A user-wide post-exit sweep would
    // fire candle-API calls for every historical trade that predates the
    // post-exit feature, so the default sweep stays mae/mfe-only.
    const params = [userId];
    let pendingCondition = `
      user_id = $1
      AND entry_time IS NOT NULL AND exit_time IS NOT NULL
      AND exit_time > entry_time
      AND entry_price IS NOT NULL AND exit_price IS NOT NULL
      AND entry_price > 0 AND exit_price > 0
      AND pnl IS NOT NULL
      AND instrument_type IS DISTINCT FROM 'option'
    `;
    if (importId) {
      params.push(importId);
      pendingCondition += ` AND import_id = $${params.length}`;
    }
    // A repair names its trades, so it can redo post-exit values for those
    // without sweeping the user's whole history.
    if (tradeIds) {
      params.push(tradeIds);
      pendingCondition += ` AND id = ANY($${params.length}::uuid[])`;
    }
    pendingCondition += includePostExit
      ? ` AND (mae IS NULL OR mfe IS NULL OR post_exit_mae IS NULL OR post_exit_mfe IS NULL)`
      : ` AND (mae IS NULL AND mfe IS NULL)`;

    // Keyset pagination prevents un-enrichable newest trades (delisted tickers,
    // expired intraday candle windows) from blocking older enrichable trades.
    let pageCondition = pendingCondition;
    const pageParams = [...params];
    if (cursorEntryTime && cursorId) {
      const timeIdx = pageParams.push(cursorEntryTime);
      const idIdx = pageParams.push(cursorId);
      pageCondition += ` AND (entry_time < $${timeIdx} OR (entry_time = $${timeIdx} AND id < $${idIdx}))`;
    }

    const result = await db.query(
      `SELECT id, symbol, entry_time, exit_time, entry_price, exit_price, side,
              pnl, commission, fees, quantity, instrument_type, point_value,
              underlying_asset, contract_size, executions, split_adjusted, mae, mfe,
              post_exit_mae, post_exit_mfe, post_exit_window_override_minutes
       FROM trades
       WHERE ${pageCondition}
       ORDER BY entry_time DESC, id DESC
       LIMIT ${limit}`,
      pageParams
    );
    const trades = result.rows;

    logger.logImport(`MAE recalc: found ${trades.length} trades needing MAE/MFE for user ${userId}${importId ? ` (import ${importId})` : ''}`);

    let updated = 0;
    let skipped = 0;

    for (let i = 0; i < trades.length; i += batchSize) {
      const batch = trades.slice(i, i + batchSize);

      for (const trade of batch) {
        if (!MAEEstimator.isValidTradeForEstimation(trade)) {
          skipped++;
          continue;
        }
        try {
          let progressed = false;

          if (trade.mae == null || trade.mfe == null) {
            const { mae, mfe } = await MAEEstimator.calculateFromCandleData(trade);
            await db.query('UPDATE trades SET mae = $1, mfe = $2 WHERE id = $3', [mae, mfe, trade.id]);
            progressed = true;
          }

          if (includePostExit && (trade.post_exit_mae == null || trade.post_exit_mfe == null)) {
            const window = await resolvePostExitWindow(userId, trade);
            if (window) {
              const { post_exit_mae, post_exit_mfe } = await MAEEstimator.calculatePostExitFromCandleData(trade, window.end);
              await db.query(
                `UPDATE trades
                 SET post_exit_mae = $1, post_exit_mfe = $2, post_exit_window_minutes = $3,
                     post_exit_window_source = $4, post_exit_window_end = $5, post_exit_calculated_at = NOW()
                 WHERE id = $6`,
                [post_exit_mae, post_exit_mfe, window.minutes, window.source, window.end, trade.id]
              );
              progressed = true;
            }
          }

          if (progressed) {
            updated++;
          } else {
            skipped++;
          }
        } catch (error) {
          logger.logError(`MAE recalc failed for trade ${trade.id} (${trade.symbol}): ${error.message}`);
          skipped++;
        }
      }

      // Delay between batches to respect market-data API rate limits
      if (i + batchSize < trades.length) {
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
    }

    if (updated > 0) {
      await AnalyticsCache.invalidate(userId);
    }

    // Advance past this page with a keyset cursor so un-enrichable trades never
    // block older trades or get re-attempted in the same sweep.
    const nextBatchesRun = batchesRun + 1;
    const nextEmptyBatches = updated > 0 ? 0 : consecutiveEmptyBatches + 1;
    if (trades.length === limit && nextBatchesRun < maxBatches && nextEmptyBatches < maxEmptyBatches) {
      const lastTrade = trades[trades.length - 1];
      const nextParams = [...params, lastTrade.entry_time, lastTrade.id];
      const nextTimeIdx = params.length + 1;
      const nextIdIdx = params.length + 2;
      const remaining = await db.query(
        `SELECT COUNT(*)::int AS n FROM trades
         WHERE ${pendingCondition}
           AND (entry_time < $${nextTimeIdx} OR (entry_time = $${nextTimeIdx} AND id < $${nextIdIdx}))`,
        nextParams
      );
      if (remaining.rows[0].n > 0) {
        await this.addJob('mae_recalc', {
          userId,
          batchSize,
          maxTrades: limit,
          importId,
          tradeIds,
          includePostExit,
          cursorEntryTime: lastTrade.entry_time,
          cursorId: lastTrade.id,
          batchesRun: nextBatchesRun,
          maxBatches,
          consecutiveEmptyBatches: nextEmptyBatches,
          maxEmptyBatches
        }, 4, userId);
        logger.logImport(`MAE recalc: ${remaining.rows[0].n} older trades remaining for user ${userId}, enqueued next page`);
      }
    }

    logger.logImport(`MAE recalc completed for user ${userId}: ${updated} updated, ${skipped} skipped`);
    return { message: `MAE recalc completed: ${updated} updated, ${skipped} skipped` };
  }

  /**
   * Rebuild all active leaderboards. Enqueued (debounced) by
   * achievementService when achievements are awarded, instead of running the
   * full rebuild inline on the award path.
   */
  // Full-history revenge analysis queued by AchievementService after trade
  // changes, followed by an achievement check so no-revenge badges are
  // judged on fresh detection. Keeps the user's real-time behavioral alerts.
  async processRevengeAnalysis(data) {
    const BehavioralAnalyticsServiceV2 = require('../services/behavioralAnalyticsServiceV2');
    const AchievementService = require('../services/achievementService');
    const TierService = require('../services/tierService');
    const { userId } = data;

    // A user who left Pro after the job was queued cannot see the results.
    if (!(await TierService.hasFeatureAccess(userId, 'behavioral_analytics'))) {
      return { message: 'Revenge analysis skipped: user is not Pro', skipped: true };
    }

    const analysis = await BehavioralAnalyticsServiceV2.analyzeHistoricalTradesV2(userId, {}, { keepAlerts: true });
    const awarded = await AchievementService.checkAndAwardAchievements(userId, { skipRevengeAnalysis: true });

    return {
      tradesAnalyzed: analysis.tradesAnalyzed,
      revengeEventsCreated: analysis.revengeEventsCreated,
      achievementsAwarded: awarded.length
    };
  }

  async processLeaderboardUpdate() {
    const LeaderboardService = require('../services/leaderboardService');

    logger.logImport('Processing leaderboard update job');
    await LeaderboardService.updateLeaderboards();

    return { message: 'Leaderboards updated' };
  }

  /**
   * Process news enrichment job for recently imported trades
   */
  async processNewsEnrichment(data) {
    const newsEnrichmentService = require('../services/newsEnrichmentService');
    const { userId, importId, tradeCount } = data;

    logger.logImport(`Starting news enrichment for ${tradeCount} trades from import ${importId}`);

    // Get trades from the import that need news enrichment. Open trades need
    // sentiment too because setup quality consumes stored news_sentiment.
    const tradesQuery = `
      SELECT id, symbol, underlying_symbol, instrument_type, trade_date, entry_time
      FROM trades
      WHERE user_id = $1
        AND import_id = $2
        AND (has_news = FALSE OR has_news IS NULL OR news_checked_at IS NULL)
      ORDER BY trade_date DESC
    `;

    try {
      const result = await db.query(tradesQuery, [userId, importId]);
      const trades = result.rows;

      logger.logImport(`Found ${trades.length} trades to enrich with news`);

      let enriched = 0;
      let skipped = 0;

      for (const trade of trades) {
        try {
          const newsData = await newsEnrichmentService.getNewsForSymbolAndDate(
            newsEnrichmentService.resolveNewsLookupSymbol(trade),
            new Date(trade.trade_date),
            userId
          );

          // Update trade with news data
          await db.query(`
            UPDATE trades
            SET has_news = $1,
                news_events = $2,
                news_sentiment = $3,
                news_checked_at = CURRENT_TIMESTAMP
            WHERE id = $4
          `, [
            newsData.hasNews,
            newsData.newsEvents ? JSON.stringify(newsData.newsEvents) : null,
            newsData.sentiment,
            trade.id
          ]);

          enriched++;
          logger.logImport(`Enriched trade ${trade.id} (${trade.symbol}): hasNews=${newsData.hasNews}`);
        } catch (error) {
          logger.logError(`Failed to enrich trade ${trade.id}: ${error.message}`);
          skipped++;
        }
      }

      return {
        enriched,
        skipped,
        total: trades.length
      };
    } catch (error) {
      logger.logError(`News enrichment job failed: ${error.message}`);
      throw error;
    }
  }

  async processVerificationEmail(data) {
    const EmailService = require('../services/emailService');
    const { email, token } = data;

    if (!email || !token) {
      throw new Error('Verification email job is missing email or token');
    }

    await EmailService.sendVerificationEmail(email, token);
    return { sent: true, email };
  }

  async processPasswordResetEmail(data) {
    const EmailService = require('../services/emailService');
    const { email, token } = data;

    if (!email || !token) {
      throw new Error('Password reset email job is missing email or token');
    }

    await EmailService.sendPasswordResetEmail(email, token);
    return { sent: true, email };
  }

  async processAccountLockoutEmail(data) {
    const EmailService = require('../services/emailService');
    const { email, token } = data;

    if (!email || !token) {
      throw new Error('Account lockout email job is missing email or token');
    }

    await EmailService.sendAccountLockoutEmail(email, token);
    return { sent: true, email };
  }

  async processSupportRequestEmail(data) {
    const EmailService = require('../services/emailService');
    await EmailService.sendSupportRequest(data);
    return { sent: true, recipient: data.to };
  }
}

// Create singleton instance
const jobQueue = new JobQueue();

module.exports = jobQueue;
