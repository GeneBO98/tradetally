const pagination = require('../utils/pagination');
const { sendAIUnavailable } = require('../utils/aiErrorResponse');
const Diary = require('../models/Diary');
const { validate, schemas } = require('../middleware/validation');
const upload = require('../middleware/upload');
const multer = require('multer');
const aiService = require('../utils/aiService');
const { EVIDENCE_RULES } = require('../utils/aiEvidenceRules');
const ensureString = require('../utils/ensureString');
const db = require('../config/database');
const imageProcessor = require('../utils/imageProcessor');
const path = require('path');
const fs = require('fs').promises;
const { verifyJwtToken, TOKEN_PURPOSES } = require('../middleware/auth');
const User = require('../models/User');
const { isTokenSessionValid } = require('../middleware/auth');
const { getDateInTimezone } = require('../utils/timezone');
const { tradeDaySql, getReportTimezone } = require('../utils/tradeDay');
const { fxUsd } = require('../utils/tradeFx');
const { getBreakevenToleranceConfig, breakevenPredicate } = require('../utils/breakeven');


// Get diary entries for user with filtering and pagination
const getEntries = async (req, res) => {
  try {
    const userId = req.user.id;
    const {
      entryType,
      startDate,
      endDate,
      tags,
      marketBias,
      search
    } = req.query;

    const { page, limit, offset } = pagination(req.query, 50);
    const filters = {
      limit,
      offset,
      entryType,
      startDate,
      endDate,
      marketBias,
      search
    };

    // Parse tags if provided
    if (tags) {
      filters.tags = Array.isArray(tags) ? tags : [tags];
    }

    const result = await Diary.findByUser(userId, filters);

    res.json({
      entries: result.entries,
      pagination: {
        page,
        limit,
        total: result.total,
        pages: Math.ceil(result.total / limit)
      }
    });
  } catch (error) {
    console.error('Error fetching diary entries:', error);
    res.status(500).json({ error: 'Failed to fetch diary entries' });
  }
};

// Get today's diary entry for dashboard
const getTodaysEntry = async (req, res) => {
  try {
    const userId = req.user.id;
    const entries = await Diary.findTodaysEntries(userId);

    // Keep `entry` for older clients while exposing every same-day entry.
    res.json({ entries, entry: entries[0] || null });
  } catch (error) {
    console.error('Error fetching today\'s diary entry:', error);
    res.status(500).json({ error: 'Failed to fetch today\'s entry' });
  }
};

// Get specific diary entry by ID
const getEntry = async (req, res) => {
  try {
    const userId = req.user.id;
    const { id } = req.params;

    const entry = await Diary.findById(id, userId);

    if (!entry) {
      return res.status(404).json({ error: 'Diary entry not found' });
    }

    res.json({ entry });
  } catch (error) {
    console.error('Error fetching diary entry:', error);
    res.status(500).json({ error: 'Failed to fetch diary entry' });
  }
};

// Get diary entry by date
const getEntryByDate = async (req, res) => {
  try {
    const userId = req.user.id;
    const { date } = req.params;
    const { entryType = 'diary' } = req.query;

    // Validate date format
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'Invalid date format. Use YYYY-MM-DD' });
    }

    const entry = await Diary.findByDate(userId, date, entryType);

    if (!entry) {
      return res.json({ entry: null });
    }

    res.json({ entry });
  } catch (error) {
    console.error('Error fetching diary entry by date:', error);
    res.status(500).json({ error: 'Failed to fetch diary entry' });
  }
};

// Create a new independent diary entry.
const createEntry = [
  validate(schemas.createDiaryEntry),
  async (req, res) => {
    try {
      const userId = req.user.id;
      const formData = req.body;

      // Keep data in camelCase format as expected by the Diary model
      const entryData = {
        entryDate: formData.entryDate,
        entryType: formData.entryType || 'diary',
        title: formData.title,
        marketBias: formData.marketBias,
        content: formData.content,
        keyLevels: formData.keyLevels,
        watchlist: formData.watchlist || [],
        linkedTrades: formData.linkedTrades || [],
        tags: formData.tags || [],
        followedPlan: formData.followedPlan,
        lessonsLearned: formData.lessonsLearned
      };

      const entry = await Diary.create(userId, entryData);

      res.status(201).json({ 
        entry,
        message: 'Diary entry saved successfully' 
      });
    } catch (error) {
      console.error('Error creating diary entry:', error);
      res.status(500).json({ error: 'Failed to save diary entry' });
    }
  }
];

// Update existing diary entry
const updateEntry = [
  validate(schemas.updateDiaryEntry),
  async (req, res) => {
    try {
      const userId = req.user.id;
      const { id } = req.params;
      const formData = req.body;

      // Keep data in camelCase format as expected by the Diary model
      const updates = {};
      if (formData.entryDate !== undefined) updates.entryDate = formData.entryDate;
      if (formData.entryType !== undefined) updates.entryType = formData.entryType;
      if (formData.title !== undefined) updates.title = formData.title;
      if (formData.marketBias !== undefined) updates.marketBias = formData.marketBias;
      if (formData.content !== undefined) updates.content = formData.content;
      if (formData.keyLevels !== undefined) updates.keyLevels = formData.keyLevels;
      if (formData.watchlist !== undefined) updates.watchlist = formData.watchlist;
      if (formData.linkedTrades !== undefined) updates.linkedTrades = formData.linkedTrades;
      if (formData.tags !== undefined) updates.tags = formData.tags;
      if (formData.followedPlan !== undefined) updates.followedPlan = formData.followedPlan;
      if (formData.lessonsLearned !== undefined) updates.lessonsLearned = formData.lessonsLearned;

      const entry = await Diary.update(id, userId, updates);
      if (entry && Array.isArray(updates.tags)) {
        try { await require('../services/journalTagFeedbackService').observeEntrySave(userId, entry.id); }
        catch { console.warn('[JOURNAL_TAGS] Saved-tag feedback unavailable'); }
      }

      if (!entry) {
        return res.status(404).json({ error: 'Diary entry not found' });
      }

      res.json({ 
        entry,
        message: 'Diary entry updated successfully' 
      });
    } catch (error) {
      console.error('Error updating diary entry:', error);
      res.status(500).json({ error: 'Failed to update diary entry' });
    }
  }
];

// Delete diary entry
const deleteEntry = async (req, res) => {
  try {
    const userId = req.user.id;
    const { id } = req.params;

    const deletedEntry = await Diary.delete(id, userId);

    if (!deletedEntry) {
      return res.status(404).json({ error: 'Diary entry not found' });
    }

    res.json({ message: 'Diary entry deleted successfully' });
  } catch (error) {
    console.error('Error deleting diary entry:', error);
    res.status(500).json({ error: 'Failed to delete diary entry' });
  }
};

// Upload images to diary entry (with compression)
const uploadDiaryImages = async (req, res) => {
  try {
    const userId = req.user.id;
    const { id } = req.params;

    // Verify diary entry belongs to user
    const entry = await Diary.findById(id, userId);
    if (!entry) {
      return res.status(404).json({ error: 'Diary entry not found' });
    }

    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: 'No images uploaded' });
    }

    const uploadsDir = path.join(__dirname, '../../uploads/diary');
    const processedImages = [];

    // Process each uploaded image
    for (const file of req.files) {
      try {
        // Validate image
        await imageProcessor.validateImage(file.buffer);

        // Process and compress image - reuse the existing processImage method
        // but pass diary entry id instead of trade id
        const processedImage = await processDiaryImage(
          file.buffer,
          file.originalname,
          userId,
          id
        );

        // Save to disk
        const savedImage = await imageProcessor.saveImage(processedImage, uploadsDir);

        // Save to database
        const attachmentData = {
          fileUrl: `/api/diary/${id}/images/${savedImage.filename}`,
          fileType: savedImage.mimeType,
          fileName: file.originalname,
          fileSize: savedImage.size
        };

        const attachment = await Diary.addAttachment(id, attachmentData, userId);

        processedImages.push({
          ...attachment,
          originalSize: savedImage.originalSize,
          compressedSize: savedImage.size,
          compressionRatio: savedImage.compressionRatio
        });

      } catch (error) {
        console.error('Failed to process image %s:', file.originalname, error);
        processedImages.push({
          filename: file.originalname,
          error: error.message
        });
      }
    }

    res.json({
      message: 'Images processed successfully',
      images: processedImages,
      totalImages: processedImages.length,
      successfulUploads: processedImages.filter(img => !img.error).length
    });

  } catch (error) {
    console.error('Error uploading diary images:', error);
    res.status(500).json({ error: 'Failed to upload images' });
  }
};

// Helper function to process diary images (similar to trade images)
const processDiaryImage = async (inputBuffer, originalFilename, userId, diaryEntryId) => {
  const sharp = require('sharp');

  // Compression settings
  const webpSettings = {
    quality: 85,
    effort: 6,
    smartSubsample: true
  };

  // Get image metadata
  const metadata = await sharp(inputBuffer).metadata();

  console.log(`Processing diary image: ${originalFilename}`);
  console.log(`Original size: ${(inputBuffer.length / 1024).toFixed(2)}KB`);
  console.log(`Original dimensions: ${metadata.width}x${metadata.height}`);

  // Convert to WebP for maximum compression
  const processedBuffer = await sharp(inputBuffer)
    .webp(webpSettings)
    .toBuffer();

  const compressionRatio = ((inputBuffer.length - processedBuffer.length) / inputBuffer.length * 100).toFixed(1);

  console.log(`Processed size: ${(processedBuffer.length / 1024).toFixed(2)}KB`);
  console.log(`Compression ratio: ${compressionRatio}%`);

  // Generate unique filename
  const timestamp = Date.now();
  const sanitizedOriginalName = path.parse(originalFilename).name.replace(/[^a-zA-Z0-9-_]/g, '');
  const filename = `diary_${diaryEntryId}_${timestamp}_${sanitizedOriginalName}.webp`;

  return {
    buffer: processedBuffer,
    filename: filename,
    mimeType: 'image/webp',
    originalSize: inputBuffer.length,
    compressedSize: processedBuffer.length,
    compressionRatio: parseFloat(compressionRatio)
  };
};

// Serve diary image
const getDiaryImage = async (req, res) => {
  try {
    const { id: diaryEntryId, filename } = req.params;

    // Sanitize filename to prevent path traversal attacks
    const sanitizedFilename = path.basename(filename);
    if (sanitizedFilename !== filename || filename.includes('..')) {
      return res.status(400).json({ error: 'Invalid filename' });
    }

    // Check if token is provided as query parameter (for direct image access).
    // Require an access-purpose JWT so pre_2fa temp tokens cannot unlock diary images.
    let user = req.user;
    if (!user && req.query.token) {
      try {
        const decoded = verifyJwtToken(req.query.token, { requiredPurpose: TOKEN_PURPOSES.ACCESS });
        const tokenUser = await User.findById(decoded.id);
        if (tokenUser && tokenUser.is_active && isTokenSessionValid(decoded, tokenUser)) {
          user = tokenUser;
        }
      } catch (error) {
        return res.status(401).json({ error: 'Invalid token' });
      }
    }

    if (!user) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    // Check if the attachment exists and belongs to the specified diary entry
    const attachmentQuery = `
      SELECT da.*, de.user_id
      FROM diary_attachments da
      JOIN diary_entries de ON da.diary_entry_id = de.id
      WHERE da.diary_entry_id = $1 AND da.file_url LIKE $2
    `;

    const attachmentResult = await db.query(attachmentQuery, [diaryEntryId, `%${sanitizedFilename}`]);

    if (attachmentResult.rows.length === 0) {
      return res.status(404).json({ error: 'Image not found' });
    }

    const attachment = attachmentResult.rows[0];

    // Check access permissions - only owner can view diary images
    // Use string comparison to handle potential type mismatches
    if (String(user.id) !== String(attachment.user_id)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Build and validate file path to prevent path traversal
    const uploadsDir = path.resolve(__dirname, '../../uploads/diary');
    const imagePath = path.join(uploadsDir, sanitizedFilename);
    const resolvedPath = path.resolve(imagePath);

    // Verify the resolved path is within the uploads directory
    if (!resolvedPath.startsWith(uploadsDir + path.sep) && resolvedPath !== uploadsDir) {
      return res.status(400).json({ error: 'Invalid file path' });
    }

    // Check if file exists
    try {
      await fs.access(resolvedPath);
    } catch (error) {
      return res.status(404).json({ error: 'Image file not found on disk' });
    }

    // Set appropriate headers
    res.setHeader('Content-Type', attachment.file_type || 'image/webp');
    res.setHeader('Cache-Control', 'private, max-age=31536000'); // Cache for 1 year

    // Send file
    res.sendFile(resolvedPath);

  } catch (error) {
    console.error('Error serving diary image:', error);
    res.status(500).json({ error: 'Failed to serve image' });
  }
};

// Delete diary image
const deleteDiaryImage = async (req, res) => {
  try {
    const userId = req.user.id;
    const { id: diaryEntryId, attachmentId } = req.params;

    // Verify diary entry belongs to user
    const entry = await Diary.findById(diaryEntryId, userId);
    if (!entry) {
      return res.status(404).json({ error: 'Diary entry not found' });
    }

    // Get attachment details before deletion
    const attachmentQuery = `
      SELECT da.* FROM diary_attachments da
      JOIN diary_entries de ON da.diary_entry_id = de.id
      WHERE da.id = $1 AND de.user_id = $2
    `;
    const attachmentResult = await db.query(attachmentQuery, [attachmentId, userId]);

    if (attachmentResult.rows.length === 0) {
      return res.status(404).json({ error: 'Image not found' });
    }

    const attachment = attachmentResult.rows[0];

    // Delete from database
    await Diary.deleteAttachment(attachmentId, userId);

    // Delete file from disk
    const filename = path.basename(attachment.file_url);
    const filePath = path.join(__dirname, '../../uploads/diary', filename);
    try {
      await fs.unlink(filePath);
      console.log(`Deleted diary image: ${filePath}`);
    } catch (error) {
      console.error('Failed to delete diary image file %s:', filePath, error.message);
    }

    res.json({ message: 'Image deleted successfully' });

  } catch (error) {
    console.error('Error deleting diary image:', error);
    res.status(500).json({ error: 'Failed to delete image' });
  }
};

// Upload attachment to diary entry (legacy - kept for backward compatibility)
const uploadAttachment = [
  upload.single('file'),
  async (req, res) => {
    try {
      const userId = req.user.id;
      const { id } = req.params;

      if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded' });
      }

      const attachmentData = {
        fileUrl: req.file.path,
        fileType: req.file.mimetype,
        fileName: req.file.originalname,
        fileSize: req.file.size
      };

      const attachment = await Diary.addAttachment(id, attachmentData, userId);

      res.status(201).json({
        attachment,
        message: 'File uploaded successfully'
      });
    } catch (error) {
      console.error('Error uploading attachment:', error);

      if (error.message === 'Diary entry not found or access denied') {
        return res.status(404).json({ error: error.message });
      }

      res.status(500).json({ error: 'Failed to upload file' });
    }
  }
];

// Delete attachment from diary entry
const deleteAttachment = async (req, res) => {
  try {
    const userId = req.user.id;
    const { attachmentId } = req.params;

    const attachment = await Diary.deleteAttachment(attachmentId, userId);

    if (!attachment) {
      return res.status(404).json({ error: 'Attachment not found' });
    }

    res.json({ message: 'Attachment deleted successfully' });
  } catch (error) {
    console.error('Error deleting attachment:', error);
    res.status(500).json({ error: 'Failed to delete attachment' });
  }
};

// Get user's diary tags
const getTags = async (req, res) => {
  try {
    const userId = req.user.id;
    const tags = await Diary.getTagsList(userId);

    res.json({ tags });
  } catch (error) {
    console.error('Error fetching diary tags:', error);
    res.status(500).json({ error: 'Failed to fetch tags' });
  }
};

// Get diary statistics
const getStats = async (req, res) => {
  try {
    const userId = req.user.id;
    const { startDate, endDate, entryType } = req.query;

    const filters = { startDate, endDate, entryType };
    const stats = await Diary.getStats(userId, filters);

    res.json({ stats });
  } catch (error) {
    console.error('Error fetching diary statistics:', error);
    res.status(500).json({ error: 'Failed to fetch statistics' });
  }
};

// Search diary entries
const searchEntries = async (req, res) => {
  try {
    const userId = req.user.id;
    const {
      q: search,
      entryType,
      marketBias,
      tags
    } = req.query;

    const searchStr = ensureString(search);
    if (!searchStr || searchStr.trim().length < 2) {
      return res.status(400).json({ error: 'Search query must be at least 2 characters' });
    }

    const { page, limit, offset } = pagination(req.query, 20);
    const filters = {
      search: searchStr.trim(),
      limit,
      offset,
      entryType,
      marketBias
    };

    // Parse tags if provided
    if (tags) {
      filters.tags = Array.isArray(tags) ? tags : [tags];
    }

    const result = await Diary.findByUser(userId, filters);

    res.json({
      entries: result.entries,
      pagination: {
        page,
        limit,
        total: result.total,
        pages: Math.ceil(result.total / limit)
      }
    });
  } catch (error) {
    console.error('Error searching diary entries:', error);
    res.status(500).json({ error: 'Failed to search diary entries' });
  }
};

const isValidAnalysisRequestId = requestId => (
  typeof requestId === 'string' &&
  requestId.length >= 8 &&
  requestId.length <= 100 &&
  /^[A-Za-z0-9_-]+$/.test(requestId)
);

const getTrackedJournalAnalysis = async (userId, requestId) => {
  const result = await db.query(
    `SELECT request_id, start_date, end_date, status, analysis,
            entries_analyzed, error, created_at, completed_at
     FROM diary_ai_analyses
     WHERE user_id = $1 AND request_id = $2`,
    [userId, requestId]
  );

  return result.rows[0] || null;
};

const formatTrackedJournalAnalysis = analysisRequest => ({
  request_id: analysisRequest.request_id,
  status: analysisRequest.status,
  analysis: analysisRequest.analysis,
  entriesAnalyzed: analysisRequest.entries_analyzed,
  dateRange: {
    startDate: analysisRequest.start_date,
    endDate: analysisRequest.end_date
  },
  error: analysisRequest.error || undefined,
  created_at: analysisRequest.created_at,
  completed_at: analysisRequest.completed_at
});

const getJournalAnalysisMaxTokens = () => {
  const configuredLimit = String(process.env.JOURNAL_AI_MAX_TOKENS || '').trim();

  // Self-hosted deployments are uncapped by default. A value of 0 also means
  // "use the selected provider/model's own output limit".
  if (!configuredLimit || configuredLimit === '0') {
    return null;
  }

  const parsedLimit = Number(configuredLimit);
  if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) {
    console.warn('[AI] Ignoring invalid JOURNAL_AI_MAX_TOKENS value; journal analysis will use the provider limit');
    return null;
  }

  return parsedLimit;
};

// AI Analysis of diary entries
const analyzeEntries = async (req, res) => {
  const userId = req.user.id;
  const { startDate, endDate, request_id: requestId } = req.query;
  let trackingStarted = false;
  let heartbeat = null;

  try {
    // Validate date range
    if (!startDate || !endDate) {
      return res.status(400).json({ 
        error: 'Both startDate and endDate are required' 
      });
    }

    if (requestId && !isValidAnalysisRequestId(requestId)) {
      return res.status(400).json({ error: 'Invalid analysis request ID' });
    }

    if (requestId) {
      const insertResult = await db.query(
        `INSERT INTO diary_ai_analyses
           (user_id, request_id, start_date, end_date, status)
         VALUES ($1, $2, $3, $4, 'processing')
         ON CONFLICT (user_id, request_id) DO NOTHING
         RETURNING id`,
        [userId, requestId, startDate, endDate]
      );

      trackingStarted = insertResult.rows.length > 0;
      if (!trackingStarted) {
        const existingRequest = await getTrackedJournalAnalysis(userId, requestId);
        if (existingRequest?.status === 'completed') {
          return res.json(formatTrackedJournalAnalysis(existingRequest));
        }
        if (existingRequest?.status === 'processing') {
          return res.status(202).json(formatTrackedJournalAnalysis(existingRequest));
        }
        if (existingRequest?.status === 'failed') {
          return res.status(500).json({
            ...formatTrackedJournalAnalysis(existingRequest),
            error: existingRequest.error || 'Failed to analyze diary entries'
          });
        }

        throw new Error('Could not initialize journal analysis tracking');
      }

      // Tells a page that comes back whether this is still being worked on.
      heartbeat = setInterval(() => {
        db.query(
          `UPDATE diary_ai_analyses SET updated_at = CURRENT_TIMESTAMP
           WHERE user_id = $1 AND request_id = $2 AND status = 'processing'`,
          [userId, requestId]
        ).catch(error => console.warn('[AI] Journal analysis heartbeat failed:', error.message));
      }, 20 * 1000);
      heartbeat.unref?.();
    }

    // Fetch entries for the specified date range
    const entries = await Diary.findByDateRange(userId, startDate, endDate);

    if (!entries || entries.length === 0) {
      if (requestId) {
        await db.query(
          `UPDATE diary_ai_analyses
           SET status = 'completed', entries_analyzed = 0,
               completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
           WHERE user_id = $1 AND request_id = $2`,
          [userId, requestId]
        );
      }

      return res.json({
        request_id: requestId || null,
        status: 'completed',
        analysis: null,
        entriesAnalyzed: 0,
        dateRange: { startDate, endDate },
        message: 'No diary entries found in the specified date range'
      });
    }

    // Prepare journal data for AI analysis
    const journalData = entries.map(entry => ({
      date: entry.entry_date,
      title: entry.title,
      content: entry.content,
      marketBias: entry.market_bias,
      keyLevels: entry.key_levels,
      watchlist: entry.watchlist,
      lessonsLearned: entry.lessons_learned,
      followedPlan: entry.followed_plan,
      tags: entry.tags
    }));

    // Create analysis prompt
    const AITraderContext = require('../services/aiTraderContext');
    const dossierText = await AITraderContext.render(userId, {
      sections: ['profile', 'observed', 'behavior', 'playbooks', 'risk']
    });
    const prompt = createJournalAnalysisPrompt(journalData, startDate, endDate, dossierText);

    // Generate AI analysis
    console.log('[AI] Generating AI analysis for diary entries...');
    const analysis = await aiService.generateResponse(userId, prompt, {
      maxTokens: getJournalAnalysisMaxTokens(),
      temperature: 0.7
    });

    if (requestId) {
      await db.query(
        `UPDATE diary_ai_analyses
         SET status = 'completed', analysis = $3, entries_analyzed = $4,
             error = NULL, completed_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE user_id = $1 AND request_id = $2`,
        [userId, requestId, analysis, entries.length]
      );
    }

    res.json({
      request_id: requestId || null,
      status: 'completed',
      analysis,
      entriesAnalyzed: entries.length,
      dateRange: { startDate, endDate }
    });
  } catch (error) {
    console.error('Error analyzing diary entries:', error);

    if (requestId && trackingStarted) {
      try {
        await db.query(
          `UPDATE diary_ai_analyses
           SET status = 'failed', error = $3, completed_at = CURRENT_TIMESTAMP,
               updated_at = CURRENT_TIMESTAMP
           WHERE user_id = $1 AND request_id = $2 AND status = 'processing'`,
          [userId, requestId, 'Failed to analyze diary entries']
        );
      } catch (trackingError) {
        console.error('Error recording failed diary analysis:', trackingError);
      }
    }

    return sendAIUnavailable(res);
  } finally {
    clearInterval(heartbeat);
  }
};

const getAnalysisStatus = async (req, res) => {
  try {
    const { requestId } = req.params;

    if (!isValidAnalysisRequestId(requestId)) {
      return res.status(400).json({ error: 'Invalid analysis request ID' });
    }

    const analysisRequest = await getTrackedJournalAnalysis(req.user.id, requestId);
    if (!analysisRequest) {
      return res.status(404).json({ error: 'Journal analysis request not found' });
    }

    return res.json(formatTrackedJournalAnalysis(analysisRequest));
  } catch (error) {
    console.error('Error fetching diary analysis status:', error);
    return res.status(500).json({ error: 'Failed to fetch journal analysis status' });
  }
};

// The newest analysis of the last day, so the journal page can pick up one that
// was left running or finished while the user was elsewhere.
const getLatestAnalysis = async (req, res) => {
  try {
    const result = await db.query(
      `SELECT request_id, start_date::text AS start_date, end_date::text AS end_date, status, analysis,
              entries_analyzed, error, created_at, completed_at
       FROM diary_ai_analyses
       WHERE user_id = $1 AND created_at > NOW() - INTERVAL '24 hours'
         AND (status <> 'processing' OR updated_at > NOW() - INTERVAL '90 seconds')
       ORDER BY created_at DESC
       LIMIT 1`,
      [req.user.id]
    );
    return res.json({ latest: result.rows[0] ? formatTrackedJournalAnalysis(result.rows[0]) : null });
  } catch (error) {
    console.error('Error fetching latest diary analysis:', error);
    return res.status(500).json({ error: 'Failed to fetch the latest journal analysis' });
  }
};

// Helper function to create the analysis prompt
const createJournalAnalysisPrompt = (journalData, startDate, endDate, dossierText = '') => {
  const entriesText = journalData.map(entry => `
Date: ${entry.date}
${entry.title ? `Title: ${entry.title}` : ''}
${entry.marketBias ? `Market Bias: ${entry.marketBias}` : ''}
${entry.content ? `Content: ${entry.content}` : ''}
${entry.lessonsLearned ? `Lessons Learned: ${entry.lessonsLearned}` : ''}
${entry.keyLevels ? `Key Levels: ${entry.keyLevels}` : ''}
${entry.watchlist && entry.watchlist.length > 0 ? `Watchlist: ${entry.watchlist.join(', ')}` : ''}
${entry.followedPlan !== null ? `Followed Plan: ${entry.followedPlan ? 'Yes' : 'No'}` : ''}
${entry.tags && entry.tags.length > 0 ? `Tags: ${entry.tags.join(', ')}` : ''}
---
  `).join('\n');

  const AITraderContext = require('../services/aiTraderContext');
  const dossierSection = dossierText
    ? `${dossierText}\n\n${AITraderContext.focusGuidelines()}\n\n`
    : '';

  return `You are an experienced trading mentor analyzing a trader's journal entries. Give an analysis and practical suggestions grounded in what the entries actually say.

${dossierSection}JOURNAL ENTRIES (${startDate} to ${endDate}, ${journalData.length} ${journalData.length === 1 ? 'entry' : 'entries'}):
${entriesText}

${EVIDENCE_RULES}
- Treat something as a pattern only when it shows up in several entries, and say how many. With only a few entries, say the period is too short to show patterns.
- Feelings and motives belong to the trader: describe them only as the trader wrote them, quoting or paraphrasing their words. Do not diagnose them.

Please analyze these journal entries and provide the sections below. Keep a section to one line when the entries support nothing more:

1. **SUMMARY**: A brief overview of the period and of patterns that recur across entries

2. **WHAT IS WORKING**: Up to 3 things the entries show the trader doing well, with how many entries show each

3. **WHAT TO REVIEW**: Up to 3 recurring issues, with how many entries show each

4. **KEY OBSERVATIONS**: What the entries say about discipline and decision-making, in the trader's own terms

5. **SUGGESTIONS**: Up to 3 specific things to try or check

6. **RISK MANAGEMENT**: What the entries say about risk management

7. **EMOTIONS AND DISCIPLINE**: What the trader wrote about their emotions and plan-following, in their words, without judging their character

Please be specific, constructive, and focus on actionable advice. Where the journal entries confirm or contradict the trader's dossier (their goals, flagged patterns, playbook rules), say so explicitly. Use a professional but encouraging tone. Format your response clearly with the sections above.`;
};

// General Notes functions
const getGeneralNotes = async (req, res, next) => {
  try {
    const query = `
      SELECT * FROM general_notes
      WHERE user_id = $1
      ORDER BY is_pinned DESC, updated_at DESC
    `;
    const result = await db.query(query, [req.user.id]);
    res.json({ notes: result.rows });
  } catch (error) {
    next(error);
  }
};

const createGeneralNote = async (req, res, next) => {
  try {
    const { title, content, isPinned = true } = req.body;

    if (!content || !content.trim()) {
      return res.status(400).json({ error: 'Content is required' });
    }

    const query = `
      INSERT INTO general_notes (user_id, title, content, is_pinned)
      VALUES ($1, $2, $3, $4)
      RETURNING *
    `;
    const result = await db.query(query, [req.user.id, title, content.trim(), isPinned]);
    res.status(201).json({ note: result.rows[0] });
  } catch (error) {
    next(error);
  }
};

const updateGeneralNote = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { title, content, isPinned } = req.body;

    // Verify ownership
    const checkQuery = 'SELECT * FROM general_notes WHERE id = $1 AND user_id = $2';
    const checkResult = await db.query(checkQuery, [id, req.user.id]);

    if (checkResult.rows.length === 0) {
      return res.status(404).json({ error: 'Note not found' });
    }

    const updates = [];
    const values = [];
    let paramCount = 1;

    if (title !== undefined) {
      updates.push(`title = $${paramCount}`);
      values.push(title);
      paramCount++;
    }

    if (content !== undefined) {
      updates.push(`content = $${paramCount}`);
      values.push(content);
      paramCount++;
    }

    if (isPinned !== undefined) {
      updates.push(`is_pinned = $${paramCount}`);
      values.push(isPinned);
      paramCount++;
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'No updates provided' });
    }

    values.push(id, req.user.id);
    const query = `
      UPDATE general_notes
      SET ${updates.join(', ')}
      WHERE id = $${paramCount} AND user_id = $${paramCount + 1}
      RETURNING *
    `;

    const result = await db.query(query, values);
    res.json({ note: result.rows[0] });
  } catch (error) {
    next(error);
  }
};

const deleteGeneralNote = async (req, res, next) => {
  try {
    const { id } = req.params;

    const query = 'DELETE FROM general_notes WHERE id = $1 AND user_id = $2 RETURNING *';
    const result = await db.query(query, [id, req.user.id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Note not found' });
    }

    res.json({ message: 'Note deleted successfully' });
  } catch (error) {
    next(error);
  }
};

// Get structured trade summary + existing diary entry for the end-of-day wrap-up
const getSessionSummary = async (req, res) => {
  try {
    const userId = req.user.id;
    const requestedDate = typeof req.query.date === 'string' ? req.query.date.trim() : '';

    let sessionDate = requestedDate;
    if (sessionDate) {
      let validDate = false;
      if (/^\d{4}-\d{2}-\d{2}$/.test(sessionDate)) {
        const [y, m, d] = sessionDate.split('-').map(Number);
        const dt = new Date(Date.UTC(y, m - 1, d));
        validDate = dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
      }
      if (!validDate) {
        return res.status(400).json({ error: 'Invalid date format. Use a valid YYYY-MM-DD calendar date' });
      }
    }
    // The session's trades are the ones that closed on this day in the
    // user's timezone, the day the Dashboard and Calendar show them on.
    const tz = await getReportTimezone(userId);
    if (!sessionDate) {
      sessionDate = getDateInTimezone(new Date(), tz, false) || new Date().toISOString().slice(0, 10);
    }

    // The user's breakeven setting decides wins and losses, as on the Dashboard.
    const breakevenRule = breakevenPredicate({
      gross: `(${fxUsd('pnl', 't')} + COALESCE(${fxUsd('commission', 't')}, 0) + COALESCE(${fxUsd('fees', 't')}, 0))`,
      tickSize: 't.tick_size',
      pointValue: 't.point_value',
      quantity: 't.quantity',
      underlying: 't.underlying_asset'
    }, await getBreakevenToleranceConfig(userId));

    const [tradesResult, existingEntryResult] = await Promise.all([
      db.query(
        `
          SELECT
            t.id,
            t.symbol,
            t.entry_time,
            t.exit_time,
            ${fxUsd('pnl', 't')} AS pnl,
            ${breakevenRule.is} AS is_breakeven
          FROM trades t
          WHERE t.user_id = $1
            AND ${tradeDaySql('t', '$3')} = $2::date
            AND t.exit_price IS NOT NULL
            AND t.pnl IS NOT NULL
            AND NOT COALESCE('sample' = ANY(t.tags), false)
          ORDER BY COALESCE(t.exit_time, t.entry_time) ASC, t.id ASC
        `,
        [userId, sessionDate, tz]
      ),
      db.query(
        `
          SELECT *
          FROM diary_entries
          WHERE user_id = $1
            AND entry_date = $2
            AND entry_type = 'diary'
            AND NOT COALESCE('sample' = ANY(tags), false)
          -- Prefer the entry a previous wrap-up created over other journal
          -- entries written the same day.
          ORDER BY (COALESCE(title, '') LIKE 'Session Wrap-Up%') DESC,
                   updated_at DESC NULLS LAST, created_at DESC
          LIMIT 1
        `,
        [userId, sessionDate]
      )
    ]);

    const existingEntry = existingEntryResult.rows[0] || null;

    const trades = tradesResult.rows.map(row => ({
      id: row.id,
      symbol: String(row.symbol || '').trim().toUpperCase(),
      pnl: Number(row.pnl) || 0,
      is_breakeven: row.is_breakeven === true
    }));

    // Revenge trades under the shared rule (revengeRule.js), detected over the
    // full history so a loss late yesterday still counts as a trigger.
    let revenge = null;
    try {
      const RevengeDetectionService = require('../services/revengeDetectionService');
      revenge = await RevengeDetectionService.revengeTradesFor(userId, trades.map(t => t.id));
    } catch (error) {
      console.warn('[DIARY] Revenge trade count unavailable:', error.message);
    }

    let netPnl = 0;
    let wins = 0;
    let losses = 0;
    let breakeven = 0;
    let bestTrade = null;
    let worstTrade = null;
    const symbolSet = new Set();

    for (const t of trades) {
      netPnl += t.pnl;
      if (t.symbol) symbolSet.add(t.symbol);
      if (t.is_breakeven || t.pnl === 0) breakeven += 1;
      else if (t.pnl > 0) wins += 1;
      else losses += 1;

      if (t.pnl > 0) {
        if (!bestTrade || t.pnl > bestTrade.pnl) {
          bestTrade = { id: t.id, symbol: t.symbol, pnl: Math.round(t.pnl * 100) / 100 };
        }
      } else if (t.pnl < 0) {
        if (!worstTrade || t.pnl < worstTrade.pnl) {
          worstTrade = { id: t.id, symbol: t.symbol, pnl: Math.round(t.pnl * 100) / 100 };
        }
      }
    }

    const tradeCount = trades.length;
    const winRate = tradeCount > 0 ? Math.round((wins / tradeCount) * 1000) / 10 : 0;

    res.json({
      date: sessionDate,
      tradeCount,
      wins,
      losses,
      breakeven,
      netPnl: Math.round(netPnl * 100) / 100,
      winRate,
      bestTrade,
      worstTrade,
      symbols: Array.from(symbolSet).slice(0, 25),
      linkedTradeIds: trades.slice(0, 500).map(t => t.id),
      revengeTrades: revenge ? revenge.count : 0,
      revengeRule: revenge ? revenge.description.short : null,
      existingEntry: existingEntry
        ? {
            id: existingEntry.id,
            title: existingEntry.title,
            content: existingEntry.content,
            market_bias: existingEntry.market_bias,
            followed_plan: existingEntry.followed_plan,
            lessons_learned: existingEntry.lessons_learned,
            tags: existingEntry.tags || [],
            watchlist: existingEntry.watchlist || [],
            linked_trades: existingEntry.linked_trades || []
          }
        : null
    });
  } catch (error) {
    console.error('Error building session summary:', error);
    res.status(500).json({ error: 'Failed to load session summary' });
  }
};

module.exports = {
  getSessionSummary,
  getEntries,
  getTodaysEntry,
  getEntry,
  getEntryByDate,
  createEntry,
  updateEntry,
  deleteEntry,
  uploadAttachment,
  uploadDiaryImages,
  getDiaryImage,
  deleteDiaryImage,
  deleteAttachment,
  getTags,
  getStats,
  searchEntries,
  analyzeEntries,
  getAnalysisStatus,
  getLatestAnalysis,
  getGeneralNotes,
  createGeneralNote,
  updateGeneralNote,
  deleteGeneralNote
};
