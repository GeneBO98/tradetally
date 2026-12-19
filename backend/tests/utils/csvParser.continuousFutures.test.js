/**
 * TradingView continuous futures ("MNQ1!", "6E1!") carry no month or year.
 * Their roots can end in a month-code letter (MNQ, ZN, YM) or contain digits
 * (6E, M2K, M6E), so they must not be read as dated contracts.
 */

const { parseInstrumentData } = require('../../src/utils/csv/shared');

describe('parseInstrumentData - TradingView continuous futures', () => {
  test.each([
    ['CME_MINI:MNQ1!', 'MNQ', 2],
    ['CBOT:ZN1!', 'ZN', 1000],
    ['CBOT_MINI:YM1!', 'YM', 5],
    ['CME:6E1!', '6E', 125000],
    ['CME:6J1!', '6J', 12500000],
    ['CME_MINI:M2K1!', 'M2K', 5],
    ['CME:M6E1!', 'M6E', 12500],
    ['CME_MINI:MNQ2!', 'MNQ', 2]
  ])('%s is continuous %s', (symbol, root, pointValue) => {
    expect(parseInstrumentData(symbol)).toEqual({
      instrumentType: 'future',
      underlyingAsset: root,
      contractMonth: 'CONT',
      contractYear: 9999,
      pointValue
    });
  });

  test('roots that already parsed keep their result', () => {
    expect(parseInstrumentData('CME_MINI:MES1!')).toMatchObject({ underlyingAsset: 'MES', contractMonth: 'CONT', contractYear: 9999 });
    expect(parseInstrumentData('NYMEX:CL1!')).toMatchObject({ underlyingAsset: 'CL', contractMonth: 'CONT', contractYear: 9999 });
  });

  test('dated TradingView contracts are unchanged', () => {
    expect(parseInstrumentData('CME_MINI:MNQH2026')).toMatchObject({ underlyingAsset: 'MNQ', contractMonth: '03', contractYear: 2026 });
    expect(parseInstrumentData('CME:6EZ2026')).toMatchObject({ underlyingAsset: '6E', contractMonth: '12', contractYear: 2026 });
    expect(parseInstrumentData('CME_MINI:M2KH2026')).toMatchObject({ underlyingAsset: 'M2K', contractMonth: '03', contractYear: 2026 });
  });

  test('exchange-prefixed stock tickers stay stock', () => {
    expect(parseInstrumentData('NASDAQ:AAPL').instrumentType).toBe('stock');
  });
});
