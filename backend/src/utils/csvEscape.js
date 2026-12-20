// Shared CSV field-escaping helper used by trade and analytics exports.
//
// Prevents two classes of output problems:
//   1. CSV-structural injection (embedded commas, quotes, newlines)
//   2. Formula injection in Excel / Sheets / LibreOffice when a cell begins
//      with =, +, -, @, \t, or \r. Prefixing with a single quote neutralizes
//      the formula interpretation without visibly changing the value for a
//      normal viewer.
//
// A plain negative number such as -125.5 cannot run as a formula, so it is
// written without the prefix and stays numeric in the spreadsheet.
const NEGATIVE_NUMBER = /^-(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i;

function escapeCsv(value) {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (/^[=+\-@\t\r]/.test(str) && !NEGATIVE_NUMBER.test(str)) {
    str = `'${str}`;
  }
  if (str.includes(',') || str.includes('\n') || str.includes('"')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

module.exports = { escapeCsv };
