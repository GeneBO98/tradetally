<template>
  <div class="min-h-full flex flex-col items-center justify-center text-white px-6 py-12">
    <div class="w-full max-w-2xl mx-auto text-center space-y-8 wr-stagger">
      <div class="space-y-2">
        <p class="text-xs uppercase tracking-wider font-semibold text-primary-400">
          Process &amp; Discipline
        </p>
        <h2 class="text-2xl sm:text-3xl font-bold text-white">
          How you built your edge
        </h2>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 text-left wr-cascade">
        <!-- Journaling Consistency -->
        <div v-if="discipline.diaryEntries > 0" :class="cardClass('journaling')" class="wr-card rounded-xl p-5 space-y-1.5">
          <div class="text-xs uppercase tracking-wider text-white/55">Journal Entries</div>
          <VerdictBadge :verdict="verdict('journaling')" />
          <div class="text-3xl font-black text-white tabular-nums">
            <AnimatedNumber :value="discipline.diaryEntries" :delay="500" />
          </div>
          <div class="text-xs text-white/55 tabular-nums">
            across {{ discipline.daysJournaled }} days logged
          </div>
        </div>

        <!-- Plan Adherence -->
        <div v-if="discipline.planFollowedRate !== null && discipline.planFollowedRate !== undefined" :class="cardClass('planFollowed')" class="wr-card rounded-xl p-5 space-y-1.5">
          <div class="text-xs uppercase tracking-wider text-white/55">Plan Followed</div>
          <VerdictBadge :verdict="verdict('planFollowed')" />
          <div class="text-3xl font-black text-primary-400 tabular-nums">
            <AnimatedNumber :value="Number(discipline.planFollowedRate) || 0" :decimals="1" :delay="550" :format="v => formatPercent(v, { digits: 1 })" />
          </div>
          <div class="text-xs text-white/55 tabular-nums">
            {{ discipline.planFollowedCount }} of {{ discipline.planTrackedCount }} reviewed sessions
          </div>
        </div>

        <!-- Stop Loss Discipline -->
        <div v-if="discipline.stopLossUsagePercent > 0" :class="cardClass('stopLoss')" class="wr-card rounded-xl p-5 space-y-1.5">
          <div class="text-xs uppercase tracking-wider text-white/55">Stop-Loss Usage</div>
          <VerdictBadge :verdict="verdict('stopLoss')" />
          <div class="text-3xl font-black text-white tabular-nums">
            <AnimatedNumber :value="Number(discipline.stopLossUsagePercent) || 0" :decimals="1" :delay="600" :format="v => formatPercent(v, { digits: 1 })" />
          </div>
          <div class="text-xs text-white/55">of trades had a defined stop</div>
        </div>

        <!-- Achievements Earned -->
        <div v-if="discipline.achievementsEarned > 0" class="wr-card rounded-xl p-5 space-y-1.5">
          <div class="text-xs uppercase tracking-wider text-white/55">Achievements Unlocked</div>
          <div class="text-3xl font-black text-primary-400 tabular-nums">
            <AnimatedNumber :value="discipline.achievementsEarned" :delay="650" />
          </div>
          <div v-if="discipline.recentAchievements?.length" class="text-xs text-white/55 truncate">
            {{ discipline.recentAchievements.slice(0, 2).join(', ') }}
          </div>
        </div>
      </div>

      <!-- Setup Quality Grade Distribution -->
      <div
        v-if="grades.gradedTrades > 0"
        class="wr-card rounded-xl p-5 text-left space-y-3"
        :class="cardClass('qualityGrades')"
      >
        <div class="flex items-center justify-between">
          <span class="text-xs uppercase tracking-wider font-semibold text-white/55">
            Setup Quality Grades
          </span>
          <VerdictBadge :verdict="verdict('qualityGrades')" />
          <span v-if="grades.topGradeRate !== null" class="text-xs font-semibold text-primary-400 tabular-nums">
            {{ formatPercent(grades.topGradeRate, { digits: 1 }) }} A/B setups
          </span>
        </div>

        <div class="grid grid-cols-5 gap-2 text-center wr-cascade">
          <div
            v-for="letter in ['A', 'B', 'C', 'D', 'F']"
            :key="letter"
            class="rounded-lg bg-white/5 border border-white/10 py-3 px-2"
          >
            <div
              class="text-sm font-bold"
              :class="gradeColorClass(letter)"
            >
              {{ letter }}
            </div>
            <div class="text-lg font-bold text-white tabular-nums mt-1">
              {{ grades[letter] || 0 }}
            </div>
          </div>
        </div>
      </div>

      <InsightCallout :verdicts="pick('stopLoss', 'qualityGrades', 'planFollowed', 'journaling')" :max="2" />
    </div>
  </div>
</template>

<script setup>
import VerdictBadge from '../fx/VerdictBadge.vue'
import InsightCallout from '../fx/InsightCallout.vue'
import { useWrappedAssessment } from '@/composables/useWrappedAssessment'
import AnimatedNumber from '../fx/AnimatedNumber.vue'
import { computed } from 'vue'
import { formatPercent } from '@/utils/formatters'

const { verdict, cardClass, pick } = useWrappedAssessment()

const props = defineProps({
  data: {
    type: Object,
    required: true
  }
})

const discipline = computed(() => props.data.discipline || {})
const grades = computed(() => discipline.value.qualityGrades || { A: 0, B: 0, C: 0, D: 0, F: 0, gradedTrades: 0, topGradeRate: null })

function gradeColorClass(letter) {
  if (letter === 'A' || letter === 'B') return 'text-primary-400'
  if (letter === 'C') return 'text-white/70'
  return 'text-yellow-400'
}
</script>
