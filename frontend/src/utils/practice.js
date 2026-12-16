export const styles = {
  '': ['Any style', 'I wrote down what would invalidate my idea.'],
  scalper: ['Scalper', 'I checked the spread and fees before entering.'],
  day_trading: ['Day trader', 'I checked my session cutoff before each entry.'],
  swing: ['Swing trader', 'I reviewed event risk before holding overnight.'],
  position: ['Position trader', 'I checked whether my original thesis still holds.']
}

export const focuses = {
  plan: ['Build consistency', 'I wrote an entry reason before committing.', 'The planner', 'Which entries had a written reason?'],
  frequency: ['Avoid overtrading', 'I stayed within the trade limit I set before the session.', 'The selective trader', 'How did later trades compare with the first three?'],
  reset: ['Reset after a loss', 'I paused and checked my setup after a loss.', 'The reset specialist', 'Which entries followed a losing trade?'],
  exit: ['Review early exits', 'I compared my actual exit with my planned exit.', 'The exit reviewer', 'Where did my exits differ from the plan?'],
  protect: ['Keep gains in perspective', 'I respected the stopping rule I wrote before the session.', 'The boundary setter', 'Did I follow my stopping rule?'],
  review: ['Understand my results', 'I recorded one lesson from the session.', 'The investigator', 'Which results deserve a closer look?']
}

export function starter(style, focus) {
  const [label, check] = styles[style]
  const [goal, rule,, question] = focuses[focus]
  return { name: label + ' · ' + goal, description: question, timeframe: style,
    requireStopLoss: false, rules: [check, rule, 'I recorded my planned risk.', 'I documented the reason for my exit.'] }
}

export function progress(sessions, profile) {
  if (!profile) return { streak: 0, kept: 0, reviewed: 0 }
  const days = sessions.filter(s => s.day >= profile.started_on)
  const reviewed = days.filter(s => s.focus === profile.focus && typeof s.kept === 'boolean')
  let streak = 0
  for (const s of days.slice(days[0]?.kept == null ? 1 : 0)) {
    if (s.focus !== profile.focus || s.kept == null) break
    streak++
  }
  return { streak, reviewed: reviewed.length, kept: reviewed.filter(s => s.kept).length }
}
