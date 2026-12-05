import { inject, computed } from 'vue'

const EMPTY = { byKey: {}, strengths: [], focusAreas: [], smallSample: false }

/**
 * Year Wrapped slides read the shared good/bad grading through this.
 * `verdict('profitFactor')` returns that metric's verdict (or null) and
 * `cardClass('profitFactor')` returns the matching card highlight class.
 */
export function useWrappedAssessment() {
  const assessment = inject('wrappedAssessment', computed(() => EMPTY))
  const verdict = key => assessment.value?.byKey?.[key] || null
  const cardClass = key => {
    const level = verdict(key)?.level
    return level && level !== 'neutral' ? `wr-verdict-${level}` : ''
  }
  const pick = (...keys) => keys.map(verdict).filter(Boolean)
  return { assessment, verdict, cardClass, pick }
}
