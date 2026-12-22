const db = require('../config/database');
const { fxUsd } = require('../utils/tradeFx');
const { getUserTimezone } = require('../utils/timezone');
const { HOLD_TIME_SECONDS, HOLD_BANDS } = require('../utils/holdTimeRanges');
const { compareRanks, compareMeans } = require('./insightEvidence');
const { positionTradeIds, isSignificantLoss } = require('./revengeRule');
const TradeQueries = require('./tradeQueries');
const RevengeDetectionService = require('./revengeDetectionService');
const BehavioralAnalysisPositionService = require('./behavioralAnalysisPositionService');

// Facts behind the Patterns tab. Every number here is measured from the user's
// own closed trades: no assumed costs and no stored analysis that can go stale.
// The page writes the sentences, because money has to follow the display
// currency and the wording is a matter for the page.

const sum = values => values.reduce((total, value) => total + value, 0);
const mean = values => (values.length ? sum(values) / values.length : null);
// Rounds halves away from zero, as the trade pages do, so a loss shows the same cents everywhere.
const cents = value => (value == null ? null : Math.sign(value) * Math.round(Math.abs(value) * 100 + 1e-7) / 100 || 0);

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

// Building a formatter is slow and the overview dates every trade, so keep them.
const dayFormats = new Map();
function localDate(value, timezone) {
  if (!dayFormats.has(timezone)) {
    dayFormats.set(timezone, new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit'
    }));
  }
  return dayFormats.get(timezone).format(new Date(value));
}

// Average win against average loss, and the win rate those sizes need to break
// even: w * avg_win = (1 - w) * avg_loss.
function winLoss(positions) {
  const wins = positions.filter(position => position.pnl > 0);
  const losses = positions.filter(position => position.pnl < 0);
  const avgWin = mean(wins.map(position => position.pnl));
  const avgLoss = losses.length ? -mean(losses.map(position => position.pnl)) : null;
  const both = wins.length > 0 && losses.length > 0;
  return {
    wins: wins.length,
    losses: losses.length,
    net_pnl: cents(sum(positions.map(position => position.pnl))),
    avg_win: cents(avgWin),
    avg_loss: cents(avgLoss),
    win_rate: wins.length + losses.length ? wins.length / (wins.length + losses.length) : null,
    break_even_win_rate: both ? avgLoss / (avgWin + avgLoss) : null
  };
}

// Medians, and a rank test, so a few positions held for years cannot decide it.
function holdTimes(positions) {
  const minutes = keep => positions.filter(keep).map(position => position.hold_time_minutes);
  const winners = minutes(position => position.pnl > 0);
  const losers = minutes(position => position.pnl < 0);
  return {
    winner_minutes: median(winners),
    loser_minutes: median(losers),
    ...compareRanks(losers, winners)
  };
}

// Position size right after a run of wins, against every other trade. Each size
// is measured against the median of the trades just before it, so an account
// that grew over the years does not read as reckless.
const HOT_STREAK = 3;
const RECENT_TRADES = 20;
const MIN_RECENT_TRADES = 5;

function sizeAfterWins(positions) {
  const byEntry = [...positions].sort((a, b) => new Date(a.entry_time) - new Date(b.entry_time));
  const byExit = positions
    .filter(position => position.pnl !== 0)
    .sort((a, b) => new Date(a.exit_time) - new Date(b.exit_time));
  const hot = [];
  const other = [];
  const recent = [];
  let closed = 0;
  let run = 0;

  for (const position of byEntry) {
    // Only trades already closed at entry can influence the next one.
    while (closed < byExit.length && new Date(byExit[closed].exit_time) <= new Date(position.entry_time)) {
      run = byExit[closed].pnl > 0 ? run + 1 : 0;
      closed += 1;
    }
    const size = Number(position.position_size);
    if (!(size > 0)) continue;
    const usual = recent.length >= MIN_RECENT_TRADES ? median(recent) : null;
    if (usual) (run >= HOT_STREAK ? hot : other).push({ ratio: size / usual, pnl: position.pnl });
    recent.push(size);
    if (recent.length > RECENT_TRADES) recent.shift();
  }

  const sample = group => ({
    n: group.length,
    sum: sum(group.map(trade => trade.pnl)),
    sq: sum(group.map(trade => trade.pnl ** 2))
  });
  const ratios = group => group.map(trade => trade.ratio);
  return {
    streak_length: HOT_STREAK,
    trade_count: hot.length,
    other_count: other.length,
    size_ratio: median(ratios(hot)),
    other_size_ratio: median(ratios(other)),
    net_pnl: cents(sample(hot).sum),
    other_net_pnl: cents(sample(other).sum),
    result: compareMeans(sample(hot), sample(other)),
    ...compareRanks(ratios(hot), ratios(other))
  };
}

/**
 * Join revenge events that share a trade into one episode. A re-entry that
 * loses is itself the trigger of the next event, so one bad afternoon arrives
 * as several overlapping events; the user lived it once.
 *
 * `inScope(position)` says whether a re-entry belongs to the filtered trades.
 */
function buildEpisodes(events, inScope, { pnlOf, timezone }) {
  const episodes = [];
  for (const event of events) {
    const followUps = event.revengeTrades.filter(trade => inScope(trade.position));
    if (!followUps.length) continue;

    const ids = [event.trigger.id, ...followUps.map(trade => trade.id)].map(String);
    const joined = episodes.filter(episode => ids.some(id => episode.steps.has(id)));
    const episode = joined[0] || { steps: new Map(), followUps: new Set() };
    if (!joined.length) episodes.push(episode);
    for (const other of joined.slice(1)) {
      other.steps.forEach((position, id) => episode.steps.set(id, position));
      other.followUps.forEach(id => episode.followUps.add(id));
      episodes.splice(episodes.indexOf(other), 1);
    }

    episode.steps.set(String(event.trigger.id), event.trigger);
    for (const trade of followUps) {
      episode.steps.set(String(trade.id), trade.position);
      episode.followUps.add(String(trade.id));
    }
  }

  return episodes.map(({ steps, followUps }) => {
    const trades = [...steps.values()]
      .sort((a, b) => new Date(a.entry_time) - new Date(b.entry_time))
      .map(position => ({
        id: position.id,
        symbol: position.symbol,
        side: position.side,
        entry_time: position.entry_time,
        exit_time: position.exit_time,
        pnl: cents(pnlOf(position)),
        follow_up: followUps.has(String(position.id))
      }));
    const total = followUp => cents(sum(trades.filter(trade => trade.follow_up === followUp).map(trade => trade.pnl)));
    const first = trades.find(trade => !trade.follow_up) || trades[0];
    const reentry = trades.find(trade => trade.follow_up);
    const lastEntry = trades[trades.length - 1].entry_time;
    return {
      id: String(first.id),
      session_date: localDate(reentry.entry_time, timezone),
      symbols: [...new Set(trades.map(trade => trade.symbol))],
      first_loss_pnl: total(false),
      follow_up_pnl: total(true),
      follow_up_count: followUps.size,
      minutes: Math.max(0, Math.round((new Date(lastEntry) - new Date(first.exit_time)) / 60000)),
      trades
    };
  }).sort((a, b) => new Date(b.trades[0].entry_time) - new Date(a.trades[0].entry_time));
}

// Every big loss in the filtered trades, and what followed it. `positions` keep
// the P&L they were traded in as native_pnl, because that is what the rule reads.
function bigLosses(positions, detection, timezone) {
  const { rule } = detection.description;
  const losses = positions.filter(position =>
    isSignificantLoss({ pnl: position.native_pnl ?? position.pnl }, detection.accountSize, rule));
  const inScope = new Map(positions.map(position => [String(position.id), position]));
  const followUps = new Map();
  const waits = [];
  let followed = 0;

  for (const event of detection.events) {
    const trades = event.revengeTrades.filter(trade => inScope.has(String(trade.id)));
    if (!trades.length) continue;
    trades.forEach(trade => followUps.set(String(trade.id), inScope.get(String(trade.id))));
    if (!inScope.has(String(event.trigger.id))) continue;
    followed += 1;
    waits.push(Math.min(...trades.map(trade => trade.minutes_after_loss)));
  }

  const trades = [...followUps.values()];
  const days = trades.map(trade => localDate(trade.entry_time, timezone)).sort();
  return {
    count: losses.length,
    followed,
    trade_count: trades.length,
    lost_count: trades.filter(trade => trade.pnl < 0).length,
    follow_up_pnl: cents(sum(trades.map(trade => trade.pnl))),
    first_reentry_minutes: median(waits),
    day_count: new Set(days).size,
    last_date: days.at(-1) || null,
    sensitivity: detection.sensitivity,
    rule: detection.description.full
  };
}

function quantile(values, share) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.round(share * (sorted.length - 1))] : null;
}

// How someone trades, as counts rather than labels: how long they hold, how
// often they trade on the days they trade, and how large a usual position is.
function tradingStyle(positions, timezone) {
  const bands = HOLD_BANDS.map(hold_time => ({ hold_time, below: HOLD_TIME_SECONDS[hold_time][1] ?? Infinity, trades: [] }));
  for (const position of positions) {
    bands.find(({ below }) => position.hold_time_minutes * 60 < below).trades.push(position);
  }
  const days = new Set(positions.map(position => localDate(position.entry_time, timezone)));
  const sizes = positions.map(position => Number(position.position_size)).filter(size => size > 0);
  return {
    active_days: days.size,
    trades_per_active_day: days.size ? positions.length / days.size : null,
    median_hold_minutes: median(positions.map(position => position.hold_time_minutes)),
    usual_size: cents(median(sizes)),
    low_size: cents(quantile(sizes, 0.25)),
    high_size: cents(quantile(sizes, 0.75)),
    hold_bands: bands.map(({ hold_time, trades }) => {
      const { wins, losses, net_pnl, win_rate } = winLoss(trades);
      return { hold_time, trade_count: trades.length, wins, losses, net_pnl, win_rate };
    })
  };
}

class BehaviorStoryService {
  // Closed positions behind the filtered trades, with P&L in USD.
  static async loadPositions(userId, filters = {}) {
    const { whereClause, values } = await TradeQueries._buildWhereClause(userId, filters);
    const scoped = await db.query(`SELECT t.id, ${fxUsd('pnl')} AS pnl,
      (t.exit_price IS NOT NULL AND t.pnl IS NULL) AS no_result FROM trades t ${whereClause}`, values);
    const usd = new Map(scoped.rows.map(row => [String(row.id), Number(row.pnl) || 0]));
    const inScope = position => positionTradeIds(position).some(id => usd.has(id));
    const pnlOf = position => {
      const ids = positionTradeIds(position);
      return ids.every(id => usd.has(id)) ? sum(ids.map(id => usd.get(id))) : Number(position.pnl) || 0;
    };
    const positions = (await BehavioralAnalysisPositionService.getCompletedPositionsByTradeIds(userId, [...usd.keys()]))
      .map(position => ({ ...position, native_pnl: position.pnl, pnl: pnlOf(position) }));
    return { positions, inScope, pnlOf, no_result_count: scoped.rows.filter(row => row.no_result).length };
  }

  // The after-wins check alone, for the AI features. Same rule as the page.
  static async getAfterWins(userId, filters = {}) {
    return sizeAfterWins((await this.loadPositions(userId, filters)).positions);
  }

  // The Overview tab: the same trades, rule and filters as the Patterns tab.
  static async getOverview(userId, filters = {}) {
    const [{ positions, no_result_count }, detection, timezone] = await Promise.all([
      this.loadPositions(userId, filters),
      RevengeDetectionService.detectForUser(userId),
      getUserTimezone(userId)
    ]);
    return {
      trade_count: positions.length,
      // Why the trade list can show more rows than are counted here.
      no_result_count,
      multi_leg_count: positions.filter(position => positionTradeIds(position).length > 1).length,
      win_loss: winLoss(positions),
      big_losses: bigLosses(positions, detection, timezone),
      style: tradingStyle(positions, timezone)
    };
  }

  static async getStory(userId, filters = {}) {
    const [{ positions, inScope, pnlOf }, detection, timezone] = await Promise.all([
      this.loadPositions(userId, filters),
      RevengeDetectionService.detectForUser(userId),
      getUserTimezone(userId)
    ]);
    const episodes = buildEpisodes(detection.events, inScope, { pnlOf, timezone });

    return {
      trade_count: positions.length,
      win_loss: winLoss(positions),
      hold: holdTimes(positions),
      chase: {
        trade_count: sum(episodes.map(episode => episode.follow_up_count)),
        follow_up_pnl: cents(sum(episodes.map(episode => episode.follow_up_pnl))),
        pause_minutes: Math.max(detection.description.rule.sameSymbolMinutes, detection.description.rule.sameIndustryMinutes),
        sensitivity: detection.sensitivity,
        rule: detection.description.full,
        episodes
      },
      after_wins: sizeAfterWins(positions)
    };
  }
}

module.exports = BehaviorStoryService;
module.exports.buildEpisodes = buildEpisodes;
module.exports.winLoss = winLoss;
module.exports.holdTimes = holdTimes;
module.exports.sizeAfterWins = sizeAfterWins;
module.exports.bigLosses = bigLosses;
module.exports.tradingStyle = tradingStyle;
