import {
  ArrowPathIcon,
  ArrowTrendingDownIcon,
  ArrowTrendingUpIcon,
  BellIcon,
  CalendarDaysIcon,
  ChartPieIcon,
  ChatBubbleLeftRightIcon,
  ExclamationTriangleIcon,
  TrophyIcon
} from '@heroicons/vue/24/outline'

const GREEN = { color: 'text-green-700 dark:text-green-400', background: 'bg-green-50 dark:bg-green-900/20' }
const RED = { color: 'text-red-600 dark:text-red-400', background: 'bg-red-50 dark:bg-red-900/20' }
const YELLOW = { color: 'text-yellow-600 dark:text-yellow-400', background: 'bg-yellow-50 dark:bg-yellow-900/20' }
const PRIMARY = { color: 'text-primary-700 dark:text-primary-400', background: 'bg-primary-50 dark:bg-primary-900/20' }
const NEUTRAL = { color: 'text-gray-500 dark:text-gray-400', background: 'bg-gray-50 dark:bg-gray-700' }

const BY_TYPE = {
  price_alert: { icon: BellIcon, ...YELLOW },
  trade_comment: { icon: ChatBubbleLeftRightIcon, ...PRIMARY },
  achievement_earned: { icon: TrophyIcon, ...YELLOW },
  level_up: { icon: ArrowTrendingUpIcon, ...GREEN },
  behavioral_alert: { icon: ExclamationTriangleIcon, ...RED },
  web_mention_alert: { icon: BellIcon, ...PRIMARY },
  broker_reauth_expiring: { icon: ArrowPathIcon, ...YELLOW },
  broker_reauth_required: { icon: ArrowPathIcon, ...YELLOW }
}

// Portfolio alerts say different things, so the picture follows the category:
// an account that has fallen must never show an upward arrow.
const BY_PORTFOLIO_CATEGORY = {
  drawdown: { icon: ArrowTrendingDownIcon, ...RED },
  allocation_drift: { icon: ChartPieIcon, ...PRIMARY },
  dca_reminder: { icon: CalendarDaysIcon, ...PRIMARY }
}

/** Icon component plus its color and chip background, for any notification. */
export function notificationIcon(notification) {
  if (notification?.type === 'portfolio_alert') {
    return BY_PORTFOLIO_CATEGORY[notification.metadata?.category] || { icon: BellIcon, ...PRIMARY }
  }
  return BY_TYPE[notification?.type] || { icon: BellIcon, ...NEUTRAL }
}
