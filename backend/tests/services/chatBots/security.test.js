jest.mock('../../../src/config/database', () => ({ query: jest.fn(), withTransaction: jest.fn() }));
jest.mock('../../../src/services/chatBots/commands', () => ({
  executeCommand: jest.fn(),
  helpText: jest.fn(() => 'help'),
  notLinkedText: jest.fn(() => 'not linked'),
  NOTE_MAX_LENGTH: 2000
}));

const crypto = require('crypto');
const discord = require('../../../src/services/chatBots/discord');
const telegram = require('../../../src/services/chatBots/telegram');

function keyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex');
  return { publicKeyHex: raw, privateKey };
}

function sign(privateKey, timestamp, body) {
  return crypto.sign(null, Buffer.concat([Buffer.from(timestamp), body]), privateKey).toString('hex');
}

describe('Discord Ed25519 signature verification', () => {
  const { publicKeyHex, privateKey } = keyPair();
  const body = Buffer.from(JSON.stringify({ type: 1 }));
  const now = Math.floor(Date.now() / 1000);
  const ts = String(now);

  test('accepts a valid signature over timestamp + raw body', () => {
    expect(discord.verifySignature(body, sign(privateKey, ts, body), ts, publicKeyHex, now)).toBe(true);
  });

  test('rejects a tampered body', () => {
    const sig = sign(privateKey, ts, body);
    expect(discord.verifySignature(Buffer.from('{"type":2}'), sig, ts, publicKeyHex, now)).toBe(false);
  });

  test('rejects a signature from another key', () => {
    const other = keyPair();
    expect(discord.verifySignature(body, sign(other.privateKey, ts, body), ts, publicKeyHex, now)).toBe(false);
  });

  test('rejects a replayed (stale) timestamp even with a valid signature', () => {
    const old = String(now - 301);
    expect(discord.verifySignature(body, sign(privateKey, old, body), old, publicKeyHex, now)).toBe(false);
  });

  test('rejects malformed headers and non-buffer bodies', () => {
    const sig = sign(privateKey, ts, body);
    expect(discord.verifySignature(body, 'zz', ts, publicKeyHex, now)).toBe(false);
    expect(discord.verifySignature(body, sig, 'abc', publicKeyHex, now)).toBe(false);
    expect(discord.verifySignature(body, sig, ts, '', now)).toBe(false);
    expect(discord.verifySignature(body.toString(), sig, ts, publicKeyHex, now)).toBe(false);
  });
});

describe('Telegram secret header', () => {
  test('accepts only the exact configured secret', () => {
    expect(telegram.verifySecretHeader('s3cret_value', 's3cret_value')).toBe(true);
    expect(telegram.verifySecretHeader('s3cret_valuX', 's3cret_value')).toBe(false);
    expect(telegram.verifySecretHeader('s3cret', 's3cret_value')).toBe(false);
    expect(telegram.verifySecretHeader(undefined, 's3cret_value')).toBe(false);
    expect(telegram.verifySecretHeader('anything', '')).toBe(false);
  });
});
