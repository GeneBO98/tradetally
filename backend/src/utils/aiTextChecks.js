// Checks on short AI-written text before a trader sees it. The model is told
// these rules too, but a prompt is a request, not a guarantee. Text that fails
// is dropped and the caller shows its own deterministic wording instead.

// Why the trader did something is not in the data.
const MOTIVE = /\b(revenge|tilt(?:ed|ing)?|emotion\w*|fear\w*|greed\w*|fomo|panic\w*|impuls\w*|frustrat\w*|anxi\w*|reckless\w*|undisciplined|overconfiden\w*|ego|psycholog\w*|desperat\w*|stubborn\w*|hope[ds]?|hoping|chas(?:e|ed|es|ing))\b/gi;
// Certainty a sample of past trades cannot give.
const CERTAIN = /\b(prove[sdn]?|guarantee[sd]?|definitely|certainly|undoubtedly|clearly|obviously|significant\w*|always|never|will (?:make|earn|improve|fix|stop))\b/gi;
// A pattern in past trades does not show that a change will help.
const PROMISE = /\b(improv\w*|enhanc\w*|boost\w*|optimi[sz]\w*|better (?:outcomes?|results?|performance)|correlat\w*|actionable)\b/gi;
// A pattern in past trades does not show what caused it.
const CAUSE = /\b(lead(?:s|ing)? to|led to|caus(?:e|es|ed|ing))\b/gi;
// Calls on where a price is heading, which no trade history supports.
const PREDICT = /\b(momentum|upside|downside|bullish|bearish|rall(?:y|ies|ying)|surg\w*|soar\w*|plung\w*|conviction)\b/gi;
// Talk about how a finding was graded, where the page already shows that.
const GRADING = /\b(strong|weak|findings?|insights?|statistic\w*|evidence)\b/gi;
// Amounts written as words slip past the digit check.
const AMOUNT_WORDS = /\b(twice|double[ds]?|triple[ds]?|half|halves|quarter|thirds?|majority|most|minority)\b/gi;

const wordsIn = (text, rule) => (String(text || '').match(rule) || []).map(w => w.toLowerCase());
const numbersIn = text => (String(text || '').match(/\d+(?:[.,]\d+)*/g) || []).map(n => n.replace(/,/g, ''));

/**
 * The text, tidied, or null when it breaks a rule. A word or number is
 * allowed when the facts the model was given contain it (a body that names
 * the "revenge-trading detector" may be quoted back).
 * @param {string} text - what the model wrote
 * @param {string} facts - everything the model was given for this text
 * @param {Object} [options] - { minLength, maxLength, grading } grading: also reject talk about the grading
 */
function checkedText(text, facts, { minLength = 20, maxLength = 320, grading = false } = {}) {
  if (typeof text !== 'string') return null;
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length < minLength || clean.length > maxLength) return null;
  const rules = [MOTIVE, CERTAIN, PROMISE, CAUSE, PREDICT, AMOUNT_WORDS, ...(grading ? [GRADING] : [])];
  for (const rule of rules) {
    const allowed = new Set(wordsIn(facts, rule));
    if (!wordsIn(clean, rule).every(word => allowed.has(word))) return null;
  }
  const numbers = new Set(numbersIn(facts));
  return numbersIn(clean).every(n => numbers.has(n)) ? clean : null;
}

module.exports = { checkedText, numbersIn };
