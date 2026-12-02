const { redactSecretUrl } = require('../../src/utils/redactSecretUrl');

describe('redactSecretUrl', () => {
  test('redacts calendar feed tokens', () => {
    const token = 'a'.repeat(64);
    expect(redactSecretUrl(`/api/calendar-feed/${token}.ics?x=1`)).toBe('/api/calendar-feed/[redacted].ics?x=1');
  });

  test('redacts calendar feed paths however the token is encoded or cased', () => {
    const token = 'a'.repeat(64);
    expect(redactSecretUrl(`/api/calendar-feed/%61${token.slice(1)}.ics`)).toBe('/api/calendar-feed/[redacted].ics');
    expect(redactSecretUrl(`/API/Calendar-Feed/${token.toUpperCase()}.ICS?x=1`)).toBe('/API/Calendar-Feed/[redacted].ICS?x=1');
    expect(redactSecretUrl(`/api/calendar-feed/${token}`)).toBe('/api/calendar-feed/[redacted]');
    expect(redactSecretUrl('/API/TRADE-INTAKE/IN/tti_abc')).toBe('/API/TRADE-INTAKE/IN/[redacted]');
  });

  test('redacts trade intake tokens', () => {
    expect(redactSecretUrl('/api/trade-intake/in/tti_abcDEF123')).toBe('/api/trade-intake/in/[redacted]');
  });

  test('leaves other URLs and non-strings alone', () => {
    expect(redactSecretUrl('/api/calendar-feed/token')).toBe('/api/calendar-feed/token');
    expect(redactSecretUrl('/api/calendar-feed/settings')).toBe('/api/calendar-feed/settings');
    expect(redactSecretUrl('/api/calendar-feed?x=1')).toBe('/api/calendar-feed?x=1');
    expect(redactSecretUrl('/api/trades?page=2')).toBe('/api/trades?page=2');
    expect(redactSecretUrl(undefined)).toBeUndefined();
  });
});
