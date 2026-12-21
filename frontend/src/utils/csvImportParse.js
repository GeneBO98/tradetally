import Papa from 'papaparse'

/**
 * CSV preview parsing for the import column-mapping flow.
 * Handles semicolon/tab exports (e.g. NinjaTrader) where decimal commas must not
 * be mistaken for column delimiters.
 */

export const CSV_DELIMITERS = [',', ';', '\t', '|']

export function isSierraChartBinaryFile(file) {
  return Boolean(file?.name && file.name.toLowerCase().endsWith('.data'))
}

const HEADER_KEYWORDS = [
  'date', 'time', 'symbol', 'side', 'type', 'action', 'price', 'qty', 'quantity',
  'commission', 'description', 'order', 'profit', 'pnl', 'fill', 'entry', 'exit',
  'trade', 'status', 'account', 'instrument', 'position', 'rate', 'connection'
]

export function splitCSVLine(line, delimiter) {
  const fields = line.includes('"')
    ? Papa.parse(line, { delimiter, preview: 1 }).data[0] || []
    : line.split(delimiter)
  return fields.map(cell => cell.trim().replace(/^'|'$/g, ''))
}

export function countDelimiterSplits(line, delimiter) {
  if (!line || !delimiter || !line.includes(delimiter)) return 0
  return Math.max(0, splitCSVLine(line, delimiter).length - 1)
}

/**
 * Pick the delimiter that yields the most columns on this line.
 * Optional preferred delimiter wins when it produces at least 2 columns.
 */
export function detectBestDelimiter(line, preferredDelimiter = null) {
  if (!line) return preferredDelimiter || ','

  if (preferredDelimiter && countDelimiterSplits(line, preferredDelimiter) >= 1) {
    return preferredDelimiter
  }

  let bestDelimiter = ','
  let bestCount = 0
  for (const delimiter of CSV_DELIMITERS) {
    const count = countDelimiterSplits(line, delimiter)
    if (count > bestCount) {
      bestCount = count
      bestDelimiter = delimiter
    }
  }

  return bestCount >= 1 ? bestDelimiter : (preferredDelimiter || ',')
}

function countHeaderKeywordMatches(fields) {
  const lowerFields = fields.map(field => field.toLowerCase())
  return lowerFields.filter(field =>
    HEADER_KEYWORDS.some(keyword => field.includes(keyword))
  ).length
}

/**
 * Find the most likely header row and delimiter in the first N lines.
 */
export function findHeaderLineInfo(lines, options = {}) {
  const maxLines = options.maxLines ?? 15
  const preferredDelimiter = options.delimiter ?? null
  let best = null
  let bestScore = -Infinity

  for (let i = 0; i < Math.min(maxLines, lines.length); i++) {
    const line = lines[i]
    if (!line.trim()) continue
    const delimiter = preferredDelimiter || detectBestDelimiter(line)
    const fields = splitCSVLine(line, delimiter)
    const named = fields.filter(Boolean)
    if (named.length < 2) continue

    // A statement title can contain "account", "date" and "time".
    // Prefer actual trade columns and a consistent following row width.
    const keywordMatches = countHeaderKeywordMatches(named)
    const tradeFields = named.filter(name =>
      /\b(symbol|ticker|instrument|contracts?|quantity|qty|lots?|price|shares|filled|side|size|cantidad|precio|símbolo|wertpapier|stück|ausführungskurs)\b/i.test(name)
    ).length
    const numeric = named.filter(name => /^[+-]?\d/.test(name)).length
    const next = lines[i + 1] ? splitCSVLine(lines[i + 1], delimiter) : []
    // Numeric examples in the next record also support unfamiliar languages.
    const numericExamples = next.filter(value => /^[+-]?\d/.test(value)).length
    const rowEvidence = next.length === fields.length ? 2 + Math.min(numericExamples, 2) : 0
    const metadata = named.some(name => /^(statement|report|generated|as of)\b/i.test(name))
    const score = tradeFields * 3 + keywordMatches + rowEvidence - numeric * 2 -
      (metadata ? 4 : 0) + Math.min(named.length, 50) / 100
    if (score > bestScore) {
      bestScore = score
      best = { line, index: i, delimiter, fields, keywordMatches }
    }
  }

  return best
}

export function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = e => resolve(e.target.result)
    reader.onerror = () => reject(reader.error)
    reader.readAsText(file)
  })
}

/**
 * Parse headers and sample rows for the mapping modal / import pre-check.
 */
export async function parseCSVFilePreview(file, options = {}) {
  if (!file) {
    return { headers: [], sampleRows: {}, delimiter: options.delimiter || ',' }
  }

  try {
    const text = await readFileAsText(file)
    const lines = text.split(/\r\n|\r|\n/, (options.maxLines ?? 15) + 1)
    const hasHeaderRow = options.has_header_row !== false

    const headerInfo = findHeaderLineInfo(lines, {
      delimiter: options.delimiter,
      maxLines: options.maxLines
    })

    if (!headerInfo) {
      return { headers: [], sampleRows: {}, delimiter: options.delimiter || ',' }
    }

    const { delimiter, fields, index } = headerInfo
    // Preserve physical offsets even when an unnamed column is not selectable.
    // Duplicate labels use the last occurrence, like csv-parse on the server.
    const offsets = new Map()
    fields.forEach((field, i) => { if (field) offsets.set(field, i) })
    const headers = [...offsets.keys()]
    const sampleRows = Object.fromEntries(headers.map(header => [header, []]))
    const sampleCount = options.sampleCount ?? 2
    const parseInfo = {
      delimiter, skippedLines: index, blankColumns: fields.filter(field => !field).length,
      duplicateColumns: fields.filter(Boolean).length - headers.length, unevenRows: 0
    }

    if (sampleCount > 0) {
      // Parse records together so quoted newlines and doubled quotes survive.
      const start = index + (hasHeaderRow ? 1 : 0)
      const lineBreaks = text.matchAll(/\r\n|\r|\n/g)
      let offset = 0
      for (let i = 0; i < start; i++) {
        const match = lineBreaks.next().value
        offset = match ? match.index + match[0].length : text.length
      }
      const { data } = Papa.parse(text.slice(offset), {
        delimiter, skipEmptyLines: 'greedy', preview: Math.max(12, sampleCount)
      })
      const rows = data.filter(row => {
        if (row.length === fields.length) return true
        parseInfo.unevenRows++
        return false
      })
      // Keep the first examples and use a later record for the retry.
      const selected = rows.slice(0, sampleCount)
      if (sampleCount >= 3 && rows.length > sampleCount) selected[sampleCount - 1] = rows.at(-1)
      for (const [header, column] of offsets) {
        sampleRows[header] = selected.map(row => row[column].trim())
      }
    }

    return { headers, sampleRows, delimiter, parseInfo }
  } catch {
    return { headers: [], sampleRows: {}, delimiter: options.delimiter || ',' }
  }
}

export async function parseCSVHeaders(file, options = {}) {
  const { headers } = await parseCSVFilePreview(file, {
    ...options,
    sampleCount: 0
  })
  return headers
}

export async function parseCSVSampleRows(file, headers, options = {}) {
  if (!file || !headers?.length) return {}
  const { sampleRows } = await parseCSVFilePreview(file, {
    ...options,
    sampleCount: options.sampleCount ?? 2
  })
  return sampleRows
}
