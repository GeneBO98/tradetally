const multer = require('multer');
const { createRateLimiter } = require('../utils/rateLimit');
const { isSupportedImportFileName, unsupportedFileMessage } = require('../utils/csv/fileNormalizer');

// Shared by the web routes (/api/trades/import*) and the v1 API
// (/api/v1/trades/import) so both accept the same files and share one
// rate-limit budget.
const upload = multer({
  storage: multer.memoryStorage(), // Store in memory
  limits: { fileSize: parseInt(process.env.MAX_FILE_SIZE) || 52428800 }, // 50MB default
  fileFilter: (req, file, cb) => {
    console.log('Multer fileFilter - file:', {
      originalname: file.originalname,
      mimetype: file.mimetype,
      fieldname: file.fieldname
    });

    const name = file.originalname.toLowerCase();
    // Trust supported export extensions — browsers/OSes report delimited and
    // Sierra Chart files with many different mimetypes. Workbooks, archives and
    // HTML reports are converted to CSV by the import normalizer.
    const isTradeExport = isSupportedImportFileName(name);
    const isImage = /\.(jpe?g|png|gif)$/.test(name) && /^image\//.test(file.mimetype);

    console.log('File validation:', { isTradeExport, isImage, actualMimetype: file.mimetype });

    if (isTradeExport || isImage) {
      return cb(null, true);
    }
    console.log('File rejected - invalid type');
    const error = new Error(/\.(jpe?g|png|gif)$/.test(name) ? 'Invalid file type' : unsupportedFileMessage(name));
    error.statusCode = 400;
    cb(error);
  }
});

// Each CSV import does up to 2 requests against this limiter (/import/validate
// then /import), and delete operations share the same budget. The default of
// 100 leaves room for ~50 bulk imports per 15-minute window. Self-hosters can
// raise it via IMPORT_RATE_LIMIT_MAX if their users routinely bulk-import more.
const importRateLimitMax = parseInt(process.env.IMPORT_RATE_LIMIT_MAX) || 100;
const importRateLimitWindowMs = parseInt(process.env.IMPORT_RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000;
const importLimiter = createRateLimiter({
  windowMs: importRateLimitWindowMs,
  max: importRateLimitMax,
  message: 'Too many import requests. Please try again later.'
});

module.exports = {
  upload,
  importLimiter
};
