jest.mock('../../src/config/database', () => ({ query: jest.fn() }));
jest.mock('axios', () => ({ get: jest.fn() }));
const zlib = require('zlib');
const axios = require('axios');
const db = require('../../src/config/database');
const service = require('../../src/services/sectorValuationService');
const { SECTORS } = require('../../src/utils/gicsSectors');

// Same structure as the live fund pages: the FY1 label repeats in a tooltip and
// appears under both the fund and the index.
const characteristics = (title, rows, date = 'Dec 23 2026') => `
  <div><h2 class="comp-title">${title} <span class="date">as of ${date}</span></h2>
  <div class="section-content"><table><tbody>${rows.map(([label, value]) => `
    <tr><th class="label"> ${label} <span class="info"><div class="info-data"><strong>${label}</strong> definition</div></span></th>
    <td class="data">${value}</td></tr>`).join('')}</tbody></table></div></div>`;
const page = ({ forward = '18.87', trailing = '24.48', date } = {}) =>
  characteristics('Fund Characteristics', [['Price/Earnings Ratio FY1', '99.99']], date) +
  characteristics('Index Characteristics', [['Price/Book Ratio', '9.1'], ['Price/Earnings', trailing], ['Price/Earnings Ratio FY1', forward]], date);
const weights = Object.fromEntries(SECTORS.map((sector, index) => [sector, index ? 5 : 50]));
const breakdown = `<div><h3>Index Sector Breakdown <span class="date">as of Dec 23 2026</span></h3><div><table><tbody>${
  Object.entries(weights).map(([sector, weight]) => `<tr><td class="label">${sector}</td><td class="data">${weight}%</td></tr>`).join('')
}</tbody></table></div></div>`;

function zip(files) {
  const locals = [];
  const directory = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = zlib.deflateRawSync(Buffer.from(text));
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, Buffer.from(name), data);
    directory.push(entry, Buffer.from(name));
    offset += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...directory, end]);
}
function holdingsFile(tickers) {
  const strings = ['Name', 'Ticker', 'SEDOL', '-', ...tickers];
  const cell = (ref, text) => `<c r="${ref}" t="s"><v>${strings.indexOf(text)}</v></c>`;
  const rows = [['Name', 'Ticker', 'SEDOL'], ...tickers.map(ticker => ['Name', ticker, 'Name']), ['Name', '-', '-']];
  return zip({
    'xl/sharedStrings.xml': `<sst>${strings.map(text => `<si><t>${text}</t></si>`).join('')}</sst>`,
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${rows.map(([a, b, d], index) =>
      `<row r="${index + 5}">${cell(`A${index + 5}`, a)}${cell(`B${index + 5}`, b)}${cell(`D${index + 5}`, d)}</row>`).join('')}</sheetData></worksheet>`
  });
}
const tickers = Array.from({ length: 12 }, (_, index) => `AA${String.fromCharCode(65 + index)}`);
const respond = url => ({ data: url.endsWith('.xlsx') ? holdingsFile(tickers) : url.endsWith('spy') ? page({ forward: '19.02' }) + breakdown : page() });

beforeEach(() => {
  jest.clearAllMocks();
  service.lastFailedAt = 0;
  service.refreshing = null;
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

test('reads the index P/E figures and their date, not the fund or tooltip ones', () => {
  expect(service.parseFundPage(page()).reading).toEqual({ forward_pe: 18.87, trailing_pe: 24.48, as_of: '2026-12-23' });
  expect(service.parseFundPage(page({ forward: '-' })).reading.forward_pe).toBeNull();
  expect(service.parseFundPage(page() + breakdown).weights).toEqual(weights);
});

test('reads tickers from a holdings file, normalizing share classes and skipping cash', () => {
  expect(service.parseHoldings(holdingsFile(['BRK/B', 'JPM']))).toEqual(['BRK.B', 'JPM']);
  expect(() => service.parseHoldings(Buffer.from('<html>blocked</html>'))).toThrow('Not an xlsx file');
});

test('a failed source keeps its previous reading and marks the refresh partial', async () => {
  axios.get.mockImplementation(async url => {
    if (url.endsWith('-xle')) throw new Error('503');
    return respond(url);
  });
  db.query.mockResolvedValue({ rows: [] });
  const old = { forward_pe: 11, trailing_pe: 13, as_of: '2026-12-20' };
  const payload = await service.refresh({ sectors: { Energy: old } });
  expect(payload).toMatchObject({ complete: false, weights, market: { forward_pe: 19.02 } });
  expect(payload.sectors.Energy).toEqual(old);
  expect(payload.sectors.Utilities.forward_pe).toBe(18.87);
  expect(payload.members.Energy).toEqual(tickers);
});

test('a total outage never overwrites the cache and backs off before retrying', async () => {
  axios.get.mockRejectedValue(new Error('offline'));
  db.query.mockResolvedValue({ rows: [] });
  expect(await service.getValuations()).toEqual({ data: null, refreshing: true });
  await service.refreshing;
  expect(db.query).toHaveBeenCalledTimes(1);
  expect(await service.getValuations()).toEqual({ data: null, refreshing: false });
});

test('serves a fresh cache without downloading and hides expired ratios', async () => {
  const today = new Date().toISOString().slice(0, 10);
  db.query.mockResolvedValue({ rows: [{ fetched_at: new Date(), payload: {
    complete: true, weights, members: {}, market: { forward_pe: 19, as_of: today },
    sectors: { Energy: { forward_pe: 11, as_of: today }, Utilities: { forward_pe: 18, as_of: '2020-01-01' } }
  } }] });
  const { data, refreshing } = await service.getValuations();
  expect(refreshing).toBe(false);
  expect(axios.get).not.toHaveBeenCalled();
  expect(Object.keys(data.sectors)).toEqual(['Energy']);
  expect(data.weights).toEqual(weights);
});
