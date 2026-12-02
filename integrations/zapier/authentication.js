'use strict';

const { apiBase, appBase } = require('./lib/config');

// API key auth ("custom" in Zapier terms). TradeTally API keys start with
// tt_live_ and are created on the Profile page (Pro feature). The key needs
// read and write permission: the create action and the trigger subscriptions
// (POST/DELETE /api/v1/webhooks) need trades:write; the search needs read.
//
// OAuth2 is the better fit for a public listing, but TradeTally's OAuth
// server currently only issues OpenID scopes and /api/v1 does not accept
// OAuth access tokens. See README.md ("Switching to OAuth2").

// Any endpoint every Pro API key can read works as the connection test.
// There is no API-key-accessible "who am I" endpoint yet (/api/v1/users/profile
// is session-only), so the label is just the server host. Zapier asks that
// labels carry no sensitive data, so no part of the key is shown.
const test = async (z, bundle) => {
  const response = await z.request({
    url: `${apiBase(bundle)}/trades/recent`,
    params: { limit: 1 }
  });
  // A 200 that is not TradeTally's { data: [...] } (an HTML page when /api is
  // not routed to the backend) must not save a broken connection.
  const body = response.data;
  if (!body || typeof body !== 'object' || !Array.isArray(body.data)) {
    throw new z.errors.Error(
      `${apiBase(bundle)} did not answer like a TradeTally API. Check the Server URL (leave it blank for tradetally.io).`,
      'UnexpectedResponse',
      response.status
    );
  }
  return body;
};

const connectionLabel = (z, bundle) => new URL(appBase(bundle)).host;

module.exports = {
  type: 'custom',
  fields: [
    {
      key: 'api_key',
      label: 'API key',
      type: 'password',
      required: true,
      helpText:
        'Create a key on your [TradeTally Profile page](https://tradetally.io/profile) under **API keys** (requires TradeTally Pro). ' +
        'Give it **read and write** permission: triggers and Create Trade need write access. Keys start with `tt_live_`.'
    },
    {
      key: 'server_url',
      label: 'Server URL (self-hosted only)',
      type: 'string',
      required: false,
      isNoSecret: true,
      placeholder: 'https://tradetally.io',
      helpText:
        'Leave blank if you use tradetally.io. If you run your own TradeTally server, enter the https:// address you open it at. ' +
        'It must be reachable from the internet so Zapier can call it.'
    }
  ],
  test,
  connectionLabel
};
