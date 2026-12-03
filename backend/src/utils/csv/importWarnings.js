/**
 * Import warnings that belong to a specific trade.
 *
 * File-level diagnostics stay as plain strings in `diagnostics.warnings`. When
 * a warning is about one trade, the parser also attaches a structured copy to
 * that trade (`trade.importWarnings`) so it can be stored with the trade and
 * shown next to it. `summary` repeats the string pushed to the file-level list
 * so the UI can show the linked version once instead of both.
 */

const IMPORT_WARNING_VERDICTS = Object.freeze({
  SAFE_TO_IGNORE: 'safe_to_ignore',
  REVIEW: 'review'
});

function createImportWarning({ code, message, detail = null, verdict = IMPORT_WARNING_VERDICTS.REVIEW, summary = null }) {
  if (!code || !message) {
    throw new Error('Import warnings need a code and a message');
  }
  return {
    code,
    message,
    detail,
    verdict,
    summary: summary || message
  };
}

function attachImportWarning(trade, warning) {
  if (!trade || !warning) return trade;
  const existing = Array.isArray(trade.importWarnings) ? trade.importWarnings : [];
  if (!existing.some(item => item.code === warning.code && item.message === warning.message)) {
    trade.importWarnings = [...existing, warning];
  }
  return trade;
}

module.exports = {
  IMPORT_WARNING_VERDICTS,
  createImportWarning,
  attachImportWarning
};
