function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function pagination(query, default_limit = 50) {
  const limit = positiveInteger(query.limit, default_limit);
  const page = positiveInteger(query.page, 1);
  const offset = (page - 1) * limit;
  return Number.isSafeInteger(offset) ? { page, limit, offset } : { page: 1, limit, offset: 0 };
}

module.exports = pagination;
