// Construct Intl formatters once per zone and format. Keep this independent
// of user settings and the database so the P&L engine can use it directly.
const formatters = new Map();

function getDateFormatter(timeZone, includeTime = false, locale = 'en-CA') {
  const key = `${locale}|${timeZone}|${includeTime ? 'dt' : 'd'}`;
  let formatter = formatters.get(key);
  if (!formatter) {
    const options = { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' };
    if (includeTime) {
      Object.assign(options, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
    }
    formatter = new Intl.DateTimeFormat(locale, options);
    if (formatters.size >= 200) formatters.clear();
    formatters.set(key, formatter);
  }
  return formatter;
}

module.exports = { getDateFormatter };
