// Environment for the user-facing chat bots. Read at call time so tests and a
// restart-free env change behave the same, and so each platform is dark on its
// own when any of its variables is missing.

const TELEGRAM_SECRET_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
const DISCORD_PUBLIC_KEY_PATTERN = /^[0-9a-f]{64}$/i;

function telegramConfig() {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const username = (process.env.TELEGRAM_BOT_USERNAME || '').trim().replace(/^@/, '');
  const secret = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
  const enabled = Boolean(token && username && TELEGRAM_SECRET_PATTERN.test(secret));
  return { enabled, token, username, secret };
}

function discordConfig() {
  const applicationId = (process.env.DISCORD_BOT_APPLICATION_ID || '').trim();
  const publicKey = (process.env.DISCORD_BOT_PUBLIC_KEY || '').trim();
  const token = (process.env.DISCORD_BOT_TOKEN || '').trim();
  const enabled = Boolean(/^\d+$/.test(applicationId) && DISCORD_PUBLIC_KEY_PATTERN.test(publicKey) && token);
  return { enabled, applicationId, publicKey, token };
}

function platformConfig(platform) {
  if (platform === 'telegram') return telegramConfig();
  if (platform === 'discord') return discordConfig();
  return { enabled: false };
}

function isPlatformEnabled(platform) {
  return platformConfig(platform).enabled;
}

function anyEnabled() {
  return telegramConfig().enabled || discordConfig().enabled;
}

function appUrl() {
  return (process.env.FRONTEND_URL || 'https://tradetally.io').replace(/\/+$/, '');
}

const PLATFORMS = Object.freeze(['telegram', 'discord']);

module.exports = {
  PLATFORMS,
  telegramConfig,
  discordConfig,
  platformConfig,
  isPlatformEnabled,
  anyEnabled,
  appUrl
};
