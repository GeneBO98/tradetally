const db = require('../config/database');
const { fxUsd } = require('../utils/tradeFx');
const { getUserTimezone } = require('../utils/timezone');
const { compareRanks, compareMeans } = require('./insightEvidence');
const { positionTradeIds } = require('./revengeRule');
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

function localDate(value, timezone) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date(value));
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

class BehaviorStoryService {
  // Closed positions behind the filtered trades, with P&L in USD.
  static async loadPositions(userId, filters = {}) {
    const { whereClause, values } = await TradeQueries._buildWhereClause(userId, filters);
    const scoped = await db.query(`SELECT t.id, ${fxUsd('pnl')} AS pnl FROM trades t ${whereClause}`, values);
    const usd = new Map(scoped.rows.map(row => [String(row.id), Number(row.pnl) || 0]));
    const inScope = position => positionTradeIds(position).some(id => usd.has(id));
    const pnlOf = position => {
      const ids = positionTradeIds(position);
      return ids.every(id => usd.has(id)) ? sum(ids.map(id => usd.get(id))) : Number(position.pnl) || 0;
    };
    const positions = (await BehavioralAnalysisPositionService.getCompletedPositionsByTradeIds(userId, [...usd.keys()]))
      .map(position => ({ ...position, pnl: pnlOf(position) }));
    return { positions, inScope, pnlOf };
  }

  // The after-wins check alone, for the AI features. Same rule as the page.
  static async getAfterWins(userId, filters = {}) {
    return sizeAfterWins((await this.loadPositions(userId, filters)).positions);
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
