// Account reporting is opt-out. Managed accounts with include_in_reports =
// false stay in the database and can be requested explicitly for history, but
// do not affect default lists, metrics, charts or report emails. Unmanaged and
// unsorted trades remain part of the default population.
//
// Returns a SQL predicate (no leading AND) over the trades table alias, or
// over unqualified columns when alias is ''.
function reportingAccountSql(alias = 't') {
  const p = alias ? `${alias}.` : '';
  return `NOT EXISTS (
        SELECT 1
        FROM user_accounts reporting_account
        WHERE reporting_account.user_id = ${p}user_id
          AND reporting_account.account_identifier IS NOT NULL
          AND reporting_account.account_identifier != ''
          AND reporting_account.account_identifier = ${p}account_identifier
          AND reporting_account.include_in_reports = false
      )`;
}

module.exports = { reportingAccountSql };
