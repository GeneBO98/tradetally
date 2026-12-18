const db = require('../config/database');

const signals = ['ema_bull', 'ema_bear', 'rsi_low', 'rsi_high', 'above_vwap', 'below_vwap', 'macd_bull', 'macd_bear'];

function validSignals(list) {
  return Array.isArray(list) && list.length > 0 && list.length <= 4 &&
    list.every(key => signals.includes(key)) && new Set(list.map(key => Math.floor(signals.indexOf(key) / 2))).size === list.length;
}

// Same SMA seed and Wilder smoothing as the replay chart.
function ema(values, period) {
  const out = new Array(values.length).fill(null)
  if (!(period >= 1)) return out
  const k = 2 / (period + 1)
  let seedSum = 0
  let seedCount = 0
  let prev = null
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i]
    if (value === null || value === undefined || !Number.isFinite(value)) continue
    if (prev === null) {
      seedSum += value
      seedCount += 1
      if (seedCount === period) {
        prev = seedSum / period
        out[i] = prev
      }
      continue
    }
    prev = value * k + prev * (1 - k)
    out[i] = prev
  }
  return out
}

function rsi(values, period) {
  const out = new Array(values.length).fill(null)
  if (!(period >= 1) || values.length <= period) return out
  let gainSum = 0
  let lossSum = 0
  for (let i = 1; i <= period; i += 1) {
    const change = values[i] - values[i - 1]
    if (change > 0) gainSum += change
    else lossSum -= change
  }
  let avgGain = gainSum / period
  let avgLoss = lossSum / period
  const toRsi = () => {
    if (avgLoss === 0) return avgGain === 0 ? 50 : 100
    return 100 - 100 / (1 + avgGain / avgLoss)
  }
  out[period] = toRsi()
  for (let i = period + 1; i < values.length; i += 1) {
    const change = values[i] - values[i - 1]
    const gain = change > 0 ? change : 0
    const loss = change < 0 ? -change : 0
    avgGain = (avgGain * (period - 1) + gain) / period
    avgLoss = (avgLoss * (period - 1) + loss) / period
    out[i] = toRsi()
  }
  return out
}

function macd(values, fast, slow, signal) {
  const fastEma = ema(values, fast)
  const slowEma = ema(values, slow)
  const line = values.map((_, i) =>
    fastEma[i] !== null && slowEma[i] !== null ? fastEma[i] - slowEma[i] : null
  )
  const signalLine = ema(line, signal)
  const histogram = line.map((value, i) =>
    value !== null && signalLine[i] !== null ? value - signalLine[i] : null
  )
  return { macd: line, signal: signalLine, histogram }
}

// Only completed, consecutive minutes starting at 09:30 New York count.
function study(bars) {
  const prices = bars.map(b => b.close);
  const fast = ema(prices, 9);
  const slow = ema(prices, 21);
  const strength = rsi(prices, 14);
  const { histogram } = macd(prices, 12, 26, 9);
  let volume = 0, weighted = 0, complete = true;
  return bars.map((bar, i) => {
    if (bar.volume == null || !(bar.volume >= 0)) complete = false;
    volume += bar.volume;
    weighted += bar.volume * (bar.high + bar.low + bar.close) / 3;
    const vwap = complete && volume > 0 ? weighted / volume : null;
    return {
      ema_bull: slow[i] == null ? null : fast[i] > slow[i],
      ema_bear: slow[i] == null ? null : fast[i] < slow[i],
      rsi_low: strength[i] == null ? null : strength[i] < 30,
      rsi_high: strength[i] == null ? null : strength[i] > 70,
      above_vwap: vwap == null ? null : bar.close > vwap,
      below_vwap: vwap == null ? null : bar.close < vwap,
      macd_bull: histogram[i] == null ? null : histogram[i] > 0,
      macd_bear: histogram[i] == null ? null : histogram[i] < 0
    };
  });
}

function firstTouch(row, byTime, options) {
  const start = new Date(row.entry_time).getTime() / 1000;
  const end = new Date(row.exit_time).getTime() / 1000;
  const price = Number(row.entry_price);
  if (!(price > 0 && end > start) || row.multiple_fills || !['long', 'short'].includes(row.side)) return null;
  const long = row.side === 'long';
  const entry = byTime.get(Math.floor(start / 60) * 60);
  // Reject incompatible prices (including split-adjusted candles).
  if (!entry || price < entry.low || price > entry.high) return null;
  for (let t = entry.ts; t + 60 <= end; t += 60) {
    const bar = byTime.get(t);
    if (!bar) return null;
    const adverse = long ? price - bar.low : bar.high - price;
    const favorable = long ? bar.high - price : price - bar.low;
    const stop = adverse * 100 + 1e-8 >= price * options.stop_loss_percent;
    const target = favorable * 100 + 1e-8 >= price * options.take_profit_percent;
    if (!stop && !target) continue;
    // Partial entry bars may include pre-entry touches. Never force an order.
    if (t < start || (stop && target)) return null;
    return stop ? 'stop' : 'target';
  }
  return null;
}

function annotate(rows, bars, open, options) {
  const byTime = new Map(bars.map(b => [b.ts, b]));
  const consecutive = [];
  for (let ts = open; byTime.has(ts); ts += 60) consecutive.push(byTime.get(ts));
  const values = options.signals ? study(consecutive) : [];
  for (const row of rows) {
    const start = new Date(row.entry_time).getTime() / 1000;
    const index = Math.floor((start - open) / 60) - 1;
    if (start < open || start >= open + 390 * 60) continue;
    if (options.signals && options.signals.every(key => values[index]?.[key] != null)) {
      row.signal_match = options.signals.every(key => values[index][key]);
    }
    if (options.candle_replay) row.first_touch = firstTouch(row, byTime, options);
  }
}

async function enrich(rows, options) {
  const groups = new Map();
  for (const row of rows) {
    if (!row.entry_time || !row.symbol || !/^stocks?$/i.test(row.instrument_type || 'stock')) continue;
    const date = new Date(row.entry_time).toISOString().slice(0, 10);
    const symbol = row.symbol.toUpperCase();
    const key = symbol + ':' + date;
    if (!groups.has(key)) groups.set(key, { symbol, date, trades: [] });
    groups.get(key).trades.push(row);
  }
  // Batch only the user's actual symbol-days. No provider calls on filter changes.
  const sessions = [...groups.values()];
  for (let offset = 0; offset < sessions.length; offset += 40) {
    const batch = sessions.slice(offset, offset + 40);
    const { rows: candles } = await db.query(`
      WITH windows AS (
        SELECT idx, symbol, extract(epoch FROM (day + time '09:30') AT TIME ZONE 'America/New_York')::bigint AS start_ts
        FROM unnest($1::text[], $2::date[]) WITH ORDINALITY AS w(symbol, day, idx)
      )
      SELECT w.idx, w.start_ts, c.ts, c.high, c.low, c.close, c.volume
      FROM windows w JOIN intraday_candles c ON c.symbol=w.symbol AND c.interval='1min'
        AND c.ts >= w.start_ts AND c.ts < w.start_ts + 23400
      ORDER BY w.idx, c.ts`, [batch.map(s => s.symbol), batch.map(s => s.date)]);
    const grouped = batch.map(() => []);
    for (const c of candles) {
      if (!(+c.low > 0 && +c.high >= +c.close && +c.close >= +c.low)) continue;
      grouped[c.idx - 1].push({ ts: +c.ts, open_ts: +c.start_ts, high: +c.high, low: +c.low,
        close: +c.close, volume: c.volume == null ? null : +c.volume });
    }
    grouped.forEach((bars, i) => {
      if (bars.length) annotate(batch[i].trades, bars, bars[0].open_ts, options);
    });
  }
}

module.exports = { enrich, annotate, validSignals, signals };
