// Keep useful API details visible, including responses from older servers.
export function registrationErrorMessage(error) {
  const response = error.response
  const data = response?.data || {}
  const message = typeof data.error === 'string' ? data.error : data.error?.message

  if (response?.status === 429) {
    const seconds = Number(response.headers?.['retry-after'] || data.retryAfter)
    if (Number.isFinite(seconds) && seconds > 0) {
      const minutes = Math.ceil(seconds / 60)
      return `Too many sign-in or signup attempts. Please try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`
    }
    return data.message || 'Too many sign-in or signup attempts. Please wait a few minutes before trying again.'
  }

  if (!response) {
    return 'We couldn’t reach TradeTally. Check your internet connection and try again.'
  }
  if (response.status >= 500) {
    return 'TradeTally couldn’t complete your signup right now. Please try again in a few minutes.'
  }
  if (message === 'Email already registered') {
    return 'An account with this email already exists. Sign in or reset your password.'
  }
  if (message === 'Username already taken') {
    return 'This username is already taken. Choose a different username.'
  }

  const fields = data.fields || data.error?.details
  if (Array.isArray(fields) && fields.length) {
    return fields.map(field => {
      if (field.field === 'email') return 'Enter a valid email address, such as name@example.com.'
      if (field.field === 'password' && ['string.min', 'string.empty', 'any.required'].includes(field.type)) {
        return 'Your password must contain at least 8 characters.'
      }
      return field.message
    }).filter(Boolean).join(' ') || 'Check your signup details and try again.'
  }

  if (message && message !== 'Validation Error') return message
  return data.details || data.message || 'Check your email address and password, then try again.'
}
