const db = require('../config/database');
const { realTradeSql } = require('./sampleDataSql');

const simulated = 'COALESCE(t.is_simulated, false) = false';
const realTrades = `${realTradeSql('t')} AND ${simulated}`;

// Some installs predate the optional simulation flag. Only retry for that
// specific missing column, never for a failed sample or user predicate.
async function queryRealTrades(sql, values) {
  try {
    return await db.query(sql, values);
  } catch (error) {
    if (error.code !== '42703' || !error.message.includes('t.is_simulated')) throw error;
    const optionalFlag = "COALESCE((to_jsonb(t)->>'is_simulated')::boolean, false) = false";
    return db.query(sql.replaceAll(simulated, optionalFlag), values);
  }
}

module.exports = { notSimulated: simulated, realTrades, queryRealTrades };
