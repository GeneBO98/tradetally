jest.mock('axios', () => ({ get: jest.fn() }));
const axios = require('axios');
const directory = require('../../src/services/nseDirectory');

test('shares downloads, ranks exact matches and retains listings after a bad refresh', async () => {
  jest.useFakeTimers();
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const data = ['SYMBOL,NAME OF COMPANY, SERIES', 'TCSX,Example,EQ', 'TCS,"Tata Consultancy, Ltd",EQ',
      ...Array.from({ length: 1000 }, (_, i) => 'TEST' + i + ',Example,EQ')].join('\n');
    axios.get.mockResolvedValueOnce({ data }).mockResolvedValueOnce({ data: 'unexpected' });
    const [symbols, names] = await Promise.all([directory.search('TCS'), directory.search('CONSULTANCY')]);
    expect(symbols[0].symbol).toBe('TCS.NS');
    expect(names).toEqual([symbols[0]]);
    expect(axios.get).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(86400001);
    expect(await directory.search('NSE:TCS.NS')).toEqual(names);
    expect(warn).toHaveBeenCalled();
    expect(await directory.search('TCS')).toEqual(symbols);
    expect(axios.get).toHaveBeenCalledTimes(2);
  } finally {
    warn.mockRestore();
    jest.useRealTimers();
  }
});
