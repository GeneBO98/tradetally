const notifications = require('./notificationService');

// Parsing and individual rows can fail for ordinary input errors. Only
// attribute those failures to the server when we have a technical signal.
function isServerFailure(error, stage) {
  const status = error.statusCode || error.status || error.response?.status;
  if (status >= 400 && status < 500) return false;
  if (status >= 500) return true;
  const code = String(error.code || '');
  if (/^(22|23)[A-Z0-9]{3}$/.test(code)) return false;
  if (/^(08|40|42|53|55|57|58|XX)[A-Z0-9]{3}$/.test(code) ||
      /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOSPC|EAI_AGAIN)$/.test(code) ||
      /connection terminated|timeout exceeded when trying to connect|query read timeout/i.test(error.message)) return true;
  return stage === 'server' || error instanceof TypeError || error instanceof ReferenceError;
}

function importFailureNotification(userId) {
  let notified = false;
  return async (reason = 'failed') => {
    if (notified) return;
    notified = true;
    const data = {
      title: reason === 'timeout' ? 'Trade import timed out' : 'Trade import interrupted',
      message: reason === 'timeout'
        ? 'Your trade import took longer than expected. Check Import History before retrying. Processing may still finish.'
        : 'A server issue interrupted your trade import. Some trades may have been saved. Check Import History before retrying.',
      timestamp: new Date().toISOString()
    };
    try {
      const saved = await notifications.saveNotification(userId, 'import_failed', data, { mobile: false });
      await notifications.sendSSENotification(userId, { type: 'import_failed', data, persisted: Boolean(saved) });
    } catch (error) {
      console.warn('[IMPORT] Could not notify user of import failure:', error.message);
    }
  };
}

module.exports = { isServerFailure, importFailureNotification };
