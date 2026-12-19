// Match sample cleanup exactly. A user can tag a real trade "sample", and
// imported trades can have a NULL broker or tags. Only use static SQL aliases.
function realTradeSql(alias = '') {
  const prefix = alias ? `${alias}.` : '';
  return `(${prefix}broker = 'Sample' AND 'sample' = ANY(${prefix}tags)) IS NOT TRUE`;
}

const SAMPLE_DIARY_TITLE = 'Sample Journal Entry';
const SAMPLE_DIARY_CONTENT_START = 'This is an example journal entry to show you how the trading journal works.';

module.exports = { realTradeSql, SAMPLE_DIARY_TITLE, SAMPLE_DIARY_CONTENT_START };
