function tradeMultiplierSql(alias) {
  // Only interpolate constants defined by the local futures contract registry.
  const { futuresPointValues } = require('./futuresUtils');
  const cases = Object.entries(futuresPointValues())
    .map(([root, value]) => `WHEN '${root}' THEN ${value}`).join(' ');
  const symbol = `REGEXP_REPLACE(UPPER(${alias}.symbol), '^(F[.][A-Z]{2,}[.]|[A-Z_]+:)?/?', '')`;
  const contract = `SUBSTRING(${symbol} FROM '^([A-Z0-9]{1,4})[FGHJKMNQUVXZ][0-9]{1,4}$')`;
  const root = `COALESCE(NULLIF(UPPER(TRIM(${alias}.underlying_asset)), ''), ${contract},
    SUBSTRING(${symbol} FROM '^([A-Z0-9]{1,4})[0-9]!$'), ${symbol})`;
  return `CASE
    WHEN LOWER(COALESCE(${alias}.instrument_type, 'stock')) = 'option'
      THEN CASE WHEN ${alias}.contract_size > 0 THEN ${alias}.contract_size ELSE 100 END
    WHEN LOWER(${alias}.instrument_type) IN ('future', 'futures')
      OR (COALESCE(${alias}.instrument_type, 'stock') = 'stock' AND ${contract} IS NOT NULL)
      THEN CASE WHEN ${alias}.point_value > 0 THEN ${alias}.point_value
                ELSE CASE ${root} ${cases} ELSE NULL END END
    ELSE 1
  END`;
}

module.exports = tradeMultiplierSql;
