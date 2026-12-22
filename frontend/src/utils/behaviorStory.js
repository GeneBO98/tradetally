// Turns the measured facts from /behavioral-analytics/story into the sentences
// on the Patterns tab. Written for someone who has never read a trading book:
// no ratios, no medians, no jargon. `money` and `signed` come from
// useCurrencyFormatter so amounts follow the display currency.
export const MIN_TRADES = 10
const CAUTION = 'The gap is small enough that it could be chance.'

export const STATUS = {
  problem: { label: 'Costing you', badge: 'badge-danger' },
  watch: { label: 'Keep an eye on it', badge: 'badge-warning' },
  good: { label: 'Looks fine', badge: 'badge-success' },
  unknown: { label: 'Not enough to tell', badge: 'badge-neutral' }
}

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`
const outOf100 = rate => Math.round(rate * 100)

// "2 minutes", "3 hours", "4 days": one unit, spelled out.
export function duration(minutes) {
  const value = Math.round(Number(minutes) || 0)
  if (value < 1) return 'less than a minute'
  if (value < 90) return plural(value, 'minute')
  if (value < 2880) return plural(Math.round(value / 60), 'hour')
  return plural(Math.round(value / 1440), 'day')
}

const times = ratio => `${ratio.toFixed(1).replace(/\.0$/, '')} times`

export function bigPicture(story, { money, signed }) {
  const facts = story.win_loss
  const { wins, losses, avg_win: avgWin, avg_loss: avgLoss } = facts
  if (!wins || !losses || wins + losses < MIN_TRADES) {
    return {
      ready: false,
      headline: 'We need a few more trades first.',
      body: `You have ${plural(wins, 'winning trade')} and ${plural(losses, 'losing trade')} in this period. With at least ${MIN_TRADES} closed trades, including both kinds, this page can show what helps and what hurts.`
    }
  }

  const givenBack = (losses * avgLoss) / (wins * avgWin)
  const winning = outOf100(facts.win_rate)
  const needed = outOf100(facts.break_even_win_rate)
  const ratio = avgLoss / avgWin
  const lossesBigger = ratio >= 1.05
  const winsBigger = ratio <= 0.95

  const size = lossesBigger
    ? `When you lose, you lose about ${times(ratio)} what you make when you win.`
    : winsBigger
      ? `When you win, you make about ${times(1 / ratio)} what you lose when you lose.`
      : 'Your wins and losses are about the same size.'
  const line = winning === needed
    ? `You win ${winning} out of 100 trades, which is almost exactly what you need to break even.`
    : `You win ${winning} out of 100 trades. At these sizes you need ${needed} to break even.`

  return {
    ready: true,
    headline: givenBack >= 1
      ? `For every ${money(1)} you win, you lose ${money(givenBack)}.`
      : `For every ${money(1)} you win, you give back ${money(givenBack)}.`,
    body: `${size} ${line}`,
    net: signed(facts.net_pnl),
    winning,
    needed
  }
}

function chaseHabit({ chase, trade_count: total }, { money, signed }) {
  const habit = { id: 'chase', question: 'Do you jump back in too fast after a loss?' }
  const count = chase.trade_count
  if (!count) {
    return total < MIN_TRADES
      ? { ...habit, status: 'unknown', answer: 'There are not enough trades in this period to say.' }
      : { ...habit, status: 'good', answer: 'No. We found no quick re-entries after a big loss.' }
  }
  const cost = chase.follow_up_pnl
  const lost = cost < 0
  return {
    ...habit,
    status: lost ? 'problem' : 'watch',
    answer: `Yes, on ${plural(chase.episodes.length, 'occasion')}. After a big loss you quickly made ${plural(count, 'more trade')}, and together they ${lost ? `lost another ${money(-cost)}` : cost > 0 ? `made ${money(cost)}` : 'broke even'}.`,
    figure: signed(cost),
    figureLabel: `from ${plural(count, 'trade')}`,
    cost,
    tip: lost
      ? `After a big loss, take a ${formatPause(chase.pause_minutes)} break. In the past, that would have kept you out of ${count === 1 ? 'this trade' : `all ${count} of these trades`}.`
      : 'It worked out this time. Before the next one, ask whether you would take the trade if you had not just lost.'
  }
}

function holdHabit({ hold, win_loss: facts }) {
  const habit = { id: 'hold', question: 'Do you hang on to losing trades too long?' }
  if (Math.min(facts.wins, facts.losses) < MIN_TRADES) {
    return { ...habit, status: 'unknown', answer: `We need at least ${MIN_TRADES} winning and ${MIN_TRADES} losing trades to compare.` }
  }
  const loser = duration(hold.loser_minutes)
  const winner = duration(hold.winner_minutes)
  const both = `A losing trade usually lasts ${loser}, a winning one ${winner}.`
  const caution = hold.strength === 'weak' ? ` ${CAUTION}` : ''
  if (hold.direction === 'higher') {
    return {
      ...habit, status: 'watch', answer: `Yes. ${both}${caution}`, loser, winner,
      tip: 'Before you buy, pick the price that would prove you wrong. Get out there, even if it stings.'
    }
  }
  return {
    ...habit, status: 'good', loser, winner,
    answer: hold.direction === 'lower' ? `No, you get out of losers sooner. ${both}${caution}` : `Not really. ${both} That is not a clear difference.`
  }
}

function afterWinsHabit({ after_wins: facts }, { signed }) {
  const habit = { id: 'after_wins', question: 'Do you get carried away after a few wins?' }
  if (Math.min(facts.trade_count, facts.other_count) < MIN_TRADES) {
    return { ...habit, status: 'unknown', answer: `You have not made enough trades right after ${facts.streak_length} wins in a row to compare.` }
  }
  const row = { ...habit, comparison: true }
  const total = signed(facts.net_pnl)
  const bigger = facts.direction === 'higher'
  const worse = facts.result.direction === 'lower'
  const behind = facts.net_pnl < 0 && facts.other_net_pnl > 0
  const size = bigger ? 'You bet bigger than usual then.' : 'Your trade size stays about the same.'
  if (!bigger && !worse && behind) {
    return { ...row, status: 'unknown', answer: `Not clearly. ${size} Results after ${facts.streak_length} wins in a row are too uneven to call it a habit.` }
  }
  if (!bigger && !worse) {
    return { ...row, status: 'good', answer: `No clear sign of it. ${size}` }
  }

  const weak = [bigger && facts.strength, worse && facts.result.strength].includes('weak')
  const result = worse
    ? `Trades made right after ${facts.streak_length} wins in a row do worse than the rest.${weak ? ` ${CAUTION}` : ''}`
    : `Those trades do about as well as the rest.${weak ? ` ${CAUTION}` : ''}`
  return {
    ...row,
    status: worse && facts.net_pnl < 0 ? 'problem' : 'watch',
    answer: `${bigger ? 'Yes.' : 'Not clearly.'} ${size} ${result}`,
    figure: total,
    figureLabel: `from ${plural(facts.trade_count, 'trade')}`,
    cost: worse ? facts.net_pnl : 0,
    tip: 'Decide your trade size before the day starts, and keep it the same whether you are winning or losing.'
  }
}

// Only trades checked against real prices count here. The best price after a
// sale is known only in hindsight, so this never claims money was lost.
function earlyExitHabit(missed, { money }) {
  const habit = { id: 'early', question: 'Do you sell your winners too soon?' }
  if (!missed) return { ...habit, status: 'unknown', answer: 'We could not check prices right now.' }
  const checked = Number(missed.tradesWithRealPriceData) || 0
  const trades = (missed.topMissedTrades || []).filter(trade => trade.hasRealPriceData)
  if (!checked) return { ...habit, status: 'unknown', answer: 'We have no price history for your recent winning trades.' }

  const total = trades.reduce((sum, trade) => sum + (Number(trade.potentialAdditionalProfit?.optimal) || 0), 0)
  const found = trades.length
    ? `The price kept moving your way after ${trades.length} of your last ${plural(checked, 'winner')} we could check. Selling at the very best moment would have added ${money(total)}.`
    : `The price did not go much further after your last ${plural(checked, 'winner')} we could check.`
  if (checked < 5) {
    return { ...habit, status: 'unknown', answer: `We could only check ${plural(checked, 'winner')}, which is too few to judge.`, trades }
  }
  const often = trades.length / checked >= 0.7
  return {
    ...habit, status: often ? 'watch' : 'good', answer: `${often ? 'Often.' : 'Not usually.'} ${found}`, trades,
    tip: often ? 'Nobody sells at the top. If this keeps happening, try selling part of the trade and letting the rest run.' : undefined
  }
}

const RANK = { problem: 0, watch: 1, good: 2, unknown: 3 }

export function habits(story, missed, format) {
  return [
    chaseHabit(story, format),
    holdHabit(story),
    afterWinsHabit(story, format),
    earlyExitHabit(missed, format)
  ].sort((a, b) => RANK[a.status] - RANK[b.status] || (a.cost || 0) - (b.cost || 0))
}

export function episodeSentence(episode, { money }) {
  const { first_loss_pnl: first, follow_up_pnl: after, follow_up_count: count } = episode
  const again = episode.symbols.length === 1
    ? `traded ${episode.symbols[0]} ${count === 1 ? 'again' : `${count} more times`}`
    : `made ${plural(count, 'more trade')}`
  const result = after < 0
    ? `${count === 1 ? 'That' : 'Those'} lost another ${money(-after)}.`
    : after > 0
      ? `${count === 1 ? 'That' : 'Those'} won back ${money(after)}.`
      : 'You ended up where you started.'
  return `You lost ${money(-first)}, then ${again} within ${duration(episode.minutes)}. ${result}`
}

export function formatPause(minutes) {
  return minutes % 60 === 0 ? `${minutes / 60}-hour` : `${minutes}-minute`
}
