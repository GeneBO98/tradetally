// Seconds held for each value of the hold time filter, from the lower bound up
// to but not including the upper one, so a trade falls in exactly one range of
// a set. The trade list, the analytics filters and the Behavioral overview
// share this table, which keeps a count equal to the list its link opens.
const HOLD_TIME_SECONDS = {
  '< 1 min': [0, 60],
  '1-5 min': [60, 300],
  '5-15 min': [300, 900],
  '15-30 min': [900, 1800],
  '30-60 min': [1800, 3600],
  '1-2 hours': [3600, 7200],
  '2-4 hours': [7200, 14400],
  '4-24 hours': [14400, 86400],
  '1-7 days': [86400, 604800],
  '1-4 weeks': [604800, 2419200],
  '1+ months': [2419200, null],
  '< 15 min': [0, 900],
  '15 min-4 hours': [900, 14400],
  '1+ weeks': [604800, null]
};

// The five broad ranges on the Behavioral overview, shortest first.
const HOLD_BANDS = ['< 15 min', '15 min-4 hours', '4-24 hours', '1-7 days', '1+ weeks'];

module.exports = { HOLD_TIME_SECONDS, HOLD_BANDS };
