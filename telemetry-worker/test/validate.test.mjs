// Run with: node --test telemetry-worker/test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateReport } from '../src/validate.js';

const base = () => ({
  schema_version: 1,
  install_id: '3f2a9c1e-77aa-4b1c-9d2e-0c1b2a3d4e5f',
  app_version: '2.17.0',
  install_type: 'docker',
  node_major: 22,
  postgres_major: 16,
  platform: 'linux',
  arch: 'x64',
  period_start: '2026-12-02',
  period_end: '2026-12-03',
  errors: [
    {
      fingerprint: '9c1e77aa4b1c9d2e',
      kind: 'http_500',
      error_name: 'TypeError',
      error_code: null,
      http_method: 'POST',
      route: '/api/trades/:id',
      status: 500,
      frames: ['src/services/tradeService.js:42 TradeService.create'],
      count: 3
    },
    {
      fingerprint: '0011223344556677',
      kind: 'logged_error',
      error_name: 'Error',
      error_code: '23505',
      http_method: null,
      route: null,
      status: null,
      frames: [],
      count: 1
    }
  ]
});

test('accepts a well-formed report', () => {
  assert.equal(validateReport(base()).ok, true);
});

test('accepts an empty daily report', () => {
  assert.equal(validateReport({ ...base(), errors: [] }).ok, true);
});

test('rejects unknown top-level keys', () => {
  assert.equal(validateReport({ ...base(), hostname: 'box' }).ok, false);
});

test('rejects unknown error keys', () => {
  const r = base();
  r.errors[0].message = 'user@example.com failed';
  assert.equal(validateReport(r).ok, false);
});

test('rejects free text in allowlisted fields', () => {
  for (const [field, value] of [
    ['error_name', 'Error: user@example.com'],
    ['route', '/api/trades/8812?email=a@b.com'],
    ['frames', ['/home/alice/app/src/x.js:1']],
    ['error_code', 'not a code']
  ]) {
    const r = base();
    r.errors[0][field] = value;
    assert.equal(validateReport(r).ok, false, `${field} should be rejected`);
  }
});

test('rejects malformed ids, versions and dates', () => {
  assert.equal(validateReport({ ...base(), install_id: 'my-hostname' }).ok, false);
  assert.equal(validateReport({ ...base(), app_version: 'v2; drop table' }).ok, false);
  assert.equal(validateReport({ ...base(), period_end: '2026-02-30' }).ok, false);
  assert.equal(validateReport({ ...base(), period_start: '2026-12-04' }).ok, false);
});

test('rejects request fields on logged errors', () => {
  const r = base();
  r.errors[1].route = '/api/x';
  assert.equal(validateReport(r).ok, false);
});
