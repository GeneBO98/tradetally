export const thresholds = {
  lockout_losses: [1, 2, 3, 4],
  stop_cap_percent: [1, 2, 3, 4, 5, 6, 8, 10],
  stop_cap_multiplier: [1.5, 2, 2.5, 3, 4, 5, 6, 8, 10],
  max_trades_per_day: [1, 2, 3, 5, 8, 10],
  lock_in_big_win_multiplier: [2, 3, 5]
}
export const signalLabels = {
  ema_bull: 'EMA 9 above EMA 21', ema_bear: 'EMA 9 below EMA 21',
  rsi_low: 'RSI 14 below 30', rsi_high: 'RSI 14 above 70',
  above_vwap: 'Close above VWAP', below_vwap: 'Close below VWAP',
  macd_bull: 'MACD above signal', macd_bear: 'MACD below signal'
}
const switches = ['exclude_one_off_tickers', 'skip_same_symbol_after_loss', 'include_mae_stopouts']
const fields = new Set(['version', 'name', 'signals', 'candle_replay', 'entry_side', 'entry_start', 'entry_end', 'stop_loss_percent', 'take_profit_percent', ...Object.keys(thresholds), ...switches])
const time = value => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value)

export function parseStrategy(source) {
  let spec
  try {
    spec = JSON.parse(source)
  } catch {
    throw new Error('Enter valid JSON or load the example.')
  }
  if (spec?.version !== 1 || typeof spec.name !== 'string' || !spec.name.trim() || spec.name.length > 80) {
    throw new Error('Use version 1 and a name of 1–80 characters.')
  }
  for (const key of Object.keys(spec)) {
    if (!fields.has(key)) throw new Error(`Unsupported field “${key}”.`)
    if (switches.includes(key) && typeof spec[key] !== 'boolean') throw new Error(`${key} must be true or false.`)
    if (thresholds[key] && !thresholds[key].includes(spec[key])) {
      throw new Error(`Choose one of ${thresholds[key].join(', ')} for ${key}.`)
    }
  }
  if ('signals' in spec) {
    const keys = Object.keys(signalLabels)
    if (!Array.isArray(spec.signals) || !spec.signals.length || spec.signals.length > 4 ||
        !spec.signals.every(key => keys.includes(key)) ||
        new Set(spec.signals.map(key => Math.floor(keys.indexOf(key) / 2))).size !== spec.signals.length) {
      throw new Error('Choose at most one condition per indicator.')
    }
  }
  if ('candle_replay' in spec && (spec.candle_replay !== true || !spec.stop_loss_percent)) {
    throw new Error('Use candle_replay only with paired exits and set it to true.')
  }
  if ('entry_side' in spec && !['long', 'short'].includes(spec.entry_side)) throw new Error('Use long or short for entry_side.')
  if (('entry_start' in spec || 'entry_end' in spec) &&
      (!time(spec.entry_start) || !time(spec.entry_end) || spec.entry_start === spec.entry_end)) {
    throw new Error('Provide distinct entry_start and entry_end times in HH:mm format.')
  }
  if (spec.stop_cap_percent && spec.stop_cap_multiplier) throw new Error('Choose only one stop type.')
  if ('stop_loss_percent' in spec || 'take_profit_percent' in spec) {
    const valid = value => Number.isFinite(value) && value >= 0.01 && value < 100
    if (!valid(spec.stop_loss_percent) || !valid(spec.take_profit_percent)) {
      throw new Error('Set both stop_loss_percent and take_profit_percent from 0.01 to under 100.')
    }
    if (spec.stop_cap_percent || spec.stop_cap_multiplier || 'include_mae_stopouts' in spec) {
      throw new Error('Remove stop caps and include_mae_stopouts when using paired exits.')
    }
  }
  if (!spec.signals && !spec.stop_loss_percent && !spec.entry_side && !spec.entry_start && !Object.keys(thresholds).some(key => spec[key]) &&
      !spec.exclude_one_off_tickers && !spec.skip_same_symbol_after_loss) throw new Error('Include at least one active rule.')
  return spec
}
