/**
 * Daily housekeeping for MCP OAuth clients. Not registered anywhere by this
 * module: the scheduler owner wires it up, e.g. once a day:
 *
 *   const { runMcpOAuthMaintenance } = require('../services/mcp/mcpMaintenance');
 *   cron.schedule('17 4 * * *', () => runMcpOAuthMaintenance());
 *
 * Never throws; failures are logged and the next run retries.
 */
const oauth2Service = require('../oauth2.service');
const { cleanupStaleSelfRegisteredClients } = require('../oauthClientRegistration.service');

const STALE_CLIENT_DAYS = 30;

async function runMcpOAuthMaintenance({ staleDays = STALE_CLIENT_DAYS } = {}) {
  const summary = { expiredTokensCleaned: false, staleClientsRemoved: 0 };
  try {
    await oauth2Service.cleanupExpired();
    summary.expiredTokensCleaned = true;
  } catch (error) {
    console.error('[MCP] Expired OAuth token cleanup failed:', error.message);
  }
  try {
    summary.staleClientsRemoved = await cleanupStaleSelfRegisteredClients(staleDays);
  } catch (error) {
    console.error('[MCP] Stale OAuth client cleanup failed:', error.message);
  }
  console.log(`[MCP] OAuth maintenance done: removed ${summary.staleClientsRemoved} stale self-registered clients`);
  return summary;
}

module.exports = { runMcpOAuthMaintenance };
