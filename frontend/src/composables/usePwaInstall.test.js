import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { usePwaInstall, _resetPwaInstallForTests } from './usePwaInstall'

describe('usePwaInstall', () => {
  const originalMatchMedia = window.matchMedia

  beforeEach(() => {
    _resetPwaInstallForTests()
    window.matchMedia = vi.fn().mockReturnValue({ matches: false })
  })

  afterEach(() => {
    _resetPwaInstallForTests()
    window.matchMedia = originalMatchMedia
  })

  it('starts unavailable and becomes installable on beforeinstallprompt', () => {
    const { canInstall, isInstalled } = usePwaInstall()
    expect(canInstall.value).toBe(false)
    expect(isInstalled.value).toBe(false)

    const event = new Event('beforeinstallprompt')
    event.preventDefault = vi.fn()
    event.prompt = vi.fn()
    event.userChoice = Promise.resolve({ outcome: 'accepted' })

    window.dispatchEvent(event)

    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(canInstall.value).toBe(true)
  })

  it('prompts install and marks installed when accepted', async () => {
    const { canInstall, isInstalled, promptInstall } = usePwaInstall()

    const event = new Event('beforeinstallprompt')
    event.preventDefault = vi.fn()
    event.prompt = vi.fn().mockResolvedValue(undefined)
    event.userChoice = Promise.resolve({ outcome: 'accepted' })

    window.dispatchEvent(event)
    const result = await promptInstall()

    expect(event.prompt).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ outcome: 'accepted' })
    expect(canInstall.value).toBe(false)
    expect(isInstalled.value).toBe(true)
  })

  it('clears prompt and stays not installed when dismissed', async () => {
    const { canInstall, isInstalled, promptInstall } = usePwaInstall()

    const event = new Event('beforeinstallprompt')
    event.preventDefault = vi.fn()
    event.prompt = vi.fn().mockResolvedValue(undefined)
    event.userChoice = Promise.resolve({ outcome: 'dismissed' })

    window.dispatchEvent(event)
    const result = await promptInstall()

    expect(result).toEqual({ outcome: 'dismissed' })
    expect(canInstall.value).toBe(false)
    expect(isInstalled.value).toBe(false)
  })

  it('marks installed on appinstalled event', () => {
    const { canInstall, isInstalled } = usePwaInstall()

    const event = new Event('beforeinstallprompt')
    event.preventDefault = vi.fn()
    window.dispatchEvent(event)
    expect(canInstall.value).toBe(true)

    window.dispatchEvent(new Event('appinstalled'))
    expect(canInstall.value).toBe(false)
    expect(isInstalled.value).toBe(true)
  })

  it('detects standalone mode as already installed', () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: true })
    const { canInstall, isInstalled } = usePwaInstall()

    expect(isInstalled.value).toBe(true)
    expect(canInstall.value).toBe(false)
  })
})
