const { getPublicBaseUrl } = require('../../src/utils/publicBaseUrl');

function req(headers = {}, protocol = 'http') {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { protocol, get: name => lower[name.toLowerCase()] };
}

describe('getPublicBaseUrl', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env = { ...env, FRONTEND_URL: 'https://tradetally.example' };
  });
  afterAll(() => {
    process.env = env;
  });

  test('keeps the existing issuers unchanged', () => {
    expect(getPublicBaseUrl(req({ host: 'tradetally.io', 'x-forwarded-proto': 'https' }))).toBe('https://tradetally.io');
    expect(getPublicBaseUrl(req({ host: 'tradetally.io', 'x-forwarded-proto': 'http' }))).toBe('https://tradetally.io');
    // Co-located Discourse container and local development stay on http.
    expect(getPublicBaseUrl(req({ host: '172.27.0.1:3000' }))).toBe('http://172.27.0.1:3000');
    expect(getPublicBaseUrl(req({ host: 'localhost:5173' }))).toBe('http://localhost:5173');
    expect(getPublicBaseUrl(req({ host: '127.0.0.1' }))).toBe('http://127.0.0.1');
  });

  test('only http and https are accepted from X-Forwarded-Proto', () => {
    for (const proto of ['evil', 'javascript', 'https://attacker.example#', 'ftp']) {
      expect(getPublicBaseUrl(req({ host: 'tradetally.io', 'x-forwarded-proto': proto }))).toBe('https://tradetally.io');
      expect(getPublicBaseUrl(req({ host: 'localhost:3000', 'x-forwarded-proto': proto }))).toBe('http://localhost:3000');
    }
  });

  test('a public host that merely contains a local name is upgraded to https', () => {
    expect(getPublicBaseUrl(req({ host: 'localhost.attacker.example', 'x-forwarded-proto': 'http' }))).toBe('https://localhost.attacker.example');
    expect(getPublicBaseUrl(req({ host: '127.0.0.1.nip.io' }))).toBe('https://127.0.0.1.nip.io');
  });

  test('a malformed Host falls back to the configured origin', () => {
    for (const host of ['attacker.example/path?', 'user@attacker.example', 'a b', 'attacker.example"', 'x\u0085y']) {
      expect(getPublicBaseUrl(req({ host, 'x-forwarded-proto': 'https' }))).toBe('https://tradetally.example');
    }
  });
});
