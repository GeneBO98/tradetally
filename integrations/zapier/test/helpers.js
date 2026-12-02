'use strict';

const crypto = require('crypto');
const nock = require('nock');

const API = 'https://tradetally.io';
const KEY = 'tt_live_0123456789abcdef0123456789abcdef';

const authData = (extra = {}) => ({ api_key: KEY, ...extra });

// Mock for the default cloud server that also asserts the API key header.
const api = () => nock(API).matchHeader('x-api-key', KEY);

const v1Error = (code, message, details) => ({
  error: { code, message, ...(details ? { details } : {}) },
  requestId: 'req_test'
});

// AppError messages are JSON-encoded {message, code, status}.
const parseAppError = (error) => {
  try {
    return JSON.parse(error.message);
  } catch (e) {
    return { message: error.message };
  }
};

const SECRET = 'whsec_test_secret';

// Builds what Zapier hands a hook perform(): the parsed body plus the raw
// request with Zapier's Http- prefixed header names, signed like
// webhookService.deliverEventToWebhook does (timestamp in Unix seconds).
function delivery(body, { secret = SECRET, tamper = false, timestamp, content } = {}) {
  const raw = content !== undefined ? content : JSON.stringify(body);
  const ts = timestamp !== undefined ? String(timestamp) : String(Math.floor(Date.now() / 1000));
  const signature = crypto.createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex');
  return {
    subscribeData: { id: 'wh_1', secret: SECRET },
    cleanedRequest: body,
    rawRequest: {
      method: 'POST',
      querystring: '',
      headers: {
        'Content-Type': 'application/json',
        'Http-X-Tradetally-Event': body && body.type,
        'Http-X-Tradetally-Timestamp': ts,
        'Http-X-Tradetally-Signature': `sha256=${tamper ? signature.replace(/.$/, signature.endsWith('0') ? '1' : '0') : signature}`
      },
      content: tamper ? raw.replace('TSLA', 'GME') : raw
    }
  };
}

module.exports = { API, KEY, SECRET, api, authData, delivery, parseAppError, v1Error };
