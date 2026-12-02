/**
 * Google Sheets export: one "Trades" tab with a stable column set.
 *
 * Upsert strategy (why not a stored trade -> row map, and why not a full
 * rewrite): users sort, filter and insert rows in their own sheet, so stored
 * row numbers go stale, and a full rewrite would misalign any notes they keep
 * in extra columns. Each run instead reads the Trade ID column once (one
 * request), builds trade id -> row from the sheet as it is now, then:
 *   1. updates rows of changed trades in place (values.batchUpdate, 500 rows
 *      per request),
 *   2. deletes rows of deleted/reopened trades bottom-up in one atomic
 *      spreadsheets.batchUpdate (deleteDimension),
 *   3. appends new trades last (values.append, INSERT_ROWS, 500 rows per
 *      request), so the row numbers read at the start stay valid for 1-2.
 * A run of 2000 trades is ~11 requests, well inside 60 writes/min/user.
 * The tab is resolved by its stored sheetId, so renaming it is fine.
 */

const client = require('./googleSheetsClient');
const { ExportSyncError, httpStatus } = require('./http');

const SPREADSHEET_TITLE = 'TradeTally trades';
const SHEET_TITLE = 'Trades';
// Currency is last so existing column positions (Trade ID in N) stay put.
const COLUMNS = Object.freeze([
  'Date', 'Symbol', 'Side', 'Quantity', 'Entry price', 'Exit price', 'P&L',
  'Commission', 'Fees', 'R-multiple', 'Tags', 'Strategy', 'Notes', 'Trade ID', 'Link',
  'Currency'
]);
const ID_COLUMN_INDEX = COLUMNS.indexOf('Trade ID');
const ROWS_PER_REQUEST = 500;
const MAX_RECORDS_PER_BATCH = 2000;
const MAX_REMOVALS_PER_BATCH = 500;

function columnLetter(index) {
  let letter = '';
  let n = index + 1;
  while (n > 0) {
    const remainder = (n - 1) % 26;
    letter = String.fromCharCode(65 + remainder) + letter;
    n = Math.floor((n - 1) / 26);
  }
  return letter;
}

const ID_COLUMN = columnLetter(ID_COLUMN_INDEX);
const LAST_COLUMN = columnLetter(COLUMNS.length - 1);

/** Sheets date serial (days since 1899-12-30), so the Date column sorts and filters as dates. */
function toSheetsDateSerial(isoDate) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return '';
  const [year, month, day] = isoDate.split('-').map(Number);
  return (Date.UTC(year, month - 1, day) - Date.UTC(1899, 11, 30)) / 86400000;
}

function cell(value) {
  return value === null || value === undefined ? '' : value;
}

function recordToRow(record) {
  return [
    toSheetsDateSerial(record.date),
    cell(record.symbol),
    cell(record.side),
    cell(record.quantity),
    cell(record.entryPrice),
    cell(record.exitPrice),
    cell(record.pnl),
    cell(record.commission),
    cell(record.fees),
    cell(record.rMultiple),
    record.tags.join(', '),
    cell(record.strategy),
    cell(record.notes),
    record.tradeId,
    cell(record.link),
    cell(record.currency)
  ];
}

function chunk(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

// Only errors that really mean "this file is gone or no longer ours" mark the
// connection broken. A 403 can also be a rate limit or a disabled API in the
// Google Cloud project; those stay ordinary (retried next run) errors.
const PERMISSION_REASONS = new Set(['forbidden', 'insufficientFilePermissions', 'appNotAuthorizedToFile', 'notFound']);

function isPermissionLoss(error) {
  if (httpStatus(error) !== 403) return false;
  const body = error?.response?.data?.error || {};
  const reasons = [
    ...(body.errors || []).map(entry => entry?.reason),
    ...(body.details || []).map(entry => entry?.reason)
  ].filter(Boolean);
  if (reasons.some(reason => /rate|quota|SERVICE_DISABLED|accessNotConfigured/i.test(reason))) return false;
  if (/has not been used|is disabled|rate limit|quota/i.test(String(body.message || ''))) return false;
  return reasons.some(reason => PERMISSION_REASONS.has(reason)) ||
    (body.status === 'PERMISSION_DENIED' && /permission/i.test(String(body.message || '')));
}

function mapTargetErrors(error) {
  const status = httpStatus(error);
  if (status === 404 || isPermissionLoss(error)) {
    return new ExportSyncError('target_missing', 'The TradeTally spreadsheet was deleted or is no longer accessible. Reconnect Google Sheets to create a new one.', { status });
  }
  return error;
}

// Date column: render the serial numbers as dates (header row excluded).
function dateFormatRequest(sheetId) {
  return {
    repeatCell: {
      range: { sheetId: Number(sheetId), startRowIndex: 1, startColumnIndex: 0, endColumnIndex: 1 },
      cell: { userEnteredFormat: { numberFormat: { type: 'DATE', pattern: 'yyyy-mm-dd' } } },
      fields: 'userEnteredFormat.numberFormat'
    }
  };
}

/**
 * Create the spreadsheet on connect.
 * @param {(fn: (token: string) => Promise<any>) => Promise<any>} call
 */
async function provision(call) {
  const created = await call(token => client.createSpreadsheet(token, {
    title: SPREADSHEET_TITLE,
    sheetTitle: SHEET_TITLE,
    headers: COLUMNS
  }));
  await call(token => client.batchUpdate(token, created.spreadsheetId, [dateFormatRequest(created.sheetId)]));
  return { targetId: created.spreadsheetId, targetSubId: String(created.sheetId), targetUrl: created.url };
}

async function resolveSheet(call, connection) {
  let meta;
  try {
    meta = await call(token => client.getSheets(token, connection.targetId));
  } catch (error) {
    throw mapTargetErrors(error);
  }

  // Sheets keeps serving a trashed file, so ask Drive. This needs the Drive
  // API enabled in the Google project; if Drive is unavailable for any other
  // reason than "not found", carry on rather than blocking the sync.
  let trashed = false;
  try {
    trashed = await call(token => client.getDriveFileTrashed(token, connection.targetId));
  } catch (error) {
    if (httpStatus(error) === 404) throw mapTargetErrors(error);
    if (error instanceof ExportSyncError) throw error;
  }
  if (trashed) {
    throw new ExportSyncError('target_missing', 'The TradeTally spreadsheet is in your Google Drive trash. Restore it, or reconnect Google Sheets to create a new one.');
  }
  const sheet = meta.sheets.find(entry => String(entry.sheetId) === String(connection.targetSubId));
  if (!sheet) {
    throw new ExportSyncError('layout_changed', 'The Trades tab was deleted from the TradeTally spreadsheet. Reconnect Google Sheets to create a new one.');
  }
  return { sheet, url: meta.url };
}

/**
 * Apply one batch of changes to the sheet.
 * @param {object} params
 * @param {Function} params.call token-injecting wrapper (handles refresh)
 * @param {object} params.connection
 * @param {object[]} params.records changed closed trades (tradeRecords)
 * @param {string[]} params.removedTradeIds trades to remove from the sheet
 * @returns {{ written: number, removed: number }}
 */
async function syncBatch({ call, connection, records, removedTradeIds }) {
  if (!records.length && !removedTradeIds.length) return { written: 0, removed: 0 };

  const { sheet } = await resolveSheet(call, connection);
  const title = client.quoteSheetTitle(sheet.title);
  const spreadsheetId = connection.targetId;

  // Rows are written by position (A..last column), so every managed header
  // must still be where we put it; otherwise a swapped column would get
  // another field's values. Extra columns after the last one are fine.
  const headerValues = await call(token => client.getValues(token, spreadsheetId, `${title}!A1:${LAST_COLUMN}1`)).catch(error => {
    throw mapTargetErrors(error);
  });
  const headers = headerValues[0] || [];
  const moved = COLUMNS.findIndex((name, index) => String(headers[index] ?? '').trim() !== name);
  if (moved !== -1) {
    throw new ExportSyncError('layout_changed', `The "${COLUMNS[moved]}" column (${columnLetter(moved)}) was moved or renamed. Restore it or reconnect Google Sheets.`);
  }

  const idValues = await call(token => client.getValues(token, spreadsheetId, `${title}!${ID_COLUMN}1:${ID_COLUMN}`)).catch(error => {
    throw mapTargetErrors(error);
  });

  const rowsById = new Map();
  idValues.forEach((row, index) => {
    if (index === 0) return;
    const id = String(row?.[0] ?? '').trim();
    if (!id) return;
    if (!rowsById.has(id)) rowsById.set(id, []);
    rowsById.get(id).push(index + 1); // 1-based sheet row
  });

  const updates = [];
  const appends = [];
  for (const record of records) {
    const rows = rowsById.get(record.tradeId);
    const values = recordToRow(record);
    if (rows) {
      for (const row of rows) {
        updates.push({ range: `${title}!A${row}:${LAST_COLUMN}${row}`, majorDimension: 'ROWS', values: [values] });
      }
    } else {
      appends.push({ date: record.date || '', values });
    }
  }

  // Order matters: row numbers come from the read above. Updates do not move
  // rows; deletes run bottom-up so each index is still valid; appends go
  // last because INSERT_ROWS can insert in the middle of the sheet when the
  // user left a blank row, which would shift rows below it.
  for (const part of chunk(updates, ROWS_PER_REQUEST)) {
    await call(token => client.batchUpdateValues(token, spreadsheetId, part));
  }

  const sheetId = Number(sheet.sheetId);
  const rowsToDelete = [...new Set(removedTradeIds.flatMap(id => rowsById.get(String(id)) || []))]
    .filter(row => row > 1)
    .sort((a, b) => b - a);
  if (rowsToDelete.length) {
    await call(token => client.batchUpdate(token, spreadsheetId, rowsToDelete.map(row => ({
      deleteDimension: {
        range: { sheetId, dimension: 'ROWS', startIndex: row - 1, endIndex: row }
      }
    }))));
  }

  appends.sort((a, b) => a.date.localeCompare(b.date));
  for (const part of chunk(appends, ROWS_PER_REQUEST)) {
    await call(token => client.appendValues(token, spreadsheetId, `${title}!A1:${LAST_COLUMN}1`, part.map(entry => entry.values)));
  }
  // Rows inserted by append may sit past the originally formatted grid.
  if (appends.length) {
    await call(token => client.batchUpdate(token, spreadsheetId, [dateFormatRequest(sheetId)]));
  }

  return { written: records.length, removed: removedTradeIds.length };
}

module.exports = {
  SPREADSHEET_TITLE,
  SHEET_TITLE,
  COLUMNS,
  ID_COLUMN,
  ROWS_PER_REQUEST,
  MAX_RECORDS_PER_BATCH,
  MAX_REMOVALS_PER_BATCH,
  columnLetter,
  toSheetsDateSerial,
  recordToRow,
  provision,
  syncBatch
};
