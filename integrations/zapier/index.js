'use strict';

// TradeTally Zapier integration (Zapier Platform CLI, zapier-platform-core 19).
// Docs: https://docs.zapier.com/platform
//       https://github.com/zapier/zapier-platform/blob/main/packages/schema/docs/build/schema.md

const authentication = require('./authentication');
const middleware = require('./lib/middleware');
const { newTrade, tradeUpdated } = require('./triggers/tradeTriggers');
const { importCompleted, brokerSyncCompleted, priceAlertTriggered } = require('./triggers/eventTriggers');
const tradeList = require('./triggers/tradeList');
const createTrade = require('./creates/createTrade');
const findTrade = require('./searches/findTrade');

module.exports = {
  version: require('./package.json').version,
  platformVersion: require('zapier-platform-core').version,

  authentication,

  // Every perform handles blank inputs itself (Zapier check D028).
  flags: { cleanInputData: false },

  beforeRequest: [...middleware.befores],
  afterResponse: [...middleware.afters],

  triggers: {
    [newTrade.key]: newTrade,
    [tradeUpdated.key]: tradeUpdated,
    [importCompleted.key]: importCompleted,
    [brokerSyncCompleted.key]: brokerSyncCompleted,
    [priceAlertTriggered.key]: priceAlertTriggered,
    [tradeList.key]: tradeList
  },

  searches: {
    [findTrade.key]: findTrade
  },

  creates: {
    [createTrade.key]: createTrade
  },

  searchOrCreates: {}
};
