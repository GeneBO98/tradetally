#!/usr/bin/env node

// Register the TradeTally Discord bot's global slash commands. Uses the bulk
// overwrite endpoint, so it is idempotent: re-running replaces the command
// list with the current definitions (unchanged commands do not count toward
// Discord's daily create limit).
//
// Usage:
//   node scripts/discord-register-commands.js            # register
//   node scripts/discord-register-commands.js --print    # print JSON only
//
// Env: DISCORD_BOT_APPLICATION_ID, DISCORD_BOT_PUBLIC_KEY, DISCORD_BOT_TOKEN.
// Docs: https://docs.discord.com/developers/interactions/application-commands
//       (PUT /applications/{application.id}/commands)

require('dotenv').config();
const { discordConfig } = require('../src/services/chatBots/config');
const discord = require('../src/services/chatBots/discord');

async function main() {
  const definitions = discord.commandDefinitions();
  if (process.argv.includes('--print')) {
    console.log(JSON.stringify(definitions, null, 2));
    return;
  }
  const cfg = discordConfig();
  if (!cfg.enabled) {
    console.error('Discord bot is not configured. Set DISCORD_BOT_APPLICATION_ID, DISCORD_BOT_PUBLIC_KEY and DISCORD_BOT_TOKEN.');
    process.exit(1);
  }
  const registered = await discord.rest(`/applications/${cfg.applicationId}/commands`, { method: 'PUT', body: definitions });
  console.log(`Registered ${registered.length} global commands: ${registered.map(c => `/${c.name}`).join(', ')}`);
  console.log(`User install link: ${discord.installUrl()}`);
}

main().then(() => process.exit(0)).catch((error) => {
  console.error('Failed:', error.message);
  process.exit(1);
});
