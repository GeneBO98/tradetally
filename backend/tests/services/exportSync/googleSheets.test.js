jest.mock('axios', () => {
  const fn = jest.fn();
  fn.post = jest.fn();
  fn.get = jest.fn();
  return fn;
});
jest.mock('../../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('../../../src/utils/logger', () => ({ info: jest.fn(), logError: jest.fn(), warn: jest.fn() }));

const axios = require('axios');
const client = require('../../../src/services/exportSync/googleSheetsClient');
const sheetsSync = require('../../../src/services/exportSync/googleSheetsSync');
const { mapTradeToRecord } = require('../../../src/services/exportSync/tradeRecords');
const { requestWithRetry } = require('../../../src/services/exportSync/http');

function record(overrides = {}) {
  return {
    tradeId: overrides.tradeId || 'trade-1',
    date: '2026-11-30',
    symbol: 'AAPL',
    side: 'long',
    quantity: 10,
    entryPrice: 100,
    exitPrice: 110,
    pnl: 98.5,
    commission: 1,
    fees: 0.5,
    rMultiple: 2,
    tags: ['breakout', 'a+'],
    strategy: 'momentum',
    notes: '=HYPERLINK("x")',
    link: 'https://app.example.com/trades/trade-1',
    sourceVersion: '2026-11-30 15:00:00.123456+00',
    ...overrides
  };
}

function httpError(status, data = {}, headers = {}) {
  const error = new Error(`Request failed with status code ${status}`);
  error.response = { status, data, headers };
  return error;
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GOOGLE_SHEETS_CLIENT_ID = 'gid';
  process.env.GOOGLE_SHEETS_CLIENT_SECRET = 'gsecret';
  process.env.GOOGLE_SHEETS_REDIRECT_URI = 'https://api.example.com/api/export-sync/google_sheets/callback';
  process.env.FRONTEND_URL = 'https://app.example.com';
});

describe('trade record mapping', () => {
  test('maps stored trade fields, close date in user timezone, notes excerpt', () => {
    const result = mapTradeToRecord({
      id: 'abc',
      symbol: 'MSFT',
      side: 'short',
      quantity: '5.00000000',
      entry_price: '400.5',
      exit_price: '390',
      pnl: '52.5',
      commission: '1.00',
      fees: '0.00',
      r_value: null,
      tags: ['x', 'x', ' y '],
      strategy: 'fade',
      notes: `${'word '.repeat(200)}`,
      // 02:30 UTC on Dec 1 is still Nov 30 in New York
      exit_time: '2026-12-01T02:30:00.000Z',
      trade_date: '2026-12-01',
      source_version: 'v1'
    }, { timezone: 'America/New_York' });

    expect(result).toMatchObject({
      tradeId: 'abc',
      date: '2026-11-30',
      side: 'short',
      quantity: 5,
      entryPrice: 400.5,
      pnl: 52.5,
      rMultiple: null,
      tags: ['x', 'y'],
      link: 'https://app.example.com/trades/abc',
      sourceVersion: 'v1'
    });
    expect(result.notes.length).toBeLessThanOrEqual(500);
    expect(result.notes.endsWith('…')).toBe(true);
  });
});

describe('export currency (astra #1)', () => {
  const base = { id: 't', exit_price: '1', pnl: '100' };

  test('each record names the currency its amounts are stored in', () => {
    expect(mapTradeToRecord({ ...base, original_currency: 'EUR' }).currency).toBe('EUR');
    expect(mapTradeToRecord({ ...base }).currency).toBe('USD');
    // Converted to USD at import: the original_* columns hold the native values.
    expect(mapTradeToRecord({ ...base, original_currency: 'EUR', original_pnl_currency: 'EUR' }).currency).toBe('USD');
  });

  test('the sheet has a Currency column and the row fills it', () => {
    const row = sheetsSync.recordToRow({ ...record(), currency: 'EUR' });
    expect(row[sheetsSync.COLUMNS.indexOf('Currency')]).toBe('EUR');
    expect(row[sheetsSync.COLUMNS.indexOf('P&L')]).toBe(98.5);
  });
});

describe('Google Sheets row mapping', () => {
  test('stable column order with date serial and trade id in the Trade ID column', () => {
    const row = sheetsSync.recordToRow(record());
    expect(row).toHaveLength(sheetsSync.COLUMNS.length);
    expect(row[0]).toBe(sheetsSync.toSheetsDateSerial('2026-11-30'));
    expect(sheetsSync.toSheetsDateSerial('1899-12-31')).toBe(1);
    expect(row[sheetsSync.COLUMNS.indexOf('Trade ID')]).toBe('trade-1');
    expect(row[sheetsSync.COLUMNS.indexOf('Tags')]).toBe('breakout, a+');
    expect(sheetsSync.ID_COLUMN).toBe('N');
    expect(sheetsSync.recordToRow(record({ rMultiple: null }))[9]).toBe('');
  });
});

describe('Google OAuth', () => {
  test('authorization URL uses drive.file, offline access and the state', () => {
    const url = new URL(client.getAuthorizationUrl('state-123'));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/drive.file');
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('state')).toBe('state-123');
  });

  test('exchangeCode rejects a grant without drive.file', async () => {
    axios.post.mockResolvedValueOnce({ data: { access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: 'openid' } });
    await expect(client.exchangeCode('code')).rejects.toMatchObject({ code: 'scope_denied' });
  });

  test('exchangeCode rejects a grant without a refresh token', async () => {
    axios.post.mockResolvedValueOnce({ data: { access_token: 'a', expires_in: 3600, scope: client.SCOPE } });
    await expect(client.exchangeCode('code')).rejects.toMatchObject({ code: 'invalid_response' });
  });

  test('refresh keeps the existing refresh token when Google omits it', async () => {
    axios.post.mockResolvedValueOnce({ data: { access_token: 'new-access', expires_in: 3599, scope: client.SCOPE } });
    const tokens = await client.refreshAccessToken('old-refresh');
    expect(tokens.accessToken).toBe('new-access');
    expect(tokens.refreshToken).toBe('old-refresh');
    const body = new URLSearchParams(axios.post.mock.calls[0][1]);
    expect(body.get('grant_type')).toBe('refresh_token');
    expect(body.get('refresh_token')).toBe('old-refresh');
  });

  test('invalid_grant on refresh means reconnect', async () => {
    axios.post.mockRejectedValueOnce(httpError(400, { error: 'invalid_grant' }));
    await expect(client.refreshAccessToken('dead')).rejects.toMatchObject({ code: 'reauth_required' });
  });

  test('revoke posts the token to the revoke endpoint', async () => {
    axios.post.mockResolvedValueOnce({ status: 200 });
    await client.revokeToken('refresh-token');
    expect(axios.post).toHaveBeenCalledWith(
      'https://oauth2.googleapis.com/revoke',
      'token=refresh-token',
      expect.objectContaining({ headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })
    );
  });
});

describe('Google Sheets syncBatch', () => {
  const connection = { targetId: 'sheet-1', targetSubId: '0' };
  const call = fn => fn('access-token');
  // The header row read (A1:<last>1) vs the Trade ID column read (N1:N).
  const isHeaderRead = request => decodeURIComponent(request.url).endsWith(`!A1:${sheetsSync.columnLetter(sheetsSync.COLUMNS.length - 1)}1`);
  const headerRow = { data: { values: [[...sheetsSync.COLUMNS]] } };

  function mockSheet({ ids, title = 'Trades', trashed = false }) {
    axios.mockImplementation(async request => {
      if (request.method === 'get' && request.url.includes('drive/v3/files')) {
        return { data: { id: 'sheet-1', trashed } };
      }
      if (request.method === 'get' && request.url.endsWith('/sheet-1')) {
        return { data: { spreadsheetUrl: 'https://docs.google.com/x', sheets: [{ properties: { sheetId: 0, title } }] } };
      }
      if (request.method === 'get' && isHeaderRead(request)) return headerRow;
      if (request.method === 'get' && request.url.includes('/values/')) {
        return { data: { values: [['Trade ID'], ...ids.map(id => [id])] } };
      }
      return { data: {} };
    });
  }

  function writes(kind) {
    return axios.mock.calls.map(([request]) => request).filter(request => request.method === 'post' && request.url.includes(kind));
  }

  test('updates existing rows in place, appends new trades, deletes removed rows bottom-up', async () => {
    mockSheet({ ids: ['t-a', 't-gone-1', 't-b', 't-gone-2'] });
    await sheetsSync.syncBatch({
      call,
      connection,
      records: [record({ tradeId: 't-b' }), record({ tradeId: 't-new', date: '2026-01-02' })],
      removedTradeIds: ['t-gone-1', 't-gone-2', 't-not-in-sheet']
    });

    const [update] = writes('values:batchUpdate');
    expect(update.data.valueInputOption).toBe('RAW');
    expect(update.data.data).toEqual([expect.objectContaining({ range: "'Trades'!A4:P4" })]);

    const [append] = writes(':append');
    expect(append.params).toEqual({ valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS' });
    expect(append.data.values[0][13]).toBe('t-new');

    const [deleteCall, formatCall] = writes('sheet-1:batchUpdate');
    const deletes = deleteCall.data.requests.map(r => r.deleteDimension.range.startIndex);
    // rows 5 and 3 (1-based) -> indices 4 then 2, highest first
    expect(deletes).toEqual([4, 2]);
    expect(formatCall.data.requests[0].repeatCell).toBeDefined();

    // Updates and deletes use the row numbers read up front, so both must run
    // before the append (INSERT_ROWS can shift rows when the sheet has gaps).
    const order = axios.mock.calls.map(([r]) => r).filter(r => r.method === 'post').map(r => (
      r.url.includes('values:batchUpdate') ? 'update' : r.url.includes(':append') ? 'append' : r.data.requests[0].deleteDimension ? 'delete' : 'format'
    ));
    expect(order).toEqual(['update', 'delete', 'append', 'format']);
  });

  test('a blank row in the sheet does not break row mapping', async () => {
    axios.mockImplementation(async request => {
      if (request.url.includes('drive/v3/files')) return { data: { trashed: false } };
      if (isHeaderRead(request)) return headerRow;
      if (request.url.includes('/values/')) return { data: { values: [['Trade ID'], ['t-a'], [], ['t-b']] } };
      if (request.method === 'get') return { data: { sheets: [{ properties: { sheetId: 0, title: 'Trades' } }] } };
      return { data: {} };
    });
    await sheetsSync.syncBatch({ call, connection, records: [record({ tradeId: 't-b' })], removedTradeIds: ['t-a'] });
    expect(writes('values:batchUpdate')[0].data.data[0].range).toBe("'Trades'!A4:P4");
    expect(writes('sheet-1:batchUpdate')[0].data.requests[0].deleteDimension.range.startIndex).toBe(1);
  });

  test('a rate-limit or disabled-API 403 is not treated as a deleted sheet', async () => {
    axios.mockRejectedValueOnce(httpError(403, { error: { status: 'PERMISSION_DENIED', message: 'Google Sheets API has not been used in project 1 before or it is disabled.', details: [{ reason: 'SERVICE_DISABLED' }] } }));
    await expect(sheetsSync.syncBatch({ call, connection, records: [record()], removedTradeIds: [] }))
      .rejects.not.toMatchObject({ code: 'target_missing' });
  });

  test('a permission 403 means the file is no longer accessible', async () => {
    axios.mockRejectedValueOnce(httpError(403, { error: { status: 'PERMISSION_DENIED', message: 'The caller does not have permission' } }));
    await expect(sheetsSync.syncBatch({ call, connection, records: [record()], removedTradeIds: [] }))
      .rejects.toMatchObject({ code: 'target_missing' });
  });

  test('Drive being unavailable does not block the sync', async () => {
    axios.mockImplementation(async request => {
      if (request.url.includes('drive/v3/files')) throw httpError(403, { error: { message: 'Drive API has not been used in project 1 before or it is disabled.' } });
      if (isHeaderRead(request)) return headerRow;
      if (request.url.includes('/values/')) return { data: { values: [['Trade ID'], ['t-1']] } };
      if (request.method === 'get') return { data: { sheets: [{ properties: { sheetId: 0, title: 'Trades' } }] } };
      return { data: {} };
    });
    await expect(sheetsSync.syncBatch({ call, connection, records: [record({ tradeId: 't-1' })], removedTradeIds: [] }))
      .resolves.toEqual({ written: 1, removed: 0 });
  });

  test('batches row updates 500 per request', async () => {
    const ids = Array.from({ length: 1200 }, (_, i) => `t-${i}`);
    mockSheet({ ids });
    await sheetsSync.syncBatch({ call, connection, records: ids.map(tradeId => record({ tradeId })), removedTradeIds: [] });
    const updates = writes('values:batchUpdate');
    expect(updates.map(request => request.data.data.length)).toEqual([500, 500, 200]);
    expect(writes(':append')).toHaveLength(0);
  });

  test('quotes renamed tab titles in ranges', async () => {
    mockSheet({ ids: ['t-1'], title: "Bob's trades" });
    await sheetsSync.syncBatch({ call, connection, records: [record({ tradeId: 't-1' })], removedTradeIds: [] });
    expect(writes('values:batchUpdate')[0].data.data[0].range).toBe("'Bob''s trades'!A2:P2");
  });

  test('a deleted spreadsheet (404) is reported as target_missing', async () => {
    axios.mockRejectedValueOnce(httpError(404, { error: { message: 'Requested entity was not found.' } }));
    await expect(sheetsSync.syncBatch({ call, connection, records: [record()], removedTradeIds: [] }))
      .rejects.toMatchObject({ code: 'target_missing' });
  });

  test('a trashed spreadsheet is reported as target_missing', async () => {
    mockSheet({ ids: [], trashed: true });
    await expect(sheetsSync.syncBatch({ call, connection, records: [record()], removedTradeIds: [] }))
      .rejects.toMatchObject({ code: 'target_missing' });
  });

  test('a moved Trade ID column stops the sync instead of appending duplicates', async () => {
    axios.mockImplementation(async request => {
      if (request.url.includes('drive/v3/files')) return { data: { trashed: false } };
      if (isHeaderRead(request)) {
        const headers = [...sheetsSync.COLUMNS];
        headers[13] = 'Notes';
        return { data: { values: [headers] } };
      }
      if (request.url.includes('/values/')) return { data: { values: [['Notes']] } };
      return { data: { sheets: [{ properties: { sheetId: 0, title: 'Trades' } }] } };
    });
    await expect(sheetsSync.syncBatch({ call, connection, records: [record()], removedTradeIds: [] }))
      .rejects.toMatchObject({ code: 'layout_changed' });
    expect(writes(':append')).toHaveLength(0);
  });

  test('swapped managed columns stop the sync before anything is written (astra #5)', async () => {
    mockSheet({ ids: ['t-1'] });
    const swapped = [...sheetsSync.COLUMNS];
    [swapped[1], swapped[6]] = [swapped[6], swapped[1]]; // Symbol <-> P&L, Trade ID untouched
    const base = axios.getMockImplementation();
    axios.mockImplementation(async request => (isHeaderRead(request) ? { data: { values: [swapped] } } : base(request)));

    await expect(sheetsSync.syncBatch({ call, connection, records: [record({ tradeId: 't-1' })], removedTradeIds: [] }))
      .rejects.toMatchObject({ code: 'layout_changed', message: expect.stringContaining('"Symbol" column (B)') });
    expect(axios.mock.calls.some(([r]) => r.method === 'post')).toBe(false);
  });

  test('extra user columns after the managed ones are allowed', async () => {
    mockSheet({ ids: ['t-1'] });
    const base = axios.getMockImplementation();
    axios.mockImplementation(async request => (isHeaderRead(request) ? { data: { values: [[...sheetsSync.COLUMNS, 'My notes']] } } : base(request)));
    await expect(sheetsSync.syncBatch({ call, connection, records: [record({ tradeId: 't-1' })], removedTradeIds: [] }))
      .resolves.toEqual({ written: 1, removed: 0 });
  });

  test('provision creates the spreadsheet with a header row and date format', async () => {
    axios.mockImplementation(async request => {
      if (request.url === 'https://sheets.googleapis.com/v4/spreadsheets') {
        return { data: { spreadsheetId: 'new-id', spreadsheetUrl: 'https://docs.google.com/new', sheets: [{ properties: { sheetId: 7, title: 'Trades' } }] } };
      }
      return { data: {} };
    });
    const target = await sheetsSync.provision(call);
    expect(target).toEqual({ targetId: 'new-id', targetSubId: '7', targetUrl: 'https://docs.google.com/new' });
    const createBody = axios.mock.calls[0][0].data;
    expect(createBody.properties.title).toBe('TradeTally trades');
    expect(createBody.sheets[0].data[0].rowData[0].values.map(v => v.userEnteredValue.stringValue)).toEqual(sheetsSync.COLUMNS);
    expect(axios.mock.calls[1][0].data.requests[0].repeatCell.range.sheetId).toBe(7);
  });
});

describe('retry policy', () => {
  test('429 backs off and retries, then succeeds', async () => {
    const sleep = jest.fn().mockResolvedValue();
    const fn = jest.fn()
      .mockRejectedValueOnce(httpError(429))
      .mockResolvedValueOnce('ok');
    await expect(requestWithRetry(fn, { sleep, random: () => 0 })).resolves.toBe('ok');
    expect(sleep).toHaveBeenCalledWith(1000);
  });

  test('5xx is not retried for non-idempotent writes (append)', async () => {
    const sleep = jest.fn().mockResolvedValue();
    const fn = jest.fn().mockRejectedValue(httpError(503));
    await expect(requestWithRetry(fn, { sleep, idempotent: false })).rejects.toThrow('503');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  test('gives up after maxRetries', async () => {
    const sleep = jest.fn().mockResolvedValue();
    const fn = jest.fn().mockRejectedValue(httpError(429));
    await expect(requestWithRetry(fn, { sleep, maxRetries: 2 })).rejects.toThrow('429');
    expect(fn).toHaveBeenCalledTimes(3);
  });
});
