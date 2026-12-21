const { deriveAction, hasGroupedShape, isOpeningFill } = require('./pnlEngine');
const { extractUnderlyingFromFuturesSymbol, resolveFuturesRoot } = require('../utils/futuresUtils');
const { normalizePositionQuantity, addQuantity } = require('../utils/tradeQuantity');

function normalizeBrokerName(name) {
  const normalized = (name || '').toLowerCase().trim();
  const brokerAliases = {
    tradeovate: 'tradovate',
    'trade ovate': 'tradovate',
    'sierra chart': 'sierrachart',
    sierra_chart: 'sierrachart',
    sierrachart: 'sierrachart',
    'charles schwab': 'schwab',
    'td ameritrade': 'tdameritrade',
    'trade station': 'tradestation',
    'e*trade': 'etrade',
    'tasty trade': 'tastytrade',
    fidelity: 'fidelity',
    thinkorswim: 'thinkorswim',
    tos: 'thinkorswim',
    'interactive brokers': 'ibkr',
    interactivebrokers: 'ibkr'
  };
  return brokerAliases[normalized] || normalized;
}

function buildBrokerFeeMap(rows = [], logger = null) {
  const brokerFeeMap = new Map();

  rows.forEach(row => {
    const brokerName = normalizeBrokerName(row.broker);
    const instrument = (row.instrument || '').toUpperCase();
    const settings = {
      commissionPerContract: parseFloat(row.commission_per_contract) || 0,
      commissionPerSide: parseFloat(row.commission_per_side) || 0,
      feesPerContract:
        (parseFloat(row.exchange_fee_per_contract) || 0) +
        (parseFloat(row.nfa_fee_per_contract) || 0) +
        (parseFloat(row.clearing_fee_per_contract) || 0) +
        (parseFloat(row.platform_fee_per_contract) || 0)
    };

    if (!brokerFeeMap.has(brokerName)) {
      brokerFeeMap.set(brokerName, { instruments: new Map(), default: null });
    }

    const brokerSettings = brokerFeeMap.get(brokerName);
    if (instrument === '') {
      brokerSettings.default = settings;
      logger?.logImport?.(`[BROKER FEES] Default for ${brokerName}: commission=$${settings.commissionPerContract.toFixed(4)}/contract + $${settings.commissionPerSide.toFixed(2)}/side, fees=$${settings.feesPerContract.toFixed(4)}/contract`);
    } else {
      brokerSettings.instruments.set(instrument, settings);
      logger?.logImport?.(`[BROKER FEES] ${instrument} for ${brokerName}: commission=$${settings.commissionPerContract.toFixed(4)}/contract + $${settings.commissionPerSide.toFixed(2)}/side, fees=$${settings.feesPerContract.toFixed(4)}/contract`);
    }
  });

  return brokerFeeMap;
}

function buildProfileFeeMaps(rows = [], logger = null) {
  const profileMaps = new Map();

  rows.forEach(row => {
    const profileId = row.profile_id || row.fee_profile_id;
    if (!profileId) return;
    if (!profileMaps.has(profileId)) profileMaps.set(profileId, []);
    profileMaps.get(profileId).push(row);
  });

  for (const [profileId, profileRows] of profileMaps) {
    profileMaps.set(profileId, buildBrokerFeeMap(profileRows, logger));
  }

  return profileMaps;
}

function getBrokerLookupNames(broker, trades = []) {
  const normalizedBroker = normalizeBrokerName(broker);
  const brokersToLookup = normalizedBroker === 'auto'
    ? [...new Set(trades.map(t => normalizeBrokerName(t.broker)).filter(Boolean))]
    : [normalizedBroker];

  const expandedBrokersToLookup = [...new Set([
    ...brokersToLookup,
    ...(brokersToLookup.includes('tradovate') ? ['tradeovate'] : [])
  ])];

  return { brokersToLookup, expandedBrokersToLookup };
}

// Contract roots a fee row may be saved under, e.g. "ENQZ6" -> ENQ, NQ.
function futuresRootsOf(symbol) {
  return [extractUnderlyingFromFuturesSymbol(symbol), resolveFuturesRoot(symbol)].filter(Boolean);
}

/**
 * Contracts bought and sold, counted from the fills. A position that is only
 * partly closed has paid for its exits too, and its quantity alone says nothing
 * about them. Returns null when the trade carries no readable fills.
 */
function countContracts(trade) {
  const raw = trade.executions || trade.executionData;
  const executions = Array.isArray(raw) ? raw.filter(Boolean) : [];
  if (executions.length === 0) return null;
  const side = String(trade.side || 'long').toLowerCase();
  const grouped = hasGroupedShape(executions);
  let entered = 0;
  let exited = 0;
  for (const execution of executions) {
    const quantity = Math.abs(normalizePositionQuantity(execution.quantity));
    if (!(quantity > 0)) return null;
    if (grouped) {
      entered = addQuantity(entered, quantity);
      if ((execution.exitPrice ?? execution.exit_price) != null) exited = addQuantity(exited, quantity);
    } else if (isOpeningFill(deriveAction(execution, side), side)) {
      entered = addQuantity(entered, quantity);
    } else {
      exited = addQuantity(exited, quantity);
    }
  }
  return entered > 0 ? { entered, exited } : null;
}

const executionCost = execution => Math.abs(Number(execution.commission) || 0) + Math.abs(Number(execution.fees) || 0);

/**
 * Fills added to a stored position arrive without costs while the stored fills
 * kept theirs. Charge only the new ones.
 */
function chargeNewFills(trade, { commissionPerContract, commissionPerSide, feesPerContract }) {
  const side = String(trade.side || 'long').toLowerCase();
  const opens = execution => isOpeningFill(deriveAction(execution, side), side);
  const charged_sides = new Set(trade.executions.filter(executionCost).map(opens));
  let commission = 0;
  let fees = 0;
  trade.executions = trade.executions.map(execution => {
    if (executionCost(execution)) return execution;
    const quantity = Math.abs(normalizePositionQuantity(execution.quantity));
    const first_on_side = !charged_sides.has(opens(execution));
    charged_sides.add(opens(execution));
    const charged = {
      ...execution,
      commission: commissionPerContract * quantity + (first_on_side ? commissionPerSide : 0),
      fees: feesPerContract * quantity
    };
    commission += charged.commission;
    fees += charged.fees;
    return charged;
  });
  trade.executionData = trade.executions;
  trade.commission = (Number(trade.commission) || 0) + commission;
  trade.fees = (Number(trade.fees) || 0) + fees;
  if (trade.pnl != null) trade.pnl -= commission + fees;
  return trade;
}

function resolveFeeSettings(symbol, brokerSettings, logger = null) {
  const feeSettingsMap = brokerSettings.instruments;
  const defaultFeeSettings = brokerSettings.default;
  let feeSettings = feeSettingsMap.get(symbol);

  if (!feeSettings) {
    const baseSymbol = futuresRootsOf(symbol).find(root => feeSettingsMap.has(root));
    if (baseSymbol) {
      feeSettings = feeSettingsMap.get(baseSymbol);
      logger?.logImport?.(`[BROKER FEES] Matched ${symbol} to base symbol ${baseSymbol}`);
    }
  }

  if (!feeSettings) {
    feeSettings = defaultFeeSettings;
    if (feeSettings) {
      logger?.logImport?.(`[BROKER FEES] Using broker default for ${symbol}`);
    }
  }

  return feeSettings;
}

function getMatchType(symbol, feeSettingsMap) {
  if (feeSettingsMap.has(symbol)) {
    return 'exact-symbol';
  }

  const baseSymbol = futuresRootsOf(symbol).find(root => feeSettingsMap.has(root));
  if (baseSymbol) {
    return `base-symbol (${baseSymbol})`;
  }

  return 'broker-default';
}

function hasNonZeroCost(value) {
  return value !== undefined && value !== null && Number(value) !== 0;
}

function applyBrokerFeeSettingsToTrades({
  trades = [],
  broker = '',
  feeRows = [],
  feeProfileRows = [],
  feeProfileAssignments = [],
  feeSummary = null,
  logger = null
}) {
  const normalizedBroker = normalizeBrokerName(broker);
  const getEffectiveBroker = (trade) => {
    if (normalizedBroker === 'auto' && trade.broker) {
      return normalizeBrokerName(trade.broker);
    }
    return normalizedBroker;
  };

  const brokerFeeMap = buildBrokerFeeMap(feeRows, logger);
  const profileFeeMaps = buildProfileFeeMaps(feeProfileRows, logger);
  const profileAssignments = new Map(
    feeProfileAssignments
      .filter(assignment => assignment?.account_identifier)
      .map(assignment => [String(assignment.account_identifier), assignment])
  );

  const recordUnknownFee = (trade, assignment, effectiveBroker, symbol) => {
    // A file-provided cost is retained even without a configured fee profile.
    // Do not describe that trade as having unknown/zero imported costs.
    if (!feeSummary || hasNonZeroCost(trade.commission) || hasNonZeroCost(trade.fees)) return;
    const accountIdentifier = trade.accountIdentifier || trade.account_identifier || '__no_account__';
    const key = String(accountIdentifier);
    if (!feeSummary.unknownAccounts) feeSummary.unknownAccounts = new Map();
    const current = feeSummary.unknownAccounts.get(key) || {
      account_identifier: accountIdentifier === '__no_account__' ? null : accountIdentifier,
      fee_profile_name: assignment?.fee_profile_name || null,
      broker: effectiveBroker,
      trade_count: 0
    };
    current.trade_count++;
    feeSummary.unknownAccounts.set(key, current);
    logger?.logImport?.(`[BROKER FEES] Fees unknown for ${accountIdentifier === '__no_account__' ? 'trades without an account' : `account ${accountIdentifier}`} (broker: ${effectiveBroker}, symbol: ${symbol}). Imported with zero configured fees.`);
  };

  return trades.map(trade => {
    const hasCommission = hasNonZeroCost(trade.commission);
    const hasFees = hasNonZeroCost(trade.fees);

    const isContinuation = Boolean(trade.isExistingPosition || trade.existingTradeId) &&
      Array.isArray(trade.executions) && !hasGroupedShape(trade.executions) &&
      trade.executions.some(executionCost) && !trade.executions.every(executionCost);
    if (!isContinuation && hasCommission && hasFees) {
      return trade;
    }

    const symbol = (trade.symbol || '').toUpperCase();
    const quantity = Number(trade.quantity || trade.totalQuantity || 1);
    const effectiveBroker = getEffectiveBroker(trade);
    const accountIdentifier = trade.accountIdentifier || trade.account_identifier;
    const assignment = accountIdentifier ? profileAssignments.get(String(accountIdentifier)) : null;
    const profileMap = assignment?.fee_profile_id ? profileFeeMaps.get(assignment.fee_profile_id) : null;

    // An assigned profile is authoritative, including an empty or zero-fee
    // profile. Only accounts without a profile use legacy broker settings.
    if (assignment?.is_zero_fee === true) {
      if (feeSummary?.knownZeroAccounts) {
        feeSummary.knownZeroAccounts.add(String(accountIdentifier));
      }
      return trade;
    }

    const brokerSettings = assignment
      ? profileMap?.get(effectiveBroker)
      : brokerFeeMap.get(effectiveBroker);

    if (!brokerSettings) {
      recordUnknownFee(trade, assignment, effectiveBroker, symbol);
      logger?.logImport?.(`[BROKER FEES] No fee settings found for broker '${effectiveBroker}' (symbol: ${symbol}). Available brokers: ${[...brokerFeeMap.keys()].join(', ')}`);
      return trade;
    }

    const feeSettings = resolveFeeSettings(symbol, brokerSettings, logger);
    if (!feeSettings) {
      recordUnknownFee(trade, assignment, effectiveBroker, symbol);
      logger?.logImport?.(`[BROKER FEES] No fee settings found for ${symbol} (broker: ${effectiveBroker}). No instrument match and no broker default configured.`);
      return trade;
    }

    const { commissionPerContract, commissionPerSide, feesPerContract } = feeSettings;
    if (isContinuation) return chargeNewFills(trade, feeSettings);

    const isRoundTrip = (trade.exitPrice ?? trade.exit_price) != null;
    const { entered, exited } = countContracts(trade) || { entered: quantity, exited: isRoundTrip ? quantity : 0 };
    const entryCommission = (commissionPerContract * entered) + commissionPerSide;
    const exitCommission = exited > 0 ? (commissionPerContract * exited) + commissionPerSide : 0;
    const totalCommission = entryCommission + exitCommission;
    const totalFees = feesPerContract * (entered + exited);
    const appliedCommission = hasCommission ? 0 : totalCommission;
    const appliedFees = hasFees ? 0 : totalFees;

    if (!hasCommission) {
      trade.entryCommission = entryCommission;
      trade.exitCommission = exitCommission;
      trade.commission = totalCommission;
    }

    if (!hasFees) {
      trade.fees = totalFees;
    }

    if (isRoundTrip && trade.pnl !== undefined && trade.pnl !== null && (appliedCommission || appliedFees)) {
      trade.pnl = trade.pnl - appliedCommission - appliedFees;
    }

    const matchType = getMatchType(symbol, brokerSettings.instruments);
    const totalCost = appliedCommission + appliedFees;
    logger?.logImport?.(`[BROKER FEES] Applied to ${symbol} (${quantity} contracts): commission=$${appliedCommission.toFixed(2)}, fees=$${appliedFees.toFixed(2)}, total=$${totalCost.toFixed(2)} [${matchType}]`);

    return trade;
  });
}

module.exports = {
  applyBrokerFeeSettingsToTrades,
  buildBrokerFeeMap,
  buildProfileFeeMaps,
  getBrokerLookupNames,
  normalizeBrokerName
};
