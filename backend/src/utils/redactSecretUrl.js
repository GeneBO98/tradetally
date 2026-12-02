/**
 * Strip secret tokens that live in URL paths (subscribable calendar feeds,
 * inbound trade-intake webhooks) before a URL is written to access logs.
 */
// Any segment under /api/calendar-feed/ other than the session routes
// (token, settings) is a feed path, however it is spelled or encoded: Express
// decodes params and matches paths case-insensitively, so "%61..." still
// serves the feed.
const PATTERNS = [
  [/(\/api\/calendar-feed\/)(?!(?:token|settings)(?:[/?#]|$))[^/?#]+?(\.ics)?(?=[/?#]|$)/gi, '$1[redacted]$2'],
  [/(\/api\/trade-intake\/in\/)[^/?#]+/gi, '$1[redacted]']
];

function redactSecretUrl(url) {
  if (typeof url !== 'string' || url.length === 0) return url;
  return PATTERNS.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), url);
}

module.exports = { redactSecretUrl };
