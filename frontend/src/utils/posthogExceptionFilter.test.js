import { describe, expect, it } from 'vitest'
import { filterPostHogException } from './posthogExceptionFilter'

const frame = (filename) => ({ filename, function: 'r', lineno: 161, colno: 163450, in_app: false })
const exceptionEvent = (...exceptions) => ({ event: '$exception', properties: { $exception_list: exceptions } })

describe('filterPostHogException', () => {
  it('drops an exception thrown entirely from a Safari extension', () => {
    // Shape of the Nov 24 2026 "Cannot call a class as a function" events.
    const event = exceptionEvent({
      type: 'TypeError',
      value: 'Cannot call a class as a function',
      stacktrace: { type: 'raw', frames: [frame('webkit-masked-url://hidden/'), frame('webkit-masked-url://hidden/')] }
    })
    expect(filterPostHogException(event)).toBeNull()
  })

  it('drops Chrome and Firefox extension exceptions', () => {
    expect(filterPostHogException(exceptionEvent({
      type: 'Error', value: 'x', stacktrace: { frames: [frame('chrome-extension://abc/content.js')] }
    }))).toBeNull()
    expect(filterPostHogException(exceptionEvent({
      type: 'Error', value: 'x', stacktrace: { frames: [frame('moz-extension://abc/content.js')] }
    }))).toBeNull()
  })

  it('keeps an exception whose stack passes through our bundle', () => {
    const event = exceptionEvent({
      type: 'TypeError',
      value: 'boom',
      stacktrace: { frames: [frame('webkit-masked-url://hidden/'), frame('https://tradetally.io/assets/index-abc.js')] }
    })
    expect(filterPostHogException(event)).toBe(event)
  })

  it('keeps exceptions with no frames, since nothing proves they are not ours', () => {
    const event = exceptionEvent({ type: 'CustomEvent', value: 'CustomEvent captured as exception with keys: isTrusted' })
    expect(filterPostHogException(event)).toBe(event)
  })

  it('drops the 401 that sends an expired session to login', () => {
    const event = exceptionEvent({
      type: 'AxiosError',
      value: 'Request failed with status code 401',
      stacktrace: { frames: [frame('https://tradetally.io/assets/api-abc.js')] }
    })
    expect(filterPostHogException(event)).toBeNull()
  })

  it('keeps other API failures', () => {
    const event = exceptionEvent({ type: 'AxiosError', value: 'Request failed with status code 500' })
    expect(filterPostHogException(event)).toBe(event)
  })

  it('keeps chunk-load failures so deploy problems stay visible', () => {
    const event = exceptionEvent({
      type: 'Error',
      value: 'Unable to preload CSS for https://tradetally.io/assets/HomeView-BCP1AIyG.css',
      stacktrace: { frames: [frame('https://tradetally.io/assets/index-abc.js')] }
    })
    expect(filterPostHogException(event)).toBe(event)
  })

  it('passes every non-exception event through untouched', () => {
    const event = { event: '$pageview', properties: {} }
    expect(filterPostHogException(event)).toBe(event)
  })
})
