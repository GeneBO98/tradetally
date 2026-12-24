const zlib = require('zlib');
const cheerio = require('cheerio');

// Far above the ~100 KB sheets we read; stops a hostile or corrupt file from
// inflating without limit.
const MAX_ENTRY_BYTES = 20 * 1024 * 1024;

function readZipEntry(buffer, wanted) {
  const end = buffer.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end < 0) throw new Error('Not an xlsx file');
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('Corrupt xlsx directory');
    const method = buffer.readUInt16LE(offset + 10);
    const size = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    if (name === wanted) {
      const local = buffer.readUInt32LE(offset + 42);
      const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
      const data = buffer.subarray(start, start + size);
      return (method === 0 ? data : zlib.inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES })).toString('utf8');
    }
    offset += 46 + nameLength + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32);
  }
  return null;
}

/** The first worksheet as an array of rows, each keyed by column letter. */
function xlsxRows(buffer) {
  const sheet = readZipEntry(buffer, 'xl/worksheets/sheet1.xml');
  if (!sheet) throw new Error('Workbook has no first sheet');
  const stringsXml = readZipEntry(buffer, 'xl/sharedStrings.xml');
  const strings = [];
  if (stringsXml) {
    const $ = cheerio.load(stringsXml, { xml: true });
    $('si').each((_, item) => { strings.push($(item).text()); });
  }

  const $ = cheerio.load(sheet, { xml: true });
  return $('row').toArray().map(row => {
    const cells = {};
    for (const cell of $(row).children('c').toArray()) {
      const column = String($(cell).attr('r') || '').replace(/\d+$/, '');
      const type = $(cell).attr('t');
      const text = type === 'inlineStr' ? $(cell).find('is').text() : $(cell).children('v').text();
      cells[column] = type === 's' ? strings[Number(text)] ?? '' : text;
    }
    return cells;
  });
}

module.exports = xlsxRows;
