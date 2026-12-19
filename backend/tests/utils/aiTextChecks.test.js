const { checkedText, numbersIn } = require('../../src/utils/aiTextChecks');

const facts = 'Across 42 trades NVDA averaged $38.20 against $6.10 on your other trades.';

describe('checkedText', () => {
  it('keeps text that repeats only supplied numbers', () => {
    expect(checkedText('Your 42 NVDA trades averaged $38.20, against $6.10 on the rest.', facts))
      .toBe('Your 42 NVDA trades averaged $38.20, against $6.10 on the rest.');
  });

  it.each([
    ['an invented number', 'Your 42 NVDA trades averaged $38.20, about 6x the rest.'],
    ['a motive', 'Fear kept you out of NVDA, which averaged $38.20 over 42 trades.'],
    ['certainty', 'NVDA clearly works for you at $38.20 over 42 trades.'],
    ['a promise', 'Trading more NVDA would improve on the $38.20 average over 42 trades.'],
    ['a cause', 'Your NVDA focus led to the $38.20 average over 42 trades.'],
    ['a price call', 'NVDA has upside momentum; your 42 trades averaged $38.20.'],
    ['an amount in words', 'NVDA averaged twice what your other 42 trades did.']
  ])('drops text with %s', (_, text) => {
    expect(checkedText(text, facts)).toBeNull();
  });

  it('allows a flagged word the facts already use', () => {
    expect(checkedText('The revenge-trading detector flagged 6 re-entries.', 'TradeTally\'s revenge-trading detector flagged 6 re-entries.'))
      .not.toBeNull();
  });

  it('only rejects grading talk when asked', () => {
    const text = 'This is a strong finding across 42 trades.';
    expect(checkedText(text, facts)).not.toBeNull();
    expect(checkedText(text, facts, { grading: true })).toBeNull();
  });

  it('reads numbers with thousands separators as one value', () => {
    expect(numbersIn('$1,250.50 over 12 days')).toEqual(['1250.50', '12']);
  });
});
