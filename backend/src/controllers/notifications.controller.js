const logger = require('../utils/logger');
const db = require('../config/database');
const { uuidv4 } = require('../utils/uuid');

const LEGACY_NOTIFICATION_TYPES = new Set(['price_alert', 'trade_comment']);
const NOTIFICATION_CATEGORY_TYPES = {
  alerts: ['price_alert', 'portfolio_alert', 'behavioral_alert', 'earnings_announcement'],
  trades: ['trade_comment', 'import_failed', 'import_review', 'import_partial', 'import_done', 'trade_review', 'symbols_pending', 'journal_prompt', 'trade_milestone', 'report_ready', 'pattern_detected'],
  achievements: ['achievement_earned', 'level_up', 'challenge_joined', 'challenge_completed', 'leaderboard_ranking'],
  mentions: ['web_mention_alert'],
  account: ['broker_reauth_expiring', 'broker_reauth_required', 'sync_failed', 'sync_recovered', 'payment_failed', 'feature_available'],
  news: ['news_alert']
};
const KNOWN_NOTIFICATION_TYPES = Object.values(NOTIFICATION_CATEGORY_TYPES).flat();

// Memoized: once the table exists it exists for the process lifetime, and the
// polled unread-count endpoint was paying an information_schema round-trip per
// call. A false result is NOT cached so a fresh install starts working as soon
// as migrations create the table.
let notificationsTableExistsMemo = false;

async function notificationsTableExists() {
  if (notificationsTableExistsMemo) {
    return true;
  }

  const result = await db.query(`
    SELECT EXISTS (
      SELECT FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_name = 'notifications'
    ) AS exists
  `);

  notificationsTableExistsMemo = result.rows[0]?.exists === true;
  return notificationsTableExistsMemo;
}

// Store active SSE connections with metadata
const sseConnections = new Map();

// Cleanup function to properly close an existing connection
function cleanupConnection(userId, reason = 'unknown') {
  const connectionData = sseConnections.get(userId);
  if (connectionData) {
    const { res, heartbeatInterval } = connectionData;

    // Clear heartbeat interval
    if (heartbeatInterval) {
      clearInterval(heartbeatInterval);
    }

    // Try to end the response gracefully
    if (res && !res.destroyed && !res.writableEnded) {
      try {
        res.end();
      } catch (error) {
        // Ignore errors during cleanup
      }
    }

    sseConnections.delete(userId);
    console.log(`User ${userId} connection cleaned up (reason: ${reason})`);
  }
}

const notificationsController = {
  // SSE endpoint for real-time notifications
  async subscribeToNotifications(req, res, next) {
    try {
      const userId = req.user.id;
      const userTier = req.user.tier;
      const billingEnabled = req.user.billingEnabled;
      
      // Only allow Pro users (or all users if billing is disabled)
      if (billingEnabled && userTier !== 'pro') {
        return res.status(403).json({
          success: false,
          error: 'Real-time notifications require Pro tier'
        });
      }

      // Set up SSE headers
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'Access-Control-Allow-Origin': req.headers.origin || '',
        'Access-Control-Allow-Headers': 'Cache-Control, Authorization',
        'Access-Control-Allow-Credentials': 'true',
        'X-Accel-Buffering': 'no', // Disable proxy buffering
        'Transfer-Encoding': 'chunked'
      });

      // Clean up any existing connection for this user (prevents orphaned heartbeats)
      if (sseConnections.has(userId)) {
        cleanupConnection(userId, 'new_connection_replacing');
      }

      // Send initial connection event
      res.write(`data: ${JSON.stringify({
        type: 'connected',
        message: 'Connected to notifications stream',
        timestamp: new Date().toISOString()
      })}\n\n`);

      // Send heartbeat every 45 seconds to keep connection alive
      const heartbeatInterval = setInterval(() => {
        const connectionData = sseConnections.get(userId);
        if (connectionData && connectionData.res === res && !res.destroyed && !res.writableEnded) {
          try {
            res.write(`data: ${JSON.stringify({
              type: 'heartbeat',
              timestamp: new Date().toISOString()
            })}\n\n`);
          } catch (error) {
            logger.logDebug(`Heartbeat error for user ${userId}:`, error);
            cleanupConnection(userId, 'heartbeat_error');
          }
        } else {
          // Connection was replaced or closed, stop this heartbeat
          clearInterval(heartbeatInterval);
        }
      }, 45000);

      // Store connection with heartbeat interval reference
      sseConnections.set(userId, { res, heartbeatInterval });

      console.log(`User ${userId} connected to notifications stream`);

      // Send recent unread notifications
      try {
        const recentNotifications = await db.query(`
          SELECT 
            an.id,
            an.symbol,
            an.notification_type,
            an.trigger_price,
            an.target_price,
            an.change_percent,
            an.message,
            an.sent_at,
            pa.alert_type
          FROM alert_notifications an
          LEFT JOIN price_alerts pa ON an.price_alert_id = pa.id
          WHERE an.user_id = $1 
          AND an.sent_at > NOW() - INTERVAL '1 hour'
          ORDER BY an.sent_at DESC
          LIMIT 5
        `, [userId]);

        if (recentNotifications.rows.length > 0) {
          res.write(`data: ${JSON.stringify({
            type: 'recent_notifications',
            data: recentNotifications.rows,
            timestamp: new Date().toISOString()
          })}\n\n`);
        }
      } catch (error) {
        logger.logError('Error fetching recent notifications:', error);
      }

      // Track if cleanup has already run for this connection
      let cleanedUp = false;
      const doCleanup = (reason) => {
        if (cleanedUp) return;
        // Only cleanup if this is still the active connection for this user
        const connectionData = sseConnections.get(userId);
        if (connectionData && connectionData.res === res) {
          cleanedUp = true;
          cleanupConnection(userId, reason);
        }
      };

      // Handle client disconnect (normal close - user closed tab, navigated away)
      req.on('close', () => {
        doCleanup('client_closed');
      });

      // Handle request errors (distinguish normal vs abnormal)
      req.on('error', (error) => {
        // ECONNRESET is normal - client closed connection
        if (error.code === 'ECONNRESET') {
          doCleanup('connection_reset');
        } else {
          logger.logError(`[SSE] Request error for user ${userId}:`, error);
          doCleanup('request_error');
        }
      });

      // Handle response close
      res.on('close', () => {
        doCleanup('response_closed');
      });

      // Handle response errors
      res.on('error', (error) => {
        if (error.code === 'ECONNRESET' || error.code === 'EPIPE') {
          doCleanup('pipe_reset');
        } else {
          logger.logError(`[SSE] Response error for user ${userId}:`, error);
          doCleanup('response_error');
        }
      });

    } catch (error) {
      logger.logError('Error setting up SSE connection:', error);
      next(error);
    }
  },

  // Test notification endpoint
  async sendTestNotification(req, res, next) {
    try {
      const userId = req.user.id;
      const userTier = req.user.tier;
      const billingEnabled = req.user.billingEnabled;
      
      // Only allow Pro users (or all users if billing is disabled)
      if (billingEnabled && userTier !== 'pro') {
        return res.status(403).json({
          success: false,
          error: 'Real-time notifications require Pro tier'
        });
      }

      const testNotification = {
        id: 'test-' + Date.now(),
        symbol: 'TEST',
        message: 'This is a test notification to check if browser notifications are working',
        alert_type: 'above',
        target_price: 100.00,
        current_price: 101.00,
        triggered_at: new Date().toISOString()
      };

      const sent = await notificationsController.sendNotificationToUser(userId, testNotification);
      
      res.json({
        success: true,
        message: 'Test notification sent',
        notificationSent: sent
      });
    } catch (error) {
      next(error);
    }
  },

  // Send notification to specific user
  async sendNotificationToUser(userId, notification) {
    try {
      const connectionData = sseConnections.get(userId);

      if (connectionData && connectionData.res && !connectionData.res.destroyed && !connectionData.res.writableEnded) {
        // If notification already has type and data structure, use it as is
        const eventData = notification.type && notification.data ? notification : {
          type: notification.type || 'price_alert',
          data: notification,
          timestamp: new Date().toISOString()
        };

        connectionData.res.write(`data: ${JSON.stringify(eventData)}\n\n`);
        logger.logDebug(`Sent real-time notification to user ${userId}:`, eventData.type);
        return true;
      }

      return false;
    } catch (error) {
      logger.logError(`Error sending notification to user ${userId}:`, error);
      // Remove broken connection
      cleanupConnection(userId, 'send_error');
      return false;
    }
  },

  // Get all notifications for a user
  async getUserNotifications(req, res, next) {
    try {
      const userId = req.user.id;
      const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
      const unreadOnly = req.query.unread_only === 'true';
      const category = req.query.category || null;
      if (category && category !== 'other' && !Object.hasOwn(NOTIFICATION_CATEGORY_TYPES, category)) {
        return res.status(400).json({ success: false, error: 'Invalid notification category' });
      }
      const categoryTypes = category === 'other' ? KNOWN_NOTIFICATION_TYPES : NOTIFICATION_CATEGORY_TYPES[category];
      const notificationFilter = !category ? '' : category === 'other'
        ? 'WHERE type <> ALL($4::text[])'
        : 'WHERE type = ANY($4::text[])';
      const generalCountFilter = !category ? '' : category === 'other'
        ? 'AND n.type <> ALL($2::text[])'
        : 'AND n.type = ANY($2::text[])';
      const offset = (page - 1) * limit;
      const hasNotificationsTable = await notificationsTableExists();

      const generalNotificationsUnion = hasNotificationsTable ? `
          UNION ALL
          SELECT
            n.id,
            n.type,
            CASE
              WHEN n.type = 'achievement_earned' THEN COALESCE(n.data->'achievement'->>'name', 'Achievement')
              WHEN n.type = 'level_up' THEN CONCAT('Level ', COALESCE(n.data->>'newLevel', ''))
              WHEN n.type IN ('challenge_joined', 'challenge_completed') THEN COALESCE(n.data->'challenge'->>'name', 'Challenge')
              WHEN n.type = 'leaderboard_ranking' THEN COALESCE(n.data->>'leaderboard', 'Leaderboard')
              WHEN n.type = 'behavioral_alert' THEN 'Behavioral Alert'
              WHEN n.type = 'portfolio_alert' THEN COALESCE(n.data->>'symbol', 'Portfolio')
              WHEN n.type = 'news_alert' THEN COALESCE(n.data->>'symbol', 'News')
              WHEN n.type IN ('broker_reauth_expiring', 'broker_reauth_required') THEN COALESCE(n.data->>'broker_name', 'Broker Sync')
              WHEN n.type = 'import_failed' THEN 'Trade Import'
              ELSE COALESCE(n.data->>'title', 'Notification')
            END AS symbol,
            CASE
              WHEN n.type = 'achievement_earned' THEN CONCAT('Achievement unlocked: ', COALESCE(n.data->'achievement'->>'name', 'New achievement'))
              WHEN n.type = 'level_up' THEN CONCAT('You reached Level ', COALESCE(n.data->>'newLevel', ''))
              WHEN n.type = 'challenge_joined' THEN CONCAT('Joined challenge: ', COALESCE(n.data->'challenge'->>'name', 'Challenge'))
              WHEN n.type = 'challenge_completed' THEN CONCAT('Completed challenge: ', COALESCE(n.data->'challenge'->>'name', 'Challenge'))
              WHEN n.type = 'leaderboard_ranking' THEN CONCAT('Leaderboard update: ', COALESCE(n.data->>'leaderboard', 'Leaderboard'))
              WHEN n.type = 'behavioral_alert' THEN COALESCE(n.data->>'message', 'Behavioral alert')
              WHEN n.type = 'portfolio_alert' THEN COALESCE(n.data->>'message', 'Portfolio alert')
              WHEN n.type = 'news_alert' THEN COALESCE(n.data->>'headline', n.data->>'message', 'News article')
              WHEN n.type = 'broker_reauth_expiring' THEN COALESCE(n.data->>'message', 'Reauthorize your broker before syncing is interrupted')
              WHEN n.type = 'broker_reauth_required' THEN COALESCE(n.data->>'message', 'Reconnect your broker to resume syncing')
              ELSE COALESCE(n.data->>'message', 'Notification')
            END AS message,
            NULL::numeric AS trigger_price,
            NULL::numeric AS target_price,
            NULL::text AS comment_text,
            NULL::uuid AS trade_id,
            n.created_at,
            COALESCE(n.read, false) AS is_read,
            n.data AS metadata
          FROM notifications n
          WHERE n.user_id = $1
            AND n.created_at > NOW() - INTERVAL '30 days'
            ${unreadOnly ? 'AND COALESCE(n.read, false) = false' : ''}
      ` : '';

      const notificationsQuery = `
        WITH combined_notifications AS (
          SELECT
            an.id,
            'price_alert' AS type,
            an.symbol,
            an.message,
            an.trigger_price,
            an.target_price,
            NULL::text AS comment_text,
            NULL::uuid AS trade_id,
            an.sent_at AS created_at,
            CASE WHEN nrs.id IS NOT NULL THEN true ELSE false END AS is_read,
            NULL::jsonb AS metadata
          FROM alert_notifications an
          LEFT JOIN notification_read_status nrs ON (
            nrs.user_id = $1
            AND nrs.notification_type = 'price_alert'
            AND nrs.notification_id = an.id
          )
          WHERE an.user_id = $1
            AND an.deleted_at IS NULL
            ${unreadOnly ? 'AND nrs.id IS NULL' : ''}

          UNION ALL

          SELECT
            tc.id,
            'trade_comment' AS type,
            t.symbol,
            CONCAT(u.username, ' commented on your ', t.symbol, ' trade') AS message,
            NULL::numeric AS trigger_price,
            NULL::numeric AS target_price,
            tc.comment AS comment_text,
            t.id AS trade_id,
            tc.created_at,
            CASE WHEN nrs.id IS NOT NULL THEN true ELSE false END AS is_read,
            NULL::jsonb AS metadata
          FROM trade_comments tc
          JOIN trades t ON tc.trade_id = t.id
          JOIN users u ON tc.user_id = u.id
          LEFT JOIN notification_read_status nrs ON (
            nrs.user_id = $1
            AND nrs.notification_type = 'trade_comment'
            AND nrs.notification_id = tc.id
          )
          WHERE t.user_id = $1
            AND tc.user_id != $1
            AND t.is_public = true
            AND tc.deleted_at IS NULL
            ${unreadOnly ? 'AND nrs.id IS NULL' : ''}
          ${generalNotificationsUnion}
        )
        SELECT *
        FROM combined_notifications
        ${notificationFilter}
        ORDER BY created_at DESC, id DESC
        LIMIT $2 OFFSET $3
      `;

      const priceAlertCount = !category || category === 'alerts' ? `(SELECT COUNT(*)
           FROM alert_notifications an
           LEFT JOIN notification_read_status nrs ON (
             nrs.user_id = $1 AND nrs.notification_type = 'price_alert' AND nrs.notification_id = an.id
           )
           WHERE an.user_id = $1
             AND an.deleted_at IS NULL
             ${unreadOnly ? 'AND nrs.id IS NULL' : ''}
          )` : '0';
      const tradeCommentCount = !category || category === 'trades' ? `(SELECT COUNT(*)
           FROM trade_comments tc
           JOIN trades t ON tc.trade_id = t.id
           LEFT JOIN notification_read_status nrs ON (
             nrs.user_id = $1 AND nrs.notification_type = 'trade_comment' AND nrs.notification_id = tc.id
           )
           WHERE t.user_id = $1
             AND tc.user_id != $1
             AND t.is_public = true
             AND tc.deleted_at IS NULL
             ${unreadOnly ? 'AND nrs.id IS NULL' : ''}
          )` : '0';
      const countQuery = `
        SELECT
          ${priceAlertCount} +
          ${tradeCommentCount} +
          ${hasNotificationsTable ? `(SELECT COUNT(*)
             FROM notifications n
             WHERE n.user_id = $1
               AND n.created_at > NOW() - INTERVAL '30 days'
               ${unreadOnly ? 'AND COALESCE(n.read, false) = false' : ''}
               ${generalCountFilter}
          )` : '0'} AS total
      `;

      const [notificationsResult, countResult] = await Promise.all([
        db.query(notificationsQuery, category ? [userId, limit, offset, categoryTypes] : [userId, limit, offset]),
        db.query(countQuery, category && hasNotificationsTable ? [userId, categoryTypes] : [userId])
      ]);
      const total = parseInt(countResult.rows[0].total);

      res.json({
        success: true,
        data: notificationsResult.rows,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
          category
        }
      });
    } catch (error) {
      logger.logError('Error fetching user notifications:', error);
      next(error);
    }
  },

  // Mark notifications as read
  async markNotificationsAsRead(req, res, next) {
    try {
      const userId = req.user.id;
      const { notifications } = req.body;

      if (!notifications || !Array.isArray(notifications)) {
        return res.status(400).json({
          success: false,
          error: 'notifications array is required with {id, type} objects'
        });
      }

      const legacyNotifications = notifications.filter(notification => LEGACY_NOTIFICATION_TYPES.has(notification.type));
      const generalNotifications = notifications.filter(notification => !LEGACY_NOTIFICATION_TYPES.has(notification.type));
      const queries = [];

      if (legacyNotifications.length > 0) {
        queries.push(Promise.all(
          legacyNotifications.map(notification => db.query(`
            INSERT INTO notification_read_status (user_id, notification_type, notification_id)
            VALUES ($1, $2, $3)
            ON CONFLICT (user_id, notification_type, notification_id)
            DO UPDATE SET read_at = CURRENT_TIMESTAMP
          `, [userId, notification.type, notification.id]))
        ));
      }

      if (generalNotifications.length > 0 && await notificationsTableExists()) {
        queries.push(db.query(`
          UPDATE notifications
          SET read = true
          WHERE user_id = $1
            AND id = ANY($2::uuid[])
        `, [userId, generalNotifications.map(notification => notification.id)]));
      }

      await Promise.all(queries);
      
      res.json({
        success: true,
        message: `${notifications.length} notifications marked as read`
      });
    } catch (error) {
      logger.logError('Error marking notifications as read:', error);
      next(error);
    }
  },

  // Mark all notifications as read
  async markAllNotificationsAsRead(req, res, next) {
    try {
      const userId = req.user.id;
      const queries = [];

      // Mark all unread price alerts as read
      queries.push(db.query(`
        INSERT INTO notification_read_status (user_id, notification_type, notification_id)
        SELECT $1, 'price_alert', an.id
        FROM alert_notifications an
        LEFT JOIN notification_read_status nrs ON (
          nrs.user_id = $1 
          AND nrs.notification_type = 'price_alert' 
          AND nrs.notification_id = an.id
        )
        WHERE an.user_id = $1 
          AND an.deleted_at IS NULL
          AND nrs.id IS NULL
        ON CONFLICT (user_id, notification_type, notification_id) 
        DO UPDATE SET read_at = CURRENT_TIMESTAMP
      `, [userId]));

      // Mark all unread trade comments as read  
      queries.push(db.query(`
        INSERT INTO notification_read_status (user_id, notification_type, notification_id)
        SELECT $1, 'trade_comment', tc.id
        FROM trade_comments tc
        JOIN trades t ON tc.trade_id = t.id
        LEFT JOIN notification_read_status nrs ON (
          nrs.user_id = $1 
          AND nrs.notification_type = 'trade_comment' 
          AND nrs.notification_id = tc.id
        )
        WHERE t.user_id = $1 
          AND tc.user_id != $1
          AND t.is_public = true
          AND tc.deleted_at IS NULL
          AND nrs.id IS NULL
        ON CONFLICT (user_id, notification_type, notification_id) 
        DO UPDATE SET read_at = CURRENT_TIMESTAMP
      `, [userId]));

      if (await notificationsTableExists()) {
        queries.push(db.query(`
          UPDATE notifications
          SET read = true
          WHERE user_id = $1
            AND COALESCE(read, false) = false
        `, [userId]));
      }

      await Promise.all(queries);
      
      res.json({
        success: true,
        message: 'All notifications marked as read'
      });
    } catch (error) {
      logger.logError('Error marking all notifications as read:', error);
      next(error);
    }
  },

  // Get unread notification count
  async getUnreadCount(req, res, next) {
    try {
      const userId = req.user.id;
      const countQueries = [
        db.query(`
          SELECT COUNT(*) as count
          FROM alert_notifications an
          LEFT JOIN notification_read_status nrs ON (
            nrs.user_id = $1 
            AND nrs.notification_type = 'price_alert' 
            AND nrs.notification_id = an.id
          )
          WHERE an.user_id = $1 
            AND an.deleted_at IS NULL
            AND nrs.id IS NULL
        `, [userId]),
        db.query(`
          SELECT COUNT(*) as count
          FROM trade_comments tc
          JOIN trades t ON tc.trade_id = t.id
          LEFT JOIN notification_read_status nrs ON (
            nrs.user_id = $1 
            AND nrs.notification_type = 'trade_comment' 
            AND nrs.notification_id = tc.id
          )
          WHERE t.user_id = $1 
            AND tc.user_id != $1
            AND t.is_public = true
            AND tc.deleted_at IS NULL
            AND nrs.id IS NULL
        `, [userId])
      ];

      if (await notificationsTableExists()) {
        countQueries.push(db.query(`
          SELECT COUNT(*) AS count
          FROM notifications
          WHERE user_id = $1
            AND COALESCE(read, false) = false
        `, [userId]));
      }

      const [alertCount, commentCount, generalCount] = await Promise.all(countQueries);
      const totalUnread = parseInt(alertCount.rows[0].count)
        + parseInt(commentCount.rows[0].count)
        + parseInt(generalCount?.rows?.[0]?.count || 0);

      res.json({
        success: true,
        unread_count: totalUnread
      });
    } catch (error) {
      logger.logError('Error getting unread notification count:', error);
      next(error);
    }
  },

  // Delete notifications
  async deleteNotifications(req, res, next) {
    try {
      const userId = req.user.id;
      const { notifications } = req.body;

      if (!notifications || !Array.isArray(notifications)) {
        return res.status(400).json({
          success: false,
          error: 'notifications array is required with {id, type} objects'
        });
      }

      const hasNotificationsTable = await notificationsTableExists();

      // Soft delete legacy notifications. General notifications are user-owned rows
      // in the notifications table, so they can be safely removed directly.
      const deletePromises = notifications.map(notification => {
        if (notification.type === 'price_alert') {
          return db.query(`
            UPDATE alert_notifications 
            SET deleted_at = CURRENT_TIMESTAMP 
            WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL
          `, [notification.id, userId]);
        } else if (notification.type === 'trade_comment') {
          // For trade comments, we soft delete them but only hide from notifications
          // (the actual comment stays on the trade)
          return db.query(`
            UPDATE trade_comments 
            SET deleted_at = CURRENT_TIMESTAMP 
            WHERE id = $1 
            AND id IN (
              SELECT tc.id FROM trade_comments tc
              JOIN trades t ON tc.trade_id = t.id
              WHERE t.user_id = $2 AND tc.user_id != $2
            )
            AND deleted_at IS NULL
          `, [notification.id, userId]);
        }

        if (hasNotificationsTable) {
          return db.query(`
            DELETE FROM notifications
            WHERE id = $1 AND user_id = $2
          `, [notification.id, userId]);
        }

        return Promise.resolve();
      });

      await Promise.all(deletePromises);
      
      res.json({
        success: true,
        message: `${notifications.length} notifications deleted`
      });
    } catch (error) {
      logger.logError('Error deleting notifications:', error);
      next(error);
    }
  },

  async clearAllNotifications(req, res, next) {
    try {
      const userId = req.user.id;
      const hasNotificationsTable = await notificationsTableExists();

      const [priceAlertsResult, tradeCommentsResult, generalNotificationsResult] = await Promise.all([
        db.query(`
          UPDATE alert_notifications
          SET deleted_at = CURRENT_TIMESTAMP
          WHERE user_id = $1 AND deleted_at IS NULL
        `, [userId]),
        db.query(`
          UPDATE trade_comments
          SET deleted_at = CURRENT_TIMESTAMP
          WHERE id IN (
            SELECT tc.id
            FROM trade_comments tc
            JOIN trades t ON tc.trade_id = t.id
            WHERE t.user_id = $1
              AND tc.user_id != $1
              AND tc.deleted_at IS NULL
          )
        `, [userId]),
        hasNotificationsTable
          ? db.query('DELETE FROM notifications WHERE user_id = $1', [userId])
          : Promise.resolve({ rowCount: 0 })
      ]);

      const deletedCount =
        (priceAlertsResult.rowCount || 0) +
        (tradeCommentsResult.rowCount || 0) +
        (generalNotificationsResult.rowCount || 0);

      res.json({
        success: true,
        message: `${deletedCount} notifications deleted`
      });
    } catch (error) {
      logger.logError('Error clearing all notifications:', error);
      next(error);
    }
  },

  // Send enrichment status update to specific user
  async sendEnrichmentUpdateToUser(userId, enrichmentData) {
    try {
      const connectionData = sseConnections.get(userId);

      if (connectionData && connectionData.res && !connectionData.res.destroyed && !connectionData.res.writableEnded) {
        const eventData = {
          type: 'enrichment_update',
          data: enrichmentData,
          timestamp: new Date().toISOString()
        };

        connectionData.res.write(`data: ${JSON.stringify(eventData)}\n\n`);
        logger.logDebug(`Sent enrichment update to user ${userId}`);
        return true;
      }

      return false;
    } catch (error) {
      logger.logError(`Error sending enrichment update to user ${userId}:`, error);
      // Remove broken connection
      cleanupConnection(userId, 'enrichment_send_error');
      return false;
    }
  },

  // Broadcast notification to all connected users (for system announcements)
  async broadcastNotification(notification) {
    try {
      const eventData = {
        type: 'system_announcement',
        data: notification,
        timestamp: new Date().toISOString()
      };

      let sentCount = 0;
      const brokenConnections = [];

      for (const [userId, connectionData] of sseConnections.entries()) {
        try {
          if (connectionData && connectionData.res && !connectionData.res.destroyed && !connectionData.res.writableEnded) {
            connectionData.res.write(`data: ${JSON.stringify(eventData)}\n\n`);
            sentCount++;
          } else {
            brokenConnections.push(userId);
          }
        } catch (error) {
          logger.logError(`Error broadcasting to user ${userId}:`, error);
          brokenConnections.push(userId);
        }
      }

      // Clean up broken connections
      brokenConnections.forEach(userId => {
        cleanupConnection(userId, 'broadcast_error');
      });

      console.log(`Broadcast notification sent to ${sentCount} users`);
      return sentCount;
    } catch (error) {
      logger.logError('Error broadcasting notification:', error);
      return 0;
    }
  },

  // Get connection status
  async getConnectionStatus(req, res, next) {
    try {
      const userId = req.user.id;
      const connectionData = sseConnections.get(userId);
      const isConnected = connectionData &&
        connectionData.res &&
        !connectionData.res.destroyed &&
        !connectionData.res.writableEnded;

      res.json({
        success: true,
        data: {
          connected: isConnected,
          total_connections: sseConnections.size,
          user_id: userId
        }
      });
    } catch (error) {
      logger.logError('Error getting connection status:', error);
      next(error);
    }
  },

  // Send test notification
  async sendTestNotification(req, res, next) {
    try {
      const userId = req.user.id;
      
      const testNotification = {
        id: 'test',
        symbol: 'TEST',
        message: 'This is a test notification from TradeTally Pro',
        trigger_price: 100.00,
        alert_type: 'test'
      };

      const sent = await notificationsController.sendNotificationToUser(userId, testNotification);
      
      res.json({
        success: true,
        data: {
          notification_sent: sent,
          connected: sseConnections.has(userId)
        }
      });
    } catch (error) {
      logger.logError('Error sending test notification:', error);
      next(error);
    }
  },

  // MARK: - Mobile Push Notifications

  // Register device token for push notifications
  async registerDeviceToken(req, res, next) {
    try {
      const userId = req.user.id;
      const { device_token, platform, environment, bundle_id } = req.body;
      
      if (!device_token || !platform) {
        return res.status(400).json({
          success: false,
          error: 'Device token and platform are required'
        });
      }
      
      // Validate platform
      if (!['ios', 'android'].includes(platform.toLowerCase())) {
        return res.status(400).json({
          success: false,
          error: 'Platform must be ios or android'
        });
      }
      
      // Validate environment for iOS
      if (platform.toLowerCase() === 'ios' && environment && !['development', 'production'].includes(environment.toLowerCase())) {
        return res.status(400).json({
          success: false,
          error: 'Environment must be development or production for iOS'
        });
      }

      const normalizedPlatform = platform.toLowerCase();
      const configuredBundleId = process.env.APNS_BUNDLE_ID || 'com.tradetally.ios';
      if (normalizedPlatform === 'ios' && bundle_id && bundle_id !== configuredBundleId) {
        return res.status(400).json({
          success: false,
          error: 'Bundle ID does not match the configured iOS application'
        });
      }

      const normalizedEnvironment = environment?.toLowerCase() || 'production';
      const normalizedBundleId = normalizedPlatform === 'ios' ? configuredBundleId : null;
      
      const query = `
        INSERT INTO device_tokens (id, user_id, device_token, platform, environment, bundle_id, active)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (user_id, device_token) DO UPDATE SET
          platform = $4,
          environment = $5,
          bundle_id = $6,
          active = $7,
          updated_at = CURRENT_TIMESTAMP
        RETURNING id, device_token, platform, environment, bundle_id, created_at
      `;
      
      const tokenId = uuidv4();
      // A physical device belongs to whichever account registered it last.
      // Without this, signing a phone into a second account left the first
      // account's row active and that account's pushes kept arriving on it.
      // The advisory lock serialises concurrent registrations of one token so
      // the one-active-row unique index (migration 276) never trips.
      const result = await db.withTransaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [device_token]);
        await client.query(
          `UPDATE device_tokens SET active = false, updated_at = CURRENT_TIMESTAMP
           WHERE device_token = $1 AND user_id <> $2 AND active = true`,
          [device_token, userId]
        );
        return client.query(query, [
          tokenId, userId, device_token, normalizedPlatform,
          normalizedEnvironment, normalizedBundleId, true
        ]);
      });

      console.log(`Device token registered for user ${userId}: ${normalizedPlatform} (${normalizedEnvironment})`);

      res.json({
        success: true,
        message: 'Device token registered successfully',
        data: result.rows[0]
      });
    } catch (error) {
      logger.logError('Error registering device token:', error);
      next(error);
    }
  },

  // Deactivate this device for the signed-in user (called on sign-out)
  async unregisterDeviceToken(req, res, next) {
    try {
      const { device_token } = req.body || {};
      if (!device_token) {
        return res.status(400).json({ success: false, error: 'Device token is required' });
      }

      const result = await db.query(
        `UPDATE device_tokens SET active = false, updated_at = CURRENT_TIMESTAMP
         WHERE user_id = $1 AND device_token = $2 AND active = true`,
        [req.user.id, device_token]
      );

      res.json({ success: true, deactivated: result.rowCount });
    } catch (error) {
      logger.logError('Error unregistering device token:', error);
      next(error);
    }
  },

  // Get user's notification preferences
  async getNotificationPreferences(req, res, next) {
    try {
      const userId = req.user.id;
      
      const query = `
        SELECT 
          price_alerts_enabled,
          earnings_enabled,
          news_enabled,
          email_notifications,
          push_notifications,
          created_at,
          updated_at
        FROM notification_preferences 
        WHERE user_id = $1
      `;
      
      const result = await db.query(query, [userId]);
      
      if (result.rows.length === 0) {
        // Create default preferences if none exist
        const defaultQuery = `
          INSERT INTO notification_preferences (
            id, user_id, price_alerts_enabled, earnings_enabled, 
            news_enabled, email_notifications, push_notifications
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7)
          RETURNING price_alerts_enabled, earnings_enabled, news_enabled,
                   email_notifications, push_notifications, created_at, updated_at
        `;
        
        const defaultResult = await db.query(defaultQuery, [
          uuidv4(), userId, true, true, false, true, true
        ]);
        
        res.json({
          success: true,
          preferences: defaultResult.rows[0]
        });
      } else {
        res.json({
          success: true,
          preferences: result.rows[0]
        });
      }
    } catch (error) {
      logger.logError('Error fetching notification preferences:', error);
      next(error);
    }
  },

  // Update user's notification preferences
  async updateNotificationPreferences(req, res, next) {
    try {
      const userId = req.user.id;
      const { 
        price_alerts_enabled, 
        earnings_enabled, 
        news_enabled,
        email_notifications,
        push_notifications
      } = req.body;
      
      // Check if preferences exist
      const existsQuery = 'SELECT id FROM notification_preferences WHERE user_id = $1';
      const existsResult = await db.query(existsQuery, [userId]);
      
      let query, values;
      
      if (existsResult.rows.length === 0) {
        // Create new preferences
        query = `
          INSERT INTO notification_preferences (
            id, user_id, price_alerts_enabled, earnings_enabled, 
            news_enabled, email_notifications, push_notifications
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7)
          RETURNING price_alerts_enabled, earnings_enabled, news_enabled,
                   email_notifications, push_notifications, updated_at
        `;
        values = [
          uuidv4(), userId, 
          price_alerts_enabled ?? true,
          earnings_enabled ?? true,
          news_enabled ?? false,
          email_notifications ?? true,
          push_notifications ?? true
        ];
      } else {
        // Update existing preferences
        const updates = [];
        values = [];
        let paramIndex = 1;
        
        if (price_alerts_enabled !== undefined) {
          updates.push(`price_alerts_enabled = $${paramIndex++}`);
          values.push(price_alerts_enabled);
        }
        if (earnings_enabled !== undefined) {
          updates.push(`earnings_enabled = $${paramIndex++}`);
          values.push(earnings_enabled);
        }
        if (news_enabled !== undefined) {
          updates.push(`news_enabled = $${paramIndex++}`);
          values.push(news_enabled);
        }
        if (email_notifications !== undefined) {
          updates.push(`email_notifications = $${paramIndex++}`);
          values.push(email_notifications);
        }
        if (push_notifications !== undefined) {
          updates.push(`push_notifications = $${paramIndex++}`);
          values.push(push_notifications);
        }
        
        if (updates.length === 0) {
          return res.status(400).json({
            success: false,
            error: 'No valid fields to update'
          });
        }
        
        values.push(userId);
        
        query = `
          UPDATE notification_preferences 
          SET ${updates.join(', ')}, updated_at = CURRENT_TIMESTAMP
          WHERE user_id = $${paramIndex}
          RETURNING price_alerts_enabled, earnings_enabled, news_enabled,
                   email_notifications, push_notifications, updated_at
        `;
      }
      
      const result = await db.query(query, values);
      
      res.json({
        success: true,
        message: 'Notification preferences updated successfully',
        preferences: result.rows[0]
      });
    } catch (error) {
      logger.logError('Error updating notification preferences:', error);
      next(error);
    }
  },

  // Test push notification
  async testPushNotification(req, res, next) {
    try {
      const userId = req.user.id;
      const { message } = req.body;
      
      const pushService = require('../services/pushNotificationService');
      
      const result = await pushService.testNotification(userId, message);
      
      if (result.success) {
        res.json({
          success: true,
          message: `Test notification sent to ${result.successCount} of ${result.devicesTargeted} devices`,
          details: result
        });
      } else {
        res.status(result.reason === 'no_active_devices' ? 404 : 502).json({
          success: false,
          message: `Test notification failed: ${result.reason || result.error}`,
          details: result
        });
      }
    } catch (error) {
      logger.logError('Error sending test push notification:', error);
      next(error);
    }
  },

  // Get the SSE connections map (for external services)
  getConnections() {
    return sseConnections;
  }
};

module.exports = notificationsController;
