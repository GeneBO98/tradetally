<template>
  <div class="content-wrapper py-8">
    <!-- Header -->
    <div class="mb-8">
      <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 class="heading-page">Trading Journal</h1>
          <p class="mt-1 text-sm text-gray-600 dark:text-gray-400">
            Track your daily market thoughts, trading plans, and reflections
          </p>
        </div>
        
        <div class="mt-4 sm:mt-0 flex flex-col sm:flex-row items-stretch sm:items-center gap-3 w-full sm:w-auto">
          <!-- View Toggle -->
          <div class="overflow-x-auto -mx-2 px-2 sm:mx-0 sm:px-0">
            <div class="flex bg-gray-100 dark:bg-gray-700 rounded-lg p-1 min-w-max">
              <button class="btn-link"
                @click="currentView = 'list'"
                :class="[ 'px-4 py-2 text-sm font-medium rounded-md transition-colors whitespace-nowrap flex items-center', currentView === 'list' ? 'bg-white dark:bg-gray-800 text-gray-900 dark:text-white shadow-sm' : 'text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300' ]"
              >
                <ListBulletIcon class="w-4 h-4 mr-1" />
                List
              </button>
              <button class="btn-link"
                @click="currentView = 'calendar'"
                :class="[ 'px-4 py-2 text-sm font-medium rounded-md transition-colors whitespace-nowrap flex items-center', currentView === 'calendar' ? 'bg-white dark:bg-gray-800 text-gray-900 dark:text-white shadow-sm' : 'text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300' ]"
              >
                <CalendarDaysIcon class="w-4 h-4 mr-1" />
                Calendar
              </button>
              <button class="btn-link"
                @click="currentView = 'templates'"
                :class="[ 'px-4 py-2 text-sm font-medium rounded-md transition-colors whitespace-nowrap flex items-center', currentView === 'templates' ? 'bg-white dark:bg-gray-800 text-gray-900 dark:text-white shadow-sm' : 'text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300' ]"
              >
                <DocumentTextIcon class="w-4 h-4 mr-1" />
                Templates
              </button>
              <button class="btn-link"
                @click="currentView = 'analysis'"
                :class="[ 'px-4 py-2 text-sm font-medium rounded-md transition-colors whitespace-nowrap flex items-center', currentView === 'analysis' ? 'bg-white dark:bg-gray-800 text-gray-900 dark:text-white shadow-sm' : 'text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300' ]"
              >
                <SparklesIcon class="w-4 h-4 mr-1" />
                AI Analysis
                <span
                  v-if="showProLock"
                  class="badge ml-1.5 bg-primary-100 text-primary-700 dark:bg-primary-900/30 dark:text-primary-300"
                >Pro</span>
              </button>
            </div>
          </div>

          <!-- Quick Session Wrap-Up Button -->
          <button
            type="button"
            class="btn-secondary flex-shrink-0"
            @click="showSessionWrapUp = true"
          >
            Wrap up today
          </button>

          <!-- Create Entry Button -->
          <router-link
            to="/diary/new"
            class="btn-primary flex-shrink-0"
          >
            <PlusIcon class="w-4 h-4 mr-2" />
            New Entry
          </router-link>
        </div>
      </div>
    </div>

    <!-- Guided onboarding: step 3 of tour -->
    <OnboardingCard
      v-if="authStore.onboardingStep === 3"
      :step="3"
      :total-steps="5"
      :next-step="4"
      title="Trading Journal"
      description="Track your daily market outlook, key levels, and lessons learned. Build the habit that separates consistent traders."
      cta-label="Next: Accounts"
      cta-route="accounts"
    />

    <!-- Filters -->
    <div class="card mb-6 p-4">
      <div class="flex flex-col sm:flex-row gap-4">
        <!-- Entry Type Filter -->
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
            Type
          </label>
          <div class="text-sm">
            <BaseSelect
              v-model="filters.entryType"
              placeholder="All Types"
              :options="[
                { value: 'diary', label: 'Diary' },
                { value: 'playbook', label: 'Playbook' }
              ]"
            />
          </div>
        </div>

        <!-- Market Bias Filter -->
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
            Market Bias
          </label>
          <div class="text-sm">
            <BaseSelect
              v-model="filters.marketBias"
              placeholder="All Bias"
              :options="[
                { value: 'bullish', label: 'Bullish' },
                { value: 'bearish', label: 'Bearish' },
                { value: 'neutral', label: 'Neutral' }
              ]"
            />
          </div>
        </div>

        <!-- Date Range Filter -->
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Period</label>
          <BaseSelect v-model="selected_date_preset" :options="[{ value: 'custom', label: 'Custom Range' }, ...monthPresetOptions]" @change="applyFilters" />
        </div>
        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
            Start Date
          </label>
          <input
            type="date"
            v-model="filters.startDate"
            @input="selected_date_preset = 'custom'"
            @change="selected_date_preset = 'custom'"
            class="input input-sm"
          />
        </div>

        <div>
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
            End Date
          </label>
          <input
            type="date"
            v-model="filters.endDate"
            @input="selected_date_preset = 'custom'"
            @change="selected_date_preset = 'custom'"
            class="input input-sm"
          />
        </div>

        <!-- Search -->
        <div class="flex-1">
          <label class="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
            Search
          </label>
          <div class="relative">
            <input
              type="text"
              v-model="searchQuery"
              @input="debounceSearch"
              @focus="showTagSuggestions = searchQuery.includes('#')"
              @blur="hideTagSuggestions"
              placeholder="Search entries or #tag..."
              class="input input-sm pl-10"
            />
            <MagnifyingGlassIcon class="w-4 h-4 text-gray-400 absolute left-3 top-1/2 transform -translate-y-1/2" />

            <!-- Tag Suggestions Dropdown -->
            <div
              v-if="showTagSuggestions && filteredTags.length > 0"
              class="dropdown-menu absolute z-50 top-full mt-1 w-full max-h-48 overflow-y-auto"
            >
              <button
                v-for="tag in filteredTags"
                :key="tag"
                @mousedown.prevent="selectTag(tag)"
                class="w-full text-left px-3 py-2 text-sm hover:bg-gray-100 dark:hover:bg-gray-700 text-gray-900 dark:text-white"
              >
                #{{ tag }}
              </button>
            </div>
          </div>
        </div>

        <!-- Clear Filters -->
        <div class="flex items-end">
          <button
            @click="clearFilters"
            class="btn-secondary"
          >
            Clear
          </button>
        </div>
      </div>
    </div>

    <!-- Content Area -->
    <div class="min-h-96 relative">
      <!-- Subtle refresh indicator: filter changes refetch without unmounting
           content, so scroll position is preserved (see CLAUDE.md pattern) -->
      <div v-if="loading && !initialLoading" class="absolute top-0 right-0 z-10">
        <div class="flex items-center space-x-2 bg-white/90 dark:bg-gray-800/90 backdrop-blur-sm px-3 py-1.5 rounded-full shadow-sm border border-gray-200 dark:border-gray-700">
          <div class="spinner spinner-xs"></div>
          <span class="text-xs text-gray-600 dark:text-gray-400">Updating...</span>
        </div>
      </div>

      <!-- Loading State (initial load only) -->
      <div v-if="initialLoading" class="flex justify-center py-12">
        <div class="spinner spinner-lg"></div>
      </div>

      <!-- Error State -->
      <div v-else-if="error" class="text-center py-12">
        <ExclamationTriangleIcon class="w-12 h-12 text-red-600 dark:text-red-400 mx-auto mb-4" />
        <p class="text-red-600 dark:text-red-400">{{ error }}</p>
        <button @click="loadEntries" class="btn-primary mt-4">Try Again</button>
      </div>

      <!-- Content -->
      <div v-else>
        <!-- General Notes Section (shown in all views) -->
        <GeneralNotes v-if="currentView === 'list'" class="mb-6" />

        <!-- List View -->
        <div v-if="currentView === 'list'" class="space-y-4">
        <!-- Entry Cards -->
        <div
          v-for="entry in entries"
          :key="entry.id"
          :style="getDateCardStyle(entry.entry_date)"
          class="date-group-card p-6 rounded-lg shadow-sm border hover:shadow-md transition-all"
        >
          <div class="flex items-start justify-between mb-4">
            <div class="flex-1">
              <div class="flex items-center space-x-3 mb-2">
                <span class="text-sm font-medium text-gray-900 dark:text-white">
                  {{ formatDate(entry.entry_date) }}
                </span>

                <span
                  v-if="getEntryCountForDate(entry.entry_date) > 1"
                  class="text-xs font-medium text-gray-500 dark:text-gray-400"
                >
                  {{ getEntryCountForDate(entry.entry_date) }} entries this day
                </span>
                
                <span
                  :class="[ 'px-2 py-1 text-xs font-medium rounded-full', entry.entry_type === 'diary' ? 'bg-primary-100 dark:bg-primary-900/20 text-primary-800 dark:text-primary-400' : 'bg-primary-100 dark:bg-primary-900/20 text-primary-800 dark:text-primary-400' ]"
                >
                  {{ entry.entry_type === 'diary' ? 'Diary' : 'Playbook' }}
                </span>
                
                <span
                  v-if="entry.market_bias"
                  :class="marketBiasClasses(entry.market_bias)"
                  class="badge"
                >
                  {{ entry.market_bias.charAt(0).toUpperCase() + entry.market_bias.slice(1) }}
                </span>
              </div>
              
              <h3
                v-if="entry.title"
                class="heading-card mb-2"
              >
                {{ entry.title }}
              </h3>
            </div>
            
            <div class="flex items-center space-x-2 ml-4">
              <router-link
                :to="`/diary/${entry.id}/edit`"
                class="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
                aria-label="Edit entry"
                title="Edit entry"
              >
                <PencilIcon class="w-4 h-4" />
              </router-link>
              
              <button
                @click="confirmDelete(entry)"
                class="text-gray-400 hover:text-red-600 dark:hover:text-red-400"
                aria-label="Delete entry"
                title="Delete entry"
              >
                <TrashIcon class="w-4 h-4" />
              </button>
            </div>
          </div>

          <!-- Content (split into cards if appended) -->
          <div v-if="entry.content" class="mb-4">
            <div
              v-for="(contentPart, idx) in splitContent(entry.content)"
              :key="idx"
              :class="[ 'text-sm text-gray-700 dark:text-gray-300 prose prose-sm max-w-none dark:prose-invert', splitContent(entry.content).length > 1 ? 'bg-gray-50 dark:bg-gray-700/30 p-4 rounded-lg mb-3 last:mb-0' : '' ]"
              v-html="previewHtml(contentPart, CONTENT_PREVIEW_LENGTH, entry)"
            ></div>
          </div>

          <div v-if="entry.key_levels && entry.key_levels.length > 0" class="mb-3">
            <span class="text-xs font-medium text-yellow-600 dark:text-yellow-400">Key Levels:</span>
            <div class="text-sm text-gray-600 dark:text-gray-400 mt-1" v-html="previewHtml(entry.key_levels, SIDE_PREVIEW_LENGTH, entry)"></div>
          </div>

          <div v-if="entry.lessons_learned && entry.lessons_learned.trim()" class="mb-3">
            <span class="text-xs font-medium text-green-700 dark:text-green-400">Lessons Learned:</span>
            <div class="text-sm text-gray-700 dark:text-gray-300 mt-1" v-html="previewHtml(entry.lessons_learned, SIDE_PREVIEW_LENGTH, entry)"></div>
          </div>

          <button
            v-if="entryIsTruncatable(entry)"
            type="button"
            class="text-sm text-primary-700 hover:text-primary-900 dark:text-primary-400 dark:hover:text-primary-300 mb-3"
            :aria-expanded="isEntryExpanded(entry)"
            @click="toggleEntryExpanded(entry)"
          >
            {{ isEntryExpanded(entry) ? 'Show less' : 'Show more' }}
          </button>
          
          <div v-if="entry.watchlist && entry.watchlist.length > 0" class="mb-3">
            <span class="text-xs font-medium text-primary-700 dark:text-primary-400 mr-2">Watchlist:</span>
            <div class="inline-flex flex-wrap gap-1">
              <WatchlistSymbol
                v-for="(symbol, index) in entry.watchlist.slice(0, 5)"
                :key="symbol"
                :symbol="symbol"
                @added-to-watchlist="handleWatchlistAdded"
                @alert-created="handleAlertCreated"
              />
              <span
                v-if="entry.watchlist.length > 5"
                class="text-xs text-gray-500 dark:text-gray-400 px-2"
              >
                +{{ entry.watchlist.length - 5 }} more
              </span>
            </div>
          </div>

          <div v-if="entry.linked_trades && entry.linked_trades.length > 0" class="mb-3">
            <span class="text-xs font-medium text-primary-700 dark:text-primary-400 mr-2">Linked Trades:</span>
            <LinkedTradesList :trade-ids="entry.linked_trades" />
          </div>

          <div v-if="entry.tags && entry.tags.length > 0" class="flex flex-wrap gap-2 mb-3">
            <span
              v-for="tag in entry.tags.slice(0, 3)"
              :key="tag"
              class="badge-neutral"
            >
              #{{ tag }}
            </span>
            <span
              v-if="entry.tags.length > 3"
              class="text-xs text-gray-500 dark:text-gray-400"
            >
              +{{ entry.tags.length - 3 }} more tags
            </span>
          </div>

          <!-- Attachments Preview -->
          <div v-if="entry.attachments && entry.attachments.length > 0" class="flex flex-wrap gap-2">
            <div
              v-for="attachment in entry.attachments.slice(0, 4)"
              :key="attachment.id"
              class="w-16 h-16 rounded-lg overflow-hidden bg-gray-100 dark:bg-gray-700 cursor-pointer hover:opacity-80 transition-opacity"
              @click.stop="openImagePreview(attachment)"
            >
              <img
                :src="getImageUrl(attachment)"
                :alt="attachment.file_name"
                class="w-full h-full object-cover"
              />
            </div>
            <div
              v-if="entry.attachments.length > 4"
              class="w-16 h-16 rounded-lg bg-gray-200 dark:bg-gray-600 flex items-center justify-center text-sm text-gray-600 dark:text-gray-300 font-medium"
            >
              +{{ entry.attachments.length - 4 }}
            </div>
          </div>
        </div>

        <!-- No Entries State -->
        <div v-if="!loading && entries.length === 0" class="text-center py-12">
          <BookOpenIcon class="w-16 h-16 text-gray-400 mx-auto mb-4" />
          <h3 class="heading-card mb-2">No journal entries found</h3>
          <p class="text-gray-500 dark:text-gray-400 mb-6">
            {{ hasActiveFilters ? 'Try adjusting your filters or' : '' }}
            Start documenting your trading journey with your first entry.
          </p>
          <router-link to="/diary/new" class="btn-primary">
            <PlusIcon class="w-4 h-4 mr-2" />
            Create Your First Entry
          </router-link>
        </div>
        </div>

        <!-- Calendar View -->
        <div v-else-if="currentView === 'calendar'" class="card card-body">
        <!-- Calendar Header -->
        <div class="flex justify-between items-center mb-6">
          <h2 class="heading-section">
            {{ format(calendarDate, 'MMMM yyyy') }}
          </h2>
          <div class="flex items-center space-x-2">
            <button
              @click="changeMonth(-1)"
              class="btn-icon p-2"
            >
              <ChevronLeftIcon class="w-5 h-5" />
            </button>
            <button
              @click="goToToday"
              class="btn-secondary btn-sm"
            >
              Today
            </button>
            <button
              @click="changeMonth(1)"
              class="btn-icon p-2"
            >
              <ChevronRightIcon class="w-5 h-5" />
            </button>
          </div>
        </div>

        <!-- Calendar Grid -->
        <div class="grid grid-cols-7 gap-1">
          <!-- Day Headers -->
          <div
            v-for="day in dayHeaders"
            :key="day"
            class="p-3 text-center text-sm font-medium text-gray-500 dark:text-gray-400"
          >
            {{ day }}
          </div>

          <!-- Calendar Days -->
          <div
            v-for="day in calendarDays"
            :key="`${day.date.getMonth()}-${day.date.getDate()}`"
            class="relative min-h-[100px] p-2 border border-gray-200 dark:border-gray-600"
            :class="{ 'bg-gray-50 dark:bg-gray-700': !day.isCurrentMonth, 'bg-primary-50 dark:bg-primary-900': day.isToday, 'cursor-pointer hover:bg-gray-100 dark:hover:bg-gray-700': day.isCurrentMonth }"
            @click="selectDate(day.date)"
          >
            <!-- Day Number -->
            <div
              class="text-sm font-medium mb-1"
              :class="{ 'text-gray-400': !day.isCurrentMonth, 'text-primary-700 dark:text-primary-400': day.isToday, 'text-gray-900 dark:text-white': day.isCurrentMonth && !day.isToday }"
            >
              {{ day.date.getDate() }}
            </div>

            <!-- Diary Entries -->
            <div v-if="day.entries.length > 0" class="space-y-1">
              <div
                v-for="entry in day.entries.slice(0, 2)"
                :key="entry.id"
                class="text-xs p-1 rounded cursor-pointer"
                :class="getEntryDisplayClass(entry)"
                @click.stop="goToEntry(entry)"
                :title="getEntryTooltip(entry)"
              >
                <component :is="getEntryIcon(entry)" class="w-3 h-3 inline mr-1" />
                <span class="font-medium">{{ getEntryDisplayText(entry) }}</span>
                <div v-if="entry.market_bias" class="text-xs opacity-75">
                  {{ entry.market_bias }} bias
                </div>
              </div>
              <div
                v-if="day.entries.length > 2"
                class="text-xs text-gray-500 dark:text-gray-400 cursor-pointer hover:text-gray-700 dark:hover:text-gray-300"
                @click.stop="showDayEntries(day.date)"
              >
                +{{ day.entries.length - 2 }} more entries
              </div>
            </div>
          </div>
        </div>

        <!-- Empty State for Calendar -->
        <div v-if="entries.length === 0" class="text-center py-12">
          <BookOpenIcon class="w-16 h-16 text-gray-400 mx-auto mb-4" />
          <h3 class="heading-card mb-2">No Diary Entries</h3>
          <p class="text-gray-500 dark:text-gray-400 mb-4">
            Create your first entry to see it on the calendar.
          </p>
          <router-link
            to="/diary/new"
            class="btn-primary"
          >
            <PlusIcon class="w-4 h-4 mr-2" />
            Create Your First Entry
          </router-link>
        </div>
        </div>

        <!-- Templates View -->
        <div v-else-if="currentView === 'templates'">
          <TemplateManager @apply-template="handleApplyTemplate" />
        </div>

        <!-- AI Analysis View -->
        <div v-else-if="currentView === 'analysis'">
          <DiaryAnalysis v-if="isProUser" />
          <ProUpgradePrompt
            v-else-if="showProLock"
            variant="card"
            description="Let AI analyze your journal entries to surface recurring patterns, emotional triggers, and areas to improve."
          />
        </div>
      </div>
    </div>

    <!-- Pagination -->
    <div v-if="entries.length > 0 && pagination.pages > 1" class="mt-8 flex justify-center">
      <nav class="flex items-center space-x-2">
        <button
          @click="changePage(pagination.page - 1)"
          :disabled="pagination.page <= 1"
          class="btn-secondary"
        >
          Previous
        </button>
        
        <span class="px-4 py-2 text-sm text-gray-700 dark:text-gray-300">
          Page {{ pagination.page }} of {{ pagination.pages }}
        </span>
        
        <button
          @click="changePage(pagination.page + 1)"
          :disabled="pagination.page >= pagination.pages"
          class="btn-secondary"
        >
          Next
        </button>
      </nav>
    </div>

    <!-- Delete Confirmation Modal -->
    <div
      v-if="showDeleteModal"
      class="modal-overlay flex items-center justify-center"
      @click="showDeleteModal = false"
    >
      <div role="dialog" aria-modal="true"
        class="modal-panel p-6 max-w-md w-full mx-4"
        @click.stop
      >
        <h3 class="modal-title mb-4">Delete Entry</h3>
        <p class="text-sm text-gray-600 dark:text-gray-400 mb-6">
          Are you sure you want to delete this journal entry? This action cannot be undone.
        </p>
        <div class="modal-footer">
          <button
            @click="showDeleteModal = false"
            class="btn-secondary"
          >
            Cancel
          </button>
          <button
            @click="deleteEntry"
            :disabled="deleting"
            class="btn-danger"
          >
            {{ deleting ? 'Deleting...' : 'Delete' }}
          </button>
        </div>
      </div>
    </div>

    <!-- Image Preview Modal -->
    <div
      v-if="previewImage"
      class="modal-overlay flex items-center justify-center"
      @click="previewImage = null"
    >
      <div class="relative max-w-4xl max-h-[90vh] p-4">
        <button
          @click="previewImage = null"
          class="absolute top-2 right-2 bg-white dark:bg-gray-800 rounded-full p-2 shadow-lg hover:bg-gray-100 dark:hover:bg-gray-700 z-10"
        >
          <svg class="w-6 h-6 text-gray-600 dark:text-gray-400" fill="currentColor" viewBox="0 0 20 20">
            <path fill-rule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clip-rule="evenodd" />
          </svg>
        </button>
        <img
          :src="getImageUrl(previewImage)"
          :alt="previewImage.file_name"
          class="max-w-full max-h-[85vh] object-contain rounded-lg"
          @click.stop
        />
      </div>
    </div>

    <SessionWrapUpModal v-model="showSessionWrapUp" @saved="loadEntries" />
  </div>
</template>

<script setup>
import { resolveDatePreset, monthPresetOptions } from '@/utils/datePresets'
import { ref, computed, onMounted, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useAuthStore } from '@/stores/auth'
import { useDiaryStore } from '@/stores/diary'
import { useUiPreferencesStore } from '@/stores/uiPreferences'
import { format, parseISO, startOfMonth, endOfMonth, eachDayOfInterval, isSameDay, isToday, addMonths, subMonths, startOfWeek, endOfWeek } from 'date-fns'
import { formatTradeDate } from '@/utils/date'
import { debounce } from '@/utils/debounce'
import { parseMarkdown, truncateHtml as truncateHtmlUtil } from '@/utils/markdown'
import DiaryAnalysis from '@/components/diary/DiaryAnalysis.vue'
import ProUpgradePrompt from '@/components/ProUpgradePrompt.vue'
import { useProAccess } from '@/composables/useProAccess'
import GeneralNotes from '@/components/diary/GeneralNotes.vue'
import TemplateManager from '@/components/diary/TemplateManager.vue'
import SessionWrapUpModal from '@/components/diary/SessionWrapUpModal.vue'
import LinkedTradesList from '@/components/diary/LinkedTradesList.vue'
import WatchlistSymbol from '@/components/diary/WatchlistSymbol.vue'
import OnboardingCard from '@/components/onboarding/OnboardingCard.vue'
import BaseSelect from '@/components/common/BaseSelect.vue'
import {
  PlusIcon,
  PencilIcon,
  TrashIcon,
  BookOpenIcon,
  CalendarDaysIcon,
  ListBulletIcon,
  MagnifyingGlassIcon,
  ExclamationTriangleIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  SparklesIcon,
  DocumentTextIcon
} from '@heroicons/vue/24/outline'

const authStore = useAuthStore()
const { isProUser, showProLock } = useProAccess()
const diaryStore = useDiaryStore()
const uiPreferencesStore = useUiPreferencesStore()
const router = useRouter()

// Component state - load saved view from localStorage
const savedView = localStorage.getItem('diaryView')
const currentView = ref(authStore.onboardingStep === 3 ? 'list' : savedView || 'list')
const showSessionWrapUp = ref(false)
const savedSearchQuery = localStorage.getItem('diarySearchQuery')
const searchQuery = ref(savedSearchQuery || '')
const showDeleteModal = ref(false)
const entryToDelete = ref(null)
const deleting = ref(false)
const showTagSuggestions = ref(false)
const allTags = ref([])
const previewImage = ref(null)

// Calendar state
const calendarDate = ref(new Date())

// Filters - load from localStorage
const savedFilters = localStorage.getItem('diaryFilters')
const filters = ref(savedFilters ? JSON.parse(savedFilters) : {
  entryType: '',
  marketBias: '',
  startDate: '',
  endDate: ''
})

// Computed properties
const entries = computed(() => diaryStore.entries)
const loading = computed(() => diaryStore.loading)
const error = computed(() => diaryStore.error)
// Full-page spinner only on first load when store has no cached entries yet.
const initialLoading = ref(diaryStore.entries.length === 0)
const pagination = computed(() => diaryStore.pagination)

const entryCountsByDate = computed(() => {
  return entries.value.reduce((counts, entry) => {
    const dateKey = getEntryDateKey(entry.entry_date)
    counts[dateKey] = (counts[dateKey] || 0) + 1
    return counts
  }, {})
})

const hasActiveFilters = computed(() => {
  return Object.values(filters.value).some(value => value !== '') || searchQuery.value !== ''
})

const filteredTags = computed(() => {
  if (!searchQuery.value.includes('#')) return []

  // Extract the tag query after the last #
  const lastHashIndex = searchQuery.value.lastIndexOf('#')
  const tagQuery = searchQuery.value.substring(lastHashIndex + 1).toLowerCase()

  if (!tagQuery) return allTags.value

  return allTags.value.filter(tag =>
    tag.toLowerCase().includes(tagQuery)
  )
})

// Calendar computed properties
const dayHeaders = computed(() => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'])

const calendarDays = computed(() => {
  const start = startOfWeek(startOfMonth(calendarDate.value))
  const end = endOfWeek(endOfMonth(calendarDate.value))
  const days = eachDayOfInterval({ start, end })
  
  return days.map(date => {
    const dateString = format(date, 'yyyy-MM-dd')
    const dayEntries = entries.value.filter(entry => {
      // Extract date part from entry_date (which might be a full timestamp)
      const entryDateString = entry.entry_date.split('T')[0]
      return entryDateString === dateString
    })
    
    return {
      date,
      isCurrentMonth: date.getMonth() === calendarDate.value.getMonth(),
      isToday: isToday(date),
      entries: dayEntries
    }
  })
})

// Methods
const formatDate = (dateString) => {
  // formatTradeDate parses date-only values locally to avoid timezone shifts
  return formatTradeDate(dateString, 'MMM d, yyyy')
}

const getEntryDateKey = (dateString) => dateString?.split('T')[0] || ''

const getDateCardStyle = (dateString) => {
  const pastelHues = [345, 24, 48, 142, 188, 224, 268]
  const dateKey = getEntryDateKey(dateString)
  const toneIndex = [...dateKey].reduce(
    (total, character) => total + character.charCodeAt(0),
    0
  ) % pastelHues.length

  return { '--date-pastel-hue': pastelHues[toneIndex] }
}

const getEntryCountForDate = (dateString) => {
  return entryCountsByDate.value[getEntryDateKey(dateString)] || 0
}

const splitContent = (content) => {
  if (!content) return []
  // Split by the separator used in append mode
  const parts = content.split(/\n\n---\n\n/)
  return parts.filter(part => part.trim().length > 0)
}

const marketBiasClasses = (bias) => {
  switch (bias) {
    case 'bullish':
      return 'bg-green-100 text-green-800 dark:bg-green-900/20 dark:text-green-400'
    case 'bearish':
      return 'bg-red-100 text-red-800 dark:bg-red-900/20 dark:text-red-400'
    case 'neutral':
      return 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-300'
    default:
      return 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-300'
  }
}

const truncateHtml = (html, maxLength) => {
  return truncateHtmlUtil(html, maxLength)
}

// Entry previews are shortened on the list; "Show more" renders the full notes.
const CONTENT_PREVIEW_LENGTH = 300
const SIDE_PREVIEW_LENGTH = 150
const expandedEntryIds = ref({})

const isEntryExpanded = (entry) => !!expandedEntryIds.value[entry.id]

const toggleEntryExpanded = (entry) => {
  expandedEntryIds.value = {
    ...expandedEntryIds.value,
    [entry.id]: !expandedEntryIds.value[entry.id]
  }
}

const markdownCache = new Map()
const truncatedCache = new Map()

function getCachedMarkdown(markdown) {
  if (!markdown) return ''
  let html = markdownCache.get(markdown)
  if (html === undefined) {
    html = parseMarkdown(markdown)
    if (markdownCache.size > 300) markdownCache.clear()
    markdownCache.set(markdown, html)
  }
  return html
}

function getCachedTruncated(markdown, maxLength) {
  if (!markdown) return ''
  const key = `${maxLength}|${markdown}`
  let out = truncatedCache.get(key)
  if (out === undefined) {
    out = truncateHtml(getCachedMarkdown(markdown), maxLength)
    if (truncatedCache.size > 300) truncatedCache.clear()
    truncatedCache.set(key, out)
  }
  return out
}

const previewHtml = (markdown, maxLength, entry) => {
  return isEntryExpanded(entry)
    ? getCachedMarkdown(markdown)
    : getCachedTruncated(markdown, maxLength)
}

const isTruncated = (markdown, maxLength) => {
  if (!markdown) return false
  return getCachedTruncated(markdown, maxLength) !== getCachedMarkdown(markdown)
}

const entryIsTruncatable = (entry) => {
  return splitContent(entry.content).some(part => isTruncated(part, CONTENT_PREVIEW_LENGTH)) ||
    isTruncated(entry.key_levels, SIDE_PREVIEW_LENGTH) ||
    isTruncated(entry.lessons_learned, SIDE_PREVIEW_LENGTH)
}

const selected_date_preset = ref(localStorage.getItem('diaryDatePreset') || 'custom')
let suppressFilterWatch = false

const applyFilters = async () => {
  localStorage.setItem('diaryDatePreset', selected_date_preset.value)
  // Save filters to localStorage
  localStorage.setItem('diaryFilters', JSON.stringify(filters.value))
  uiPreferencesStore.notifyChanged('diaryFilters', filters.value)
  diaryStore.updateFilters(filters.value)
  await loadEntries()
}

const clearFilters = async () => {
  suppressFilterWatch = true
  selected_date_preset.value = 'custom'
  localStorage.removeItem('diaryDatePreset')
  filters.value = {
    entryType: '',
    marketBias: '',
    startDate: '',
    endDate: ''
  }
  searchQuery.value = ''
  // Clear from localStorage
  localStorage.removeItem('diaryFilters')
  localStorage.removeItem('diarySearchQuery')
  uiPreferencesStore.notifyChanged('diaryFilters', null)
  uiPreferencesStore.notifyChanged('diarySearchQuery', null)
  diaryStore.resetFilters()
  suppressFilterWatch = false
  await loadEntries()
}

const debounceSearch = () => {
  // Show tag suggestions if # is typed
  if (searchQuery.value.includes('#')) {
    showTagSuggestions.value = true
  } else {
    showTagSuggestions.value = false
  }

  // Save search query to localStorage
  if (searchQuery.value.trim()) {
    localStorage.setItem('diarySearchQuery', searchQuery.value)
    uiPreferencesStore.notifyChanged('diarySearchQuery', searchQuery.value)
  } else {
    localStorage.removeItem('diarySearchQuery')
    uiPreferencesStore.notifyChanged('diarySearchQuery', null)
  }

  debouncedRunSearch()
}

const debouncedRunSearch = debounce(async () => {
  if (searchQuery.value.trim().length >= 2) {
    await diaryStore.searchEntries(searchQuery.value, filters.value)
  } else if (searchQuery.value.trim().length === 0) {
    await loadEntries()
  }
}, 300)

const selectTag = (tag) => {
  // Replace everything after the last # with the selected tag
  const lastHashIndex = searchQuery.value.lastIndexOf('#')
  searchQuery.value = searchQuery.value.substring(0, lastHashIndex + 1) + tag
  showTagSuggestions.value = false
  debounceSearch()
}

const hideTagSuggestions = () => {
  setTimeout(() => {
    showTagSuggestions.value = false
  }, 200)
}

// Calendar methods
const changeMonth = (delta) => {
  if (delta > 0) {
    calendarDate.value = addMonths(calendarDate.value, 1)
  } else {
    calendarDate.value = subMonths(calendarDate.value, 1)
  }
}

const goToToday = () => {
  calendarDate.value = new Date()
}

const selectDate = (date) => {
  const dateString = format(date, 'yyyy-MM-dd')
  const dayEntries = entries.value.filter(entry => {
    const entryDateString = entry.entry_date.split('T')[0]
    return entryDateString === dateString
  })
  
  if (dayEntries.length === 1) {
    // If there's exactly one entry, open it for editing
    router.push(`/diary/${dayEntries[0].id}/edit`)
  } else if (dayEntries.length > 1) {
    // If there are multiple entries, show them in a modal or filter the list view
    showDayEntries(date)
  } else {
    // If no entries, create a new one for this date
    router.push(`/diary/new?date=${dateString}`)
  }
}

const goToEntry = (entry) => {
  router.push(`/diary/${entry.id}/edit`)
}

const showDayEntries = (date) => {
  // Switch to list view and filter by the selected date
  const dateString = format(date, 'yyyy-MM-dd')
  selected_date_preset.value = 'custom'
  filters.value.startDate = dateString
  filters.value.endDate = dateString
  currentView.value = 'list'
}

const getEntryDisplayClass = (entry) => {
  const baseClass = 'bg-green-100 dark:bg-green-900 text-green-800 dark:text-green-200'
  
  // Different colors based on entry type or market bias
  if (entry.market_bias === 'bullish') {
    return 'bg-green-100 dark:bg-green-900 text-green-800 dark:text-green-200'
  } else if (entry.market_bias === 'bearish') {
    return 'bg-red-100 dark:bg-red-900 text-red-800 dark:text-red-200'
  } else if (entry.market_bias === 'neutral') {
    return 'bg-gray-100 dark:bg-gray-700 text-gray-800 dark:text-gray-200'
  } else {
    return 'bg-primary-100 dark:bg-primary-900 text-primary-800 dark:text-primary-200'
  }
}

const getEntryIcon = (entry) => {
  if (entry.entry_type === 'playbook') {
    return BookOpenIcon
  }
  return PencilIcon
}

const getEntryDisplayText = (entry) => {
  if (entry.title && entry.title.trim()) {
    return entry.title.length > 12 ? entry.title.substring(0, 12) + '...' : entry.title
  }
  return entry.entry_type === 'playbook' ? 'Playbook' : 'Journal'
}

const getEntryTooltip = (entry) => {
  let tooltip = entry.title || (entry.entry_type === 'playbook' ? 'Playbook Entry' : 'Journal Entry')
  
  if (entry.market_bias) {
    tooltip += `\nMarket Bias: ${entry.market_bias}`
  }
  
  if (entry.content && entry.content.length > 0) {
    const contentPreview = entry.content.length > 100 
      ? entry.content.substring(0, 100) + '...' 
      : entry.content
    tooltip += `\n\n${contentPreview}`
  }
  
  return tooltip
}

const loadEntries = async () => {
  if (selected_date_preset.value !== 'custom') {
    const range = resolveDatePreset(selected_date_preset.value)
    if (filters.value.startDate !== range.start_date || filters.value.endDate !== range.end_date) {
      suppressFilterWatch = true
      filters.value.startDate = range.start_date
      filters.value.endDate = range.end_date
      suppressFilterWatch = false
    }
    diaryStore.updateFilters(filters.value)
  }
  try {
    await diaryStore.fetchEntries({ page: 1 })
  } catch (error) {
    console.error('Error loading entries:', error)
  } finally {
    initialLoading.value = false
  }
}

const changePage = async (page) => {
  if (page >= 1 && page <= pagination.value.pages) {
    try {
      await diaryStore.fetchEntries({ page })
    } catch (error) {
      console.error('Error changing page:', error)
    }
  }
}

const confirmDelete = (entry) => {
  entryToDelete.value = entry
  showDeleteModal.value = true
}

const deleteEntry = async () => {
  if (!entryToDelete.value) return

  try {
    deleting.value = true
    await diaryStore.deleteEntry(entryToDelete.value.id)
    showDeleteModal.value = false
    entryToDelete.value = null
  } catch (error) {
    console.error('Error deleting entry:', error)
  } finally {
    deleting.value = false
  }
}

const handleWatchlistAdded = (symbol) => {
  console.log(`[SUCCESS] ${symbol} added to watchlist`)
}

const handleAlertCreated = (symbol) => {
  console.log(`[SUCCESS] Price alert created for ${symbol}`)
}

const handleApplyTemplate = (template) => {
  router.push({ path: '/diary/new', query: { template_id: template.id } })
}

// Image handling
const getImageUrl = (attachment) => {
  // file_url already includes /api prefix, so use origin only (not VITE_API_URL which includes /api)
  const origin = window.location.origin
  return `${origin}${attachment.file_url}`
}

const openImagePreview = (attachment) => {
  previewImage.value = attachment
}

// Load entries and tags in parallel on component mount
onMounted(async () => {
  const [, tags] = await Promise.all([
    loadEntries(),
    diaryStore.fetchTags()
  ])
  allTags.value = tags || []
})

// Watch for filter changes
watch(filters, () => {
  if (suppressFilterWatch) return
  applyFilters()
}, { deep: true })

// Watch for view changes to persist to localStorage
watch(currentView, (newView) => {
  localStorage.setItem('diaryView', newView)
  uiPreferencesStore.notifyChanged('diaryView', newView)
})
</script>

<style scoped>
.date-group-card {
  background-color: hsl(var(--date-pastel-hue) 78% 91% / 0.28);
  border-color: hsl(var(--date-pastel-hue) 38% 62% / 0.9);
}

.date-group-card:hover {
  border-color: hsl(var(--date-pastel-hue) 42% 52% / 0.95);
}

:global(.dark) .date-group-card {
  background-color: hsl(var(--date-pastel-hue) 42% 30% / 0.14);
  border-color: hsl(var(--date-pastel-hue) 38% 58% / 0.8);
}

:global(.dark) .date-group-card:hover {
  border-color: hsl(var(--date-pastel-hue) 46% 68% / 0.9);
}

.prose {
  max-width: none;
}

.prose p {
  margin-bottom: 0.5rem;
}

.prose ul, .prose ol {
  margin-bottom: 0.5rem;
}

.prose li {
  margin-bottom: 0.25rem;
}

</style>
