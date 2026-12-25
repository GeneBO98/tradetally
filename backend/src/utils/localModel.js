const THINKING_ROOM = 4000;

/**
 * Options for a request with a short, fixed-format answer. A local thinking
 * model counts its thinking towards the token limit, so a limit sized for the
 * answer alone is used up before the answer starts. Other providers keep the
 * limit they were given.
 */
function withThinkingRoom(options, provider) {
  if (provider !== 'lmstudio') return options;
  return { ...options, maxTokens: Math.max(options.maxTokens || 0, THINKING_ROOM), reasoningEffort: 'low' };
}

module.exports = { withThinkingRoom };
