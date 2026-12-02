// Template values such as FINNHUB_API_KEY=your_finnhub_api_key_here are left
// in place when someone copies .env.example to .env. A plain truthiness check
// would treat them as configured keys and send them to the provider, so all
// API-key presence checks go through this helper instead.

// Matches the "your_..._here" / "your-...-here" template style only (plus a
// bare "your_api_key"-style value). Real keys never start with "your".
const PLACEHOLDER_PATTERN = /^your[_-][a-z0-9_-]*$/i;

function isPlaceholderValue(value) {
  if (typeof value !== 'string') return false;
  return PLACEHOLDER_PATTERN.test(value.trim());
}

// Returns the trimmed env value, or null when it is unset, blank or a
// template placeholder.
function getEnvKey(name) {
  const raw = process.env[name];
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || isPlaceholderValue(value)) return null;
  return value;
}

function hasEnvKey(name) {
  return getEnvKey(name) !== null;
}

module.exports = {
  isPlaceholderValue,
  getEnvKey,
  hasEnvKey
};
