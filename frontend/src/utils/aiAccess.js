// AI access decisions driven by the /ai/credits response, so the UI follows
// the server's tier rules instead of assuming "AI is Pro only". Some
// deployments give free accounts a monthly AI credit allowance.

/**
 * True when the account's tier gets no AI credits at all (the server reports
 * tier_restricted, or a zero allocation that is not unlimited). Running out of
 * credits for the month is not a tier restriction.
 */
export function isAITierRestricted(credits) {
  if (!credits) return false
  if (credits.tier_restricted === true) return true
  return credits.unlimited === false && credits.allocated === 0
}

/**
 * True when AI runs on a provider the user or the instance admin configured
 * (self-hosted, or a Pro account using its own key), rather than the managed
 * TradeTally provider.
 */
export function usesConfiguredAIProvider(credits) {
  return credits?.unlimited === true || credits?.own_provider === true
}
