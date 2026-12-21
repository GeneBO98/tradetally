// Profit factor with winning trades and no losing ones has nothing to divide
// by. Analytics sends this value for it, and the web app shows it as infinity.
const NO_LOSS_PROFIT_FACTOR = 999.99;

function isNoLossProfitFactor(value) {
  // The leaderboard caps the same case at 999.
  return Number(value) >= 999;
}

// Profit factor for text (AI prompts, chat bots), where 999.99 would read as a
// measured result.
function profitFactorText(value) {
  if (value === null || value === undefined || value === '') return 'N/A';
  if (isNoLossProfitFactor(value)) return 'N/A (no losses)';
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(2) : String(value);
}

module.exports = { NO_LOSS_PROFIT_FACTOR, isNoLossProfitFactor, profitFactorText };
