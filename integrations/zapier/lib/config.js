'use strict';

// Where the app talks to. Cloud users leave "Server URL" blank; self-hosted
// users enter the address they open TradeTally at (it must be reachable from
// Zapier's servers). Every call goes to <origin>/api/v1.
const DEFAULT_SERVER_URL = 'https://tradetally.io';

function normalizeServerUrl(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return DEFAULT_SERVER_URL;

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch (error) {
    throw new Error(`"${value}" is not a valid server URL. Use the address you open TradeTally at, for example https://tradetally.example.com`);
  }

  // Zapier's publishing rules require HTTPS for every endpoint.
  if (parsed.protocol !== 'https:') {
    throw new Error('The server URL must use https://');
  }

  // Accept a pasted API URL too: https://host/api or https://host/api/v1
  const path = parsed.pathname.replace(/\/+$/, '').replace(/\/api(\/v1)?$/i, '');
  return `${parsed.protocol}//${parsed.host}${path}`;
}

function apiBase(bundle) {
  return `${normalizeServerUrl(bundle.authData && bundle.authData.server_url)}/api/v1`;
}

function appBase(bundle) {
  return normalizeServerUrl(bundle.authData && bundle.authData.server_url);
}

module.exports = {
  DEFAULT_SERVER_URL,
  apiBase,
  appBase,
  normalizeServerUrl
};
