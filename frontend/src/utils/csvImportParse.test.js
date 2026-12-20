import { describe, it, expect } from 'vitest'
import {
  detectBestDelimiter,
  findHeaderLineInfo,
  isSierraChartBinaryFile,
  splitCSVLine,
  parseCSVFilePreview
} from './csvImportParse.js'

const NINJA_HEADER =
  'Instrument;Action;Quantity;Price;Time;ID;E/X;Position;Order ID;Name;Commission;Rate;Account display name;Connection;'
const NINJA_ROW =
  'MES JUN26;Sell;1;7200,75;27/04/2026 6:05:02;601743f828ce41728b67d8c9ba4a56ab;Entry;1 S;0fc4852339a74a8f891d0627f37df2a6;Entry;0,62 $;1;Playback101;Playback;'

describe('csvImportParse', () => {
  it('identifies Sierra Chart binary trade activity logs by extension', () => {
    expect(isSierraChartBinaryFile({ name: 'TradeActivity.simulated.DATA' })).toBe(true)
    expect(isSierraChartBinaryFile({ name: 'TradeActivity.txt' })).toBe(false)
    expect(isSierraChartBinaryFile(null)).toBe(false)
  })

  it('detects semicolon delimiter on NinjaTrader header', () => {
    expect(detectBestDelimiter(NINJA_HEADER)).toBe(';')
  })

  it('does not treat decimal comma as delimiter when semicolons separate fields', () => {
    expect(detectBestDelimiter(NINJA_ROW)).toBe(';')
  })

  it('finds NinjaTrader header row', () => {
    const lines = [NINJA_HEADER, NINJA_ROW]
    const info = findHeaderLineInfo(lines)
    expect(info.index).toBe(0)
    expect(info.delimiter).toBe(';')
    expect(info.fields).toContain('Instrument')
    expect(info.fields).toContain('Action')
  })

  it('splits semicolon rows without breaking on decimal commas', () => {
    const cols = splitCSVLine(NINJA_ROW, ';')
    expect(cols[0]).toBe('MES JUN26')
    expect(cols[3]).toBe('7200,75')
    expect(cols[4]).toContain('27/04/2026')
  })

  it('parseCSVFilePreview returns proper headers and samples', async () => {
    const file = new File([`${NINJA_HEADER}\n${NINJA_ROW}\n`], 'ninja.csv', {
      type: 'text/csv'
    })
    const { headers, sampleRows, delimiter } = await parseCSVFilePreview(file)

    expect(delimiter).toBe(';')
    expect(headers).toContain('Instrument')
    expect(headers).toContain('Price')
    expect(sampleRows.Instrument?.[0]).toBe('MES JUN26')
    expect(sampleRows.Price?.[0]).toBe('7200,75')
  })
})

describe('broker preview alignment', () => {
  const preview = (csv, options) => parseCSVFilePreview(new File([csv], 'export.csv'), options)

  it('keeps offsets through blank columns, quoted commas, quotes and embedded newlines', async () => {
    const result = await preview('Symbol,,Description,Qty,Price\nAAPL,USD,"Apple, ""Inc.""\nClass A",10,190')
    expect(result.headers).toEqual(['Symbol', 'Description', 'Qty', 'Price'])
    expect(result.sampleRows).toEqual({ Symbol: ['AAPL'], Description: ['Apple, "Inc."\nClass A'], Qty: ['10'], Price: ['190'] })
    expect(result.parseInfo.blankColumns).toBe(1)
  })

  it('prefers a trade table over report metadata, excluding malformed samples', async () => {
    const result = await preview('Account,Statement Date,Time\nSymbol,Qty,Price\nAAPL,2,185\npartial,row\nMSFT,3,400')
    expect(result.sampleRows).toEqual({ Symbol: ['AAPL', 'MSFT'], Qty: ['2', '3'], Price: ['185', '400'] })
    expect(result.parseInfo).toMatchObject({ skippedLines: 1, unevenRows: 1 })
  })

  it('selects translated trade headers below English report metadata', async () => {
    const result = await preview('Account,Statement Date,Time\nSímbolo,Cantidad,Precio de ejecución\nAAPL,10,192')
    expect(result.sampleRows.Cantidad).toEqual(['10'])
    expect(result.sampleRows['Precio de ejecución']).toEqual(['192'])
  })

  it('ignores quoted separators and uses the last repeated label like the importer', async () => {
    const result = await preview('"Ticker, Symbol, Contract, Instrument, Asset";Qty;Qty;Price\nABC;9;10;7,50')
    expect(result.delimiter).toBe(';')
    expect(result.sampleRows.Qty).toEqual(['10'])
    expect(result.sampleRows.Price).toEqual(['7,50'])
    expect(result.parseInfo.duplicateColumns).toBe(1)
  })

  it('does not let a prototype-shaped header affect other values', async () => {
    const result = await preview('__proto__,Symbol,Qty,Price\nignored,AAPL,10,190')
    expect(result.sampleRows.Symbol).toEqual(['AAPL'])
    expect(Object.hasOwn(result.sampleRows, '__proto__')).toBe(true)
  })
})
