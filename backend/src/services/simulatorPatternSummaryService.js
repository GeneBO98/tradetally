const crypto = require('crypto');
const AnalyticsCache = require('./analyticsCache');
const { instructionsForPrompt } = require('../utils/aiAnalysisInstructions');

// An AI-written reading of the simulator's supported patterns. Code decides
// which patterns are supported and how strongly (simulatorFindings.js); the
// model only puts them into words and suggests what to test. Its reply is
// checked before anyone sees it: no number that is not in the finding, no
// guessed motive and no certainty. Weak findings get the caution from code,
// not from the model.

const VERSION = 1;
const CREDIT_ACTION = 'SIMULATOR_SUMMARY';
const CACHE_DAYS = 30;
const CAUTION = 'The evidence for this is limited, so it could be chance.';
const MAX_SENTENCE = 320;

// Why the trader did something is not in the data, so these never pass.
const MOTIVE = /\b(revenge|tilt(?:ed|ing)?|emotion\w*|fear\w*|greed\w*|fomo|panic\w*|impuls\w*|frustrat\w*|anxi\w*|reckless\w*|undisciplined|overconfiden\w*|ego|psycholog\w*|desperat\w*|stubborn\w*|hope[ds]?|hoping|chas(?:e|ed|es|ing))\b/i;
const CERTAIN = /\b(prove[sdn]?|guarantee[sd]?|definitely|certainly|undoubtedly|clearly|obviously|significant\w*|always|never|will (?:make|earn|improve|fix|stop))\b/i;
// A pattern in past trades does not show that a change will help.
const PROMISE = /\b(improv\w*|enhanc\w*|boost\w*|optimi[sz]\w*|better (?:outcomes?|results?|performance)|correlat\w*|actionable)\b/i;
// The grading belongs to the page, not to the prose.
const META = /\b(strong|weak|findings?|insights?|statistic\w*|evidence)\b/i;

const SYSTEM = `You explain patterns in a trader's own results. Each finding below already passed a statistical check and is marked strong or weak. For each finding write:
- "reading": one sentence saying what the finding shows, in plain words.
- "tip": one sentence with something specific the trader can check or test, based on that finding's "next_step". When it names a rule or table on the page, point the trader to it by name and say what it will show.

Rules:
- Describe what the trades show. Do not say or imply why the trader did it. No feelings, motives or personality.
- A pattern in past trades does not show its cause or that it will continue. Do not say a change will improve results.
- For a weak finding, write the tip as something to watch or test, not something to change now.
- Keep each finding's measure: a median stays a median, a total stays a total and an average stays an average. Say only what the named rule or table does, as its next_step describes it.
- Use only numbers that appear in the findings, copied exactly as written. In a reading or tip, use only that finding's own numbers. Add no other numbers, percentages or amounts.
- Do not mention statistics, significance, evidence, the words strong, weak, finding or insight, or these rules. Name the patterns themselves instead.
- Do not copy next_step word for word. Write the tip in your own words.
- Do not use these words: significant, significantly, clearly, obviously, always, never, proves, definitely, improve, enhance, better results.
- Plain text, no markdown, no line breaks inside a sentence. At most 300 characters per sentence.
- Address the trader as "you".

Return only JSON in this shape, with the findings in the same order: {"findings": [{"key": "<key>", "reading": "...", "tip": "..."}]}`;

function buildPrompt(findings, instructions = '') {
  const input = findings.map(({ key, strength, statement, next_step }) => ({
    key, strength, finding: statement, ...(next_step && { next_step })
  }));
  return `Findings:\n${JSON.stringify(input, null, 2)}\n${instructionsForPrompt(instructions)}\nRespond with the JSON now.`;
}

function findingsKey(findings, instructions = '') {
  const facts = findings.map(({ key, strength, statement, next_step }) => [key, strength, statement, next_step || '']);
  return crypto.createHash('sha256').update(JSON.stringify([VERSION, facts, instructions || ''])).digest('hex').slice(0, 32);
}
const cacheKey = key => `simulator_pattern_summary:${key}`;

const numbersIn = text => (String(text).match(/\d+(?:[.,]\d+)*/g) || []).map(n => n.replace(/,/g, ''));
// Amounts written as words slip past the digit check, so they must come from the facts too.
const AMOUNT_WORDS = /\b(twice|double[ds]?|triple[ds]?|half|halves|quarter|thirds?|majority|most|minority)\b/gi;
const amountWordsIn = text => (String(text).match(AMOUNT_WORDS) || []).map(w => w.toLowerCase());

// Text the model wrote, or null when it breaks a rule: a number that is not
// in the facts it was given, a guessed motive, or certainty.
function usable(sentence, facts) {
  if (typeof sentence !== 'string') return null;
  const text = sentence.replace(/\s+/g, ' ').trim();
  if (text.length < 20 || text.length > MAX_SENTENCE) return null;
  if ([MOTIVE, CERTAIN, PROMISE, META].some(rule => rule.test(text))) return null;
  const allowed = new Set(numbersIn(facts));
  if (!numbersIn(text).every(n => allowed.has(n))) return null;
  const words = new Set(amountWordsIn(facts));
  return amountWordsIn(text).every(w => words.has(w)) ? text : null;
}

function readJson(response) {
  const text = String(response || '');
  for (const pattern of [/\{[\s\S]*\}/, /\[[\s\S]*\]/]) {
    try {
      const match = text.match(pattern);
      if (match) return JSON.parse(match[0]);
    } catch {
      // Try the next shape.
    }
  }
  return null;
}

/**
 * Keep only what survives the checks. A finding whose text fails is dropped;
 * the simulator page still shows its own sentence for it. Strong findings
 * come first, so the list reads in order of how much the trades support it.
 *
 * There is deliberately no paragraph tying the findings together. In
 * testing it was the part most likely to claim a cause or promise a result,
 * and the fewest of its drafts passed these checks.
 */
function parseSummary(response, findings) {
  const parsed = readJson(response);
  const list = Array.isArray(parsed) ? parsed : parsed?.findings;
  if (!Array.isArray(list)) return [];
  const byKey = new Map(list.filter(item => item && typeof item.key === 'string').map(item => [item.key, item]));
  const items = [];
  const ordered = [...findings.filter(f => f.strength === 'strong'), ...findings.filter(f => f.strength !== 'strong')];
  for (const finding of ordered) {
    const item = byKey.get(finding.key);
    const facts = `${finding.statement} ${finding.next_step || ''}`;
    const reading = item && usable(item.reading, facts);
    const tip = item && usable(item.tip, facts);
    if (!reading || !tip) continue;
    items.push({
      key: finding.key, title: finding.title, strength: finding.strength, reading, tip,
      caution: finding.strength === 'weak' ? CAUTION : null
    });
  }
  return items;
}

function summaryError(code, status, message) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}

// Settings and price for this user, or the reason AI cannot run for them.
async function access(userId) {
  const AISessionService = require('./aiSessionService');
  let aiSettings;
  try {
    aiSettings = await AISessionService.getAISettings(userId);
  } catch {
    return { reason: 'no_provider' };
  }
  const cost = AISessionService.creditCost(CREDIT_ACTION, aiSettings);
  try {
    const creditCheck = await AISessionService.checkCredits(userId, cost, 'Insufficient AI credits');
    // With billing off (self-hosted) credits are unlimited, so there is no price to show.
    return { aiSettings, cost: creditCheck?.unlimited ? 0 : cost, creditCheck };
  } catch (error) {
    return { aiSettings, cost, reason: /Pro subscription/i.test(error.message || '') ? 'pro' : 'credits', message: error.message };
  }
}

class SimulatorPatternSummaryService {
  /**
   * What the simulator page needs to offer the summary: how many patterns
   * qualify, whether AI can run, what it costs and any saved summary. Never
   * calls a model.
   */
  static async status(userId, findings) {
    if (!findings.length) return { key: null, findings: 0, available: false, reason: 'no_findings', cost: 0, items: null };
    const { aiSettings, cost = 0, reason = null } = await access(userId);
    const key = findingsKey(findings, aiSettings?.ai_analysis_instructions);
    const saved = aiSettings ? await AnalyticsCache.get(userId, cacheKey(key)) : null;
    return { key, findings: findings.length, available: !reason, reason, cost, items: saved?.items || null };
  }

  /**
   * Write the summary, or return the saved one for the same findings. Credits
   * are deducted only after a reply passes the checks.
   */
  static async generate(userId, findings) {
    if (!findings.length) {
      throw summaryError('NO_FINDINGS', 422, 'No pattern in these trades stands apart from chance yet, so there is nothing to summarize.');
    }
    const { aiSettings, cost, creditCheck, reason, message } = await access(userId);
    if (reason === 'no_provider') throw summaryError('AI_UNAVAILABLE', 503, 'AI is not set up. Configure a provider in Settings.');

    // The key ties a summary to the exact findings it was written from, so the
    // page can tell when a reply belongs to filters it has since left.
    const key = findingsKey(findings, aiSettings.ai_analysis_instructions);
    const saved = await AnalyticsCache.get(userId, cacheKey(key));
    if (saved?.items?.length) {
      return { key, items: saved.items, cached: true, credits_used: 0, credits_remaining: creditCheck?.remaining ?? null };
    }
    if (reason === 'pro') throw summaryError('PRO_REQUIRED', 403, 'The AI summary requires a Pro subscription');
    if (reason) throw summaryError('INSUFFICIENT_CREDITS', 402, message || 'Insufficient AI credits');

    const AISessionService = require('./aiSessionService');
    const AIProvider = require('../utils/aiProvider');
    let response;
    try {
      // A short, fixed-format job like CSV column matching: use the cheaper
      // classifier model when one is configured, so a flat price covers it.
      const settings = AISessionService.buildClassifierSettings(aiSettings);
      response = await AIProvider.generateResponse(buildPrompt(findings, aiSettings.ai_analysis_instructions), settings, {
        system: SYSTEM, maxTokens: 300 * findings.length + 300, temperature: 0.2
      });
    } catch (error) {
      console.warn('[SIMULATOR_SUMMARY] AI request failed:', error.message);
      throw summaryError('AI_UNAVAILABLE', 503, 'The AI summary is temporarily unavailable.');
    }

    const items = parseSummary(response, findings);
    if (!items.length) {
      // Nothing passed the checks, so nothing is shown and nothing is charged.
      throw summaryError('NO_SUMMARY', 422, 'AI could not write a summary that matched your numbers. Nothing was charged.');
    }

    let charge = { remaining: creditCheck?.remaining ?? null };
    try {
      charge = await AISessionService.chargeCredits(userId, cost, creditCheck);
    } catch (error) {
      console.warn('[SIMULATOR_SUMMARY] AI credit deduction failed:', error.message);
    }
    await AnalyticsCache.set(userId, cacheKey(key), { items }, CACHE_DAYS * 24 * 60);
    return { key, items, cached: false, credits_used: cost, credits_remaining: charge?.remaining ?? null };
  }
}

module.exports = SimulatorPatternSummaryService;
module.exports.CAUTION = CAUTION;
module.exports.CREDIT_ACTION = CREDIT_ACTION;
module.exports.SYSTEM = SYSTEM;
module.exports.buildPrompt = buildPrompt;
module.exports.findingsKey = findingsKey;
module.exports.parseSummary = parseSummary;
