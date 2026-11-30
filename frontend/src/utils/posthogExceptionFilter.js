// Browser extensions run inside the page and their failures reach the same
// window-level handlers as ours. Safari masks their frames as
// webkit-masked-url://hidden; Chrome and Firefox keep the extension scheme.
export const EXTENSION_FRAME = /webkit-masked-url:\/\/|(?:chrome|moz|safari-web|safari)-extension:\/\//i

const SESSION_EXPIRED = /^Request failed with status code 401$/

function isExtensionException(exception) {
  const files = (exception?.stacktrace?.frames || [])
    .map((frame) => frame?.filename)
    .filter(Boolean)
  return files.length > 0 && files.every((file) => EXTENSION_FRAME.test(file))
}

function isExpiredSession(exception) {
  return exception?.type === 'AxiosError' && SESSION_EXPIRED.test(exception?.value || '')
}

// PostHog before_send hook. Drops only exceptions with positive evidence that
// they are not ours to fix: every frame comes from a browser extension, or the
// API answered 401 (the response interceptor already sends the user to login).
// Nov 2026: one Safari extension filed four error-tracking issues, rejecting
// every 60 seconds, and an expired 7-day session filed a fifth.
export function filterPostHogException(event) {
  if (event?.event !== '$exception') return event
  const exceptions = event.properties?.$exception_list || []
  if (exceptions.length === 0) return event
  if (exceptions.every(isExtensionException)) return null
  if (exceptions.some(isExpiredSession)) return null
  return event
}
