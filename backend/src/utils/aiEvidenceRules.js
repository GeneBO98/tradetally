// How every AI prompt that interprets a trader's own results must treat
// evidence. The owner's rule (Dec 2026): no bold claims about a trader's
// habits without substantial evidence, or else word them as tentative.
// Code-stated findings are graded in code (see services/insightEvidence.js);
// this block is the matching instruction for free-form AI text.
const EVIDENCE_RULES = `EVIDENCE RULES (these apply to every claim about the trader's own results):
- State a pattern only together with the counts it rests on (trades, days or episodes). When a group has fewer than 10 trades or days, say it is too early to tell, or leave it out.
- Word a small or mixed result as tentative ("so far", "may"). When groups do not differ clearly, say that plainly instead of naming a winner.
- Describe what the trades show. Do not attribute emotions, motives or personality, such as fear, greed, revenge, tilt, FOMO or overconfidence as a state of mind. You may quote feelings the trader wrote in their own notes, as theirs.
- A pattern in past trades does not show its cause or that it will continue. Suggest what to check or test; do not promise that a change will improve results.
- Do not fill a section for its own sake. If the data supports nothing worth saying there, say so in one line.
- Use only numbers that appear in the supplied data.
- Avoid words that overstate a sample, such as significant, significantly, clearly, proves, always and never, and causal words such as causes or leads to.`;

module.exports = { EVIDENCE_RULES };
