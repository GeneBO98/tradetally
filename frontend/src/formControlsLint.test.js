// Form-control guard. Kept apart from designLint.test.js so the hosted build,
// which skips that file, still runs these rules over its own views.
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = join(__dirname)
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.(vue|js)$/.test(name) && !/\.test\.js$/.test(name)) out.push(full)
  }
  return out
}
const sources = walk(ROOT).map(f => ({ path: relative(ROOT, f), text: readFileSync(f, 'utf8') }))
const files = sources.filter(f => f.path.endsWith('.vue'))
const offenders = pred => files.filter(pred).map(f => f.path)

describe('themed form controls', () => {
  it('uses BaseSelect instead of a native <select>', () => {
    // A native select opens an OS-drawn list that ignores the theme. Use
    // components/common/BaseSelect.vue (auto-width + size="sm" for compact pickers).
    expect(offenders(f => /<select\b/.test(f.text.replace(/<script\b[\s\S]*?<\/script>/g, '')))).toEqual([])
  })

  it('uses BaseDatePicker and BaseTimePicker instead of native date and time inputs', () => {
    // Native date and time inputs open a browser-drawn calendar or clock that
    // ignores the theme. components/common/BaseDatePicker.vue and
    // BaseTimePicker.vue keep the same YYYY-MM-DD and HH:MM values.
    const bad = offenders(f => /<input\b[^>]*?(?::type|\btype)="'?(?:date|time)'?"/s.test(f.text))
    expect(bad).toEqual([])
  })

  it('leaves checkbox and radio colours to the shared base styles', () => {
    // main.css draws every checkbox and radio. Per-control accent or text
    // colours, or hiding the native box, would fork that look.
    const bad = offenders(f => [...f.text.matchAll(/<input\b[^>]*?type="(?:checkbox|radio)"[^>]*?>/gs)].some(m => {
      const cls = m[0].match(/(?<![:@])class="([^"]*)"/)?.[1] || ''
      return !/\bsr-only\b/.test(cls) && /\b(?:accent-|appearance-)/.test(cls)
    }))
    expect(bad).toEqual([])
  })

  it('uses the shared modal instead of browser alert, confirm or prompt', () => {
    // Browser dialogs ignore the theme and block the page. useNotification()
    // has showError for failures, askConfirmation for yes/no and askText for
    // a typed answer.
    const re = /(?<![.\w$])(?:window\.)?(?:alert|confirm|prompt)\(/
    expect(sources.filter(f => re.test(f.text)).map(f => f.path)).toEqual([])
  })
})
