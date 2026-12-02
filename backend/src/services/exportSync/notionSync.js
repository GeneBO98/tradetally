/**
 * Notion export: a "TradeTally trades" database under a page the user shared
 * during authorization, one page per closed trade, upserted by "Trade ID".
 *
 * Upsert: the page id is remembered in export_sync_items. Trades without a
 * remembered page (first sync, or a crash between create and bookkeeping)
 * are looked up by Trade ID with one data source query per 100 trades
 * (compound `or` filter), so a retry never duplicates pages.
 * Deleted or reopened trades are moved to the Notion trash (in_trash).
 */

const { ExportSyncError, httpStatus } = require('./http');

const DATABASE_TITLE = 'TradeTally trades';
const MAX_RECORDS_PER_BATCH = 100;
const MAX_REMOVALS_PER_BATCH = 100;
const LOOKUP_CHUNK = 100;
const RICH_TEXT_LIMIT = 2000;
const OPTION_NAME_LIMIT = 100;
const SEARCH_MIN_PAGES = 3;
const SEARCH_MAX_PAGES = 20;

const P = Object.freeze({
  symbol: 'Symbol',
  date: 'Date',
  side: 'Side',
  quantity: 'Quantity',
  entryPrice: 'Entry price',
  exitPrice: 'Exit price',
  pnl: 'P&L',
  commission: 'Commission',
  fees: 'Fees',
  rMultiple: 'R-multiple',
  tags: 'Tags',
  strategy: 'Strategy',
  notes: 'Notes',
  tradeId: 'Trade ID',
  link: 'Link',
  currency: 'Currency'
});

function numberProperty() {
  return { type: 'number', number: { format: 'number' } };
}

function databaseSchema() {
  return {
    [P.symbol]: { type: 'title', title: {} },
    [P.date]: { type: 'date', date: {} },
    [P.side]: {
      type: 'select',
      select: { options: [{ name: 'long', color: 'green' }, { name: 'short', color: 'red' }] }
    },
    [P.quantity]: numberProperty(),
    [P.entryPrice]: numberProperty(),
    [P.exitPrice]: numberProperty(),
    [P.pnl]: numberProperty(),
    [P.commission]: numberProperty(),
    [P.fees]: numberProperty(),
    [P.rMultiple]: numberProperty(),
    [P.tags]: { type: 'multi_select', multi_select: { options: [] } },
    [P.strategy]: { type: 'select', select: { options: [] } },
    [P.notes]: { type: 'rich_text', rich_text: {} },
    [P.tradeId]: { type: 'rich_text', rich_text: {} },
    [P.link]: { type: 'url', url: {} },
    [P.currency]: { type: 'select', select: { options: [] } }
  };
}

// Select / multi-select option names may not contain commas.
function optionName(value) {
  const name = String(value || '').replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
  return name.slice(0, OPTION_NAME_LIMIT);
}

function richText(value) {
  const content = String(value || '').slice(0, RICH_TEXT_LIMIT);
  return content ? [{ type: 'text', text: { content } }] : [];
}

function recordToProperties(record) {
  const strategy = optionName(record.strategy);
  const side = optionName(record.side);
  const currency = optionName(record.currency);
  const tags = [...new Set(record.tags.map(optionName).filter(Boolean))].slice(0, 100);
  return {
    [P.symbol]: { title: richText(record.symbol || '—') },
    [P.date]: { date: record.date ? { start: record.date } : null },
    [P.side]: { select: side ? { name: side } : null },
    [P.quantity]: { number: record.quantity },
    [P.entryPrice]: { number: record.entryPrice },
    [P.exitPrice]: { number: record.exitPrice },
    [P.pnl]: { number: record.pnl },
    [P.commission]: { number: record.commission },
    [P.fees]: { number: record.fees },
    [P.rMultiple]: { number: record.rMultiple },
    [P.tags]: { multi_select: tags.map(name => ({ name })) },
    [P.strategy]: { select: strategy ? { name: strategy } : null },
    [P.notes]: { rich_text: richText(record.notes) },
    [P.tradeId]: { rich_text: richText(record.tradeId) },
    [P.link]: { url: record.link || null },
    [P.currency]: { select: currency ? { name: currency } : null }
  };
}

function plainText(richTextArray) {
  return (richTextArray || []).map(part => part?.plain_text ?? part?.text?.content ?? '').join('');
}

function pageTitle(page) {
  const titleProperty = Object.values(page?.properties || {}).find(prop => prop?.type === 'title');
  return plainText(titleProperty?.title).trim() || 'Untitled';
}

function notionUrl(id) {
  return `https://www.notion.so/${String(id).replace(/-/g, '')}`;
}

function isTrashedOrMissing(error) {
  const status = httpStatus(error);
  if (status === 404) return true;
  const message = String(error?.response?.data?.message || '');
  return status === 400 && /archiv|trash/i.test(message);
}

const MISSING_PROPERTY = /is not a property that exists|property .*(does not exist|not found)|could not find property/i;

function isValidationError(error) {
  return httpStatus(error) === 400 && error?.response?.data?.code === 'validation_error';
}

// Only a missing/renamed property breaks the whole database; other
// validation errors are about one trade's values.
function schemaError(error) {
  if (isValidationError(error) && MISSING_PROPERTY.test(String(error.response.data.message || ''))) {
    return new ExportSyncError('layout_changed', 'The TradeTally database in Notion no longer has the expected properties. Restore them or reconnect Notion.', { status: 400 });
  }
  return error;
}

/**
 * Pages the user shared during authorization that can hold the database.
 * Sharing a parent page shares its children too, so only the top of each
 * shared tree is offered.
 */
function topCandidates(pages) {
  const ids = new Set(pages.map(page => page.id));
  // Database rows (parent data_source_id/database_id) are never offered.
  return pages.filter(page => page.parent?.type === 'workspace' ||
    (page.parent?.type === 'page_id' && !ids.has(page.parent.page_id)));
}

async function listCandidatePages(call, api) {
  const pages = [];
  let cursor;
  // Search also returns every database row, newest edits first, so a shared
  // page holding a busy database can sit behind hundreds of rows. Read
  // SEARCH_MIN_PAGES pages, then keep going (up to SEARCH_MAX_PAGES) only
  // while no candidate has turned up.
  for (let i = 0; i < SEARCH_MAX_PAGES; i++) {
    const result = await call(token => api.searchPages(token, { startCursor: cursor }));
    pages.push(...(result?.results || []).filter(page => page?.object === 'page' && !page.in_trash && !page.archived));
    if (!result?.has_more || !result.next_cursor) break;
    if (i + 1 >= SEARCH_MIN_PAGES && topCandidates(pages).length) break;
    cursor = result.next_cursor;
  }
  const tops = topCandidates(pages);
  // Pages nested in blocks (columns, toggles) are offered only when nothing
  // better exists, since sharing a page also shares those.
  const candidates = tops.length ? tops : pages.filter(page => page.parent?.type === 'block_id');
  return candidates.map(page => ({ id: page.id, title: pageTitle(page), url: page.url || notionUrl(page.id) }));
}

async function provision(call, api, parentPageId) {
  let database;
  try {
    database = await call(token => api.createDatabase(token, {
      parent: { type: 'page_id', page_id: parentPageId },
      title: [{ type: 'text', text: { content: DATABASE_TITLE } }],
      is_inline: false,
      initial_data_source: { properties: databaseSchema() }
    }));
  } catch (error) {
    if (httpStatus(error) === 404) {
      throw new ExportSyncError('needs_setup', 'TradeTally cannot access that Notion page. Share a page with TradeTally and try again.');
    }
    throw error;
  }
  let dataSourceId = database?.data_sources?.[0]?.id;
  // The create response may be the partial shape ({ object, id }).
  if (!dataSourceId && database?.id) {
    const full = await call(token => api.getDatabase(token, database.id));
    dataSourceId = full?.data_sources?.[0]?.id;
    database = { ...full, ...database, url: database.url || full?.url };
  }
  if (!database?.id || !dataSourceId) {
    throw new ExportSyncError('invalid_response', 'Notion did not return the new database');
  }
  return { targetId: database.id, targetSubId: dataSourceId, targetUrl: database.url || notionUrl(database.id) };
}

async function assertDatabaseAvailable(call, api, connection) {
  let database;
  try {
    database = await call(token => api.getDatabase(token, connection.targetId));
  } catch (error) {
    if (httpStatus(error) === 404) {
      throw new ExportSyncError('target_missing', 'The TradeTally database was deleted from Notion or is no longer shared. Reconnect Notion to create a new one.', { status: 404 });
    }
    throw error;
  }
  if (database?.in_trash || database?.archived) {
    throw new ExportSyncError('target_missing', 'The TradeTally database is in the Notion trash. Restore it, or reconnect Notion to create a new one.');
  }
  const sources = database?.data_sources || [];
  if (sources.length && !sources.some(source => source.id === connection.targetSubId)) {
    throw new ExportSyncError('layout_changed', 'The TradeTally database in Notion was restructured. Reconnect Notion to create a new one.');
  }
}

/** trade id -> page id for trades already in the database. */
async function lookupPagesByTradeId(call, api, dataSourceId, tradeIds) {
  const found = new Map();
  for (let i = 0; i < tradeIds.length; i += LOOKUP_CHUNK) {
    const ids = tradeIds.slice(i, i + LOOKUP_CHUNK);
    const filter = ids.length === 1
      ? { property: P.tradeId, rich_text: { equals: ids[0] } }
      : { or: ids.map(id => ({ property: P.tradeId, rich_text: { equals: id } })) };
    let cursor;
    do {
      const result = await call(token => api.queryDataSource(token, dataSourceId, {
        filter,
        page_size: 100,
        ...(cursor ? { start_cursor: cursor } : {})
      }, [P.tradeId])).catch(error => { throw schemaError(error); });
      for (const page of result?.results || []) {
        const tradeId = plainText(page?.properties?.[P.tradeId]?.rich_text).trim();
        if (tradeId && !found.has(tradeId)) found.set(tradeId, page.id);
      }
      cursor = result?.has_more ? result.next_cursor : null;
    } while (cursor);
  }
  return found;
}

/**
 * @param {object} params
 * @param {Function} params.call token-injecting wrapper (handles refresh on 401)
 * @param {object} params.api createApi() instance (rate-limited queue)
 * @param {object} params.connection
 * @param {object[]} params.records changed trades, each with optional externalId
 * @param {{ tradeId: string, externalId: string|null }[]} params.removed
 * @returns {{ items: object[], removedTradeIds: string[], rejected: object[] }}
 *   On failure the thrown error carries the same shape as `error.partial`.
 */
async function syncBatch({ call, api, connection, records, removed }) {
  if (!records.length && !removed.length) return { items: [], removedTradeIds: [], rejected: [] };
  await assertDatabaseAvailable(call, api, connection);
  const dataSourceId = connection.targetSubId;

  const removedTradeIds = [];
  const items = [];
  const rejected = [];
  // Anything already written is handed back with the error, so the caller can
  // record it and the next run continues after it instead of redoing it.
  const fail = error => {
    const wrapped = schemaError(error);
    wrapped.partial = { items, removedTradeIds, rejected };
    return wrapped;
  };

  try {
    for (const entry of removed) {
      if (entry.externalId) {
        try {
          await call(token => api.updatePage(token, entry.externalId, { in_trash: true }));
        } catch (error) {
          if (!isTrashedOrMissing(error)) throw error;
        }
      }
      removedTradeIds.push(entry.tradeId);
    }

    const unmapped = records.filter(record => !record.externalId).map(record => record.tradeId);
    const existing = unmapped.length ? await lookupPagesByTradeId(call, api, dataSourceId, unmapped) : new Map();

    for (const record of records) {
      const properties = recordToProperties(record);
      let pageId = record.externalId || existing.get(record.tradeId) || null;
      try {
        if (pageId) {
          try {
            await call(token => api.updatePage(token, pageId, { properties }));
          } catch (error) {
            if (!isTrashedOrMissing(error)) throw error;
            // The remembered page was deleted. A previous run may already
            // have created its replacement and failed before recording it,
            // so look the trade up again before creating another page.
            pageId = (await lookupPagesByTradeId(call, api, dataSourceId, [record.tradeId])).get(record.tradeId) || null;
            if (pageId) await call(token => api.updatePage(token, pageId, { properties }));
          }
        }
        if (!pageId) {
          const page = await call(token => api.createPage(token, {
            parent: { type: 'data_source_id', data_source_id: dataSourceId },
            properties
          }));
          pageId = page?.id;
          if (!pageId) throw new ExportSyncError('invalid_response', 'Notion did not return the new page');
        }
      } catch (error) {
        if (!isValidationError(error) || MISSING_PROPERTY.test(String(error.response.data.message || ''))) throw error;
        // Notion rejected this trade's values. Remember the version so it is
        // retried only after the trade changes, and report it.
        rejected.push({ tradeId: record.tradeId, message: String(error.response.data.message || '').slice(0, 200) });
        items.push({ tradeId: record.tradeId, externalId: pageId, sourceVersion: record.sourceVersion });
        continue;
      }
      items.push({ tradeId: record.tradeId, externalId: pageId, sourceVersion: record.sourceVersion });
    }
  } catch (error) {
    throw fail(error);
  }

  return { items, removedTradeIds, rejected };
}

module.exports = {
  DATABASE_TITLE,
  PROPERTIES: P,
  MAX_RECORDS_PER_BATCH,
  MAX_REMOVALS_PER_BATCH,
  databaseSchema,
  recordToProperties,
  optionName,
  listCandidatePages,
  provision,
  lookupPagesByTradeId,
  syncBatch
};
