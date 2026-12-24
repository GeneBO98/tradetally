/**
 * TradeTally's downloadable Excel journal
 * (/blog/excel-trading-journal/) names its columns for people
 * filling it in by hand: "Date In", "Entry", "Initial Stop". Give those rows
 * the names the generic parser already reads. The whole signature has to
 * match, so no other spreadsheet is affected.
 */
const TEMPLATE_COLUMNS = {
  'Date In': 'Entry Date',
  'Date Out': 'Exit Date',
  Entry: 'Entry Price',
  Exit: 'Exit Price',
  'Initial Stop': 'Stop Loss'
};
const TEMPLATE_SIGNATURE = ['Symbol', 'Direction', 'Quantity', ...Object.keys(TEMPLATE_COLUMNS)];

function isJournalTemplate(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  return TEMPLATE_SIGNATURE.every(column => column in record) &&
    !('Entry Price' in record) && !('Exit Price' in record);
}

/**
 * @param {object[]} records
 * @returns {object[]} rows with a symbol, under the generic parser's column
 *   names. The sheet ships with hundreds of formula-only rows; those are not
 *   trades and are not failures either.
 */
function normalizeJournalTemplateRecords(records) {
  return records
    .filter(record => String(record.Symbol ?? '').trim() !== '')
    .map(record => {
      const row = {};
      for (const key of Object.keys(record)) {
        row[TEMPLATE_COLUMNS[key] || key] = record[key];
      }
      return row;
    });
}

module.exports = { isJournalTemplate, normalizeJournalTemplateRecords };
