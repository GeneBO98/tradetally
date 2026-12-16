<template>
  <div class="min-h-screen bg-gray-50 dark:bg-gray-900 flex flex-col justify-center py-12 sm:px-6 lg:px-8">
    <div class="sm:mx-auto sm:w-full sm:max-w-md">
      <div class="flex items-center justify-center gap-2 sm:gap-3">
        <img src="/favicon.svg?v=2" alt="TradeTally Logo" class="h-10 w-10 sm:h-12 sm:w-12 flex-shrink-0" />
        <span class="brand-tagline">DOMINATE WITH DATA</span>
      </div>
      <h2 class="mt-6 text-center text-3xl font-extrabold text-gray-900 dark:text-white">
        Email Verification
      </h2>
    </div>

    <div class="mt-8 sm:mx-auto sm:w-full sm:max-w-md">
      <div class="card py-8 px-4 sm:px-10">
        <!-- Loading State -->
        <div v-if="initialLoading" class="text-center">
          <div class="spinner spinner-lg mx-auto"></div>
          <p class="mt-4 text-sm text-gray-600 dark:text-gray-400">Verifying your email...</p>
        </div>

        <!-- Success State -->
        <div v-else-if="verified" class="text-center">
          <div class="mx-auto flex items-center justify-center h-12 w-12 rounded-full bg-green-100 dark:bg-green-900/20">
            <CheckIcon class="h-6 w-6 text-green-700 dark:text-green-400" />
          </div>
          <h3 class="heading-card mt-4">
            {{ alreadyVerified ? 'Email already verified' : 'Email Verified!' }}
          </h3>
          <p v-if="alreadyVerified" class="mt-2 text-sm text-gray-600 dark:text-gray-400">
            This link was already used and your email is verified. There is nothing else to do.
          </p>
          <p v-else class="mt-2 text-sm text-gray-600 dark:text-gray-400">
            Your email has been successfully verified. You can now sign in to your account.
          </p>
          <div class="mt-6">
            <router-link :to="continueRoute" class="btn-primary w-full">
              {{ continueLabel }}
            </router-link>
          </div>
        </div>

        <!-- Error State -->
        <div v-else-if="error" class="text-center">
          <div class="mx-auto flex items-center justify-center h-12 w-12 rounded-full bg-red-100 dark:bg-red-900/20">
            <XMarkIcon class="h-6 w-6 text-red-600 dark:text-red-400" />
          </div>
          <h3 class="heading-card mt-4">Verification Failed</h3>
          <p class="mt-2 text-sm text-gray-600 dark:text-gray-400">
            {{ error }}
          </p>
          <p class="mt-2 text-sm text-gray-600 dark:text-gray-400">
            Each link works once. If you already verified your email, just sign in.
          </p>
          <div class="mt-6 space-y-3">
            <router-link to="/login" class="btn-secondary w-full" data-testid="verify-sign-in">
              Sign In
            </router-link>
            <router-link to="/register" class="btn-secondary w-full">
              Create New Account
            </router-link>
            <button @click="showResendForm = true" class="btn-primary w-full">
              Resend Verification Email
            </button>
          </div>
        </div>

        <!-- Resend Form -->
        <div v-if="showResendForm" class="mt-6 border-t border-gray-200 dark:border-gray-700 pt-6">
          <h4 class="text-sm font-medium text-gray-900 dark:text-white mb-4">Resend Verification Email</h4>
          <form @submit.prevent="resendVerification" class="space-y-4">
            <div>
              <label for="email" class="label">Email Address</label>
              <input
                id="email"
                v-model="resendEmail"
                type="email"
                required
                class="input"
                placeholder="Enter your email"
                @keydown.enter="resendVerification"
              />
            </div>
            <div class="flex space-x-3">
              <button
                type="button"
                @click="showResendForm = false"
                class="btn-secondary flex-1"
              >
                Cancel
              </button>
              <button
                type="submit"
                :disabled="resendLoading"
                class="btn-primary flex-1"
              >
                <span v-if="resendLoading">Sending...</span>
                <span v-else>Send Email</span>
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, ref, onMounted } from 'vue'
import { useRoute } from 'vue-router'
import { CheckIcon, XMarkIcon } from '@heroicons/vue/24/outline'
import { useNotification } from '@/composables/useNotification'
import { useAuthStore } from '@/stores/auth'
import api from '@/services/api'

const route = useRoute()
const { showSuccess, showError } = useNotification()
const authStore = useAuthStore()

const loading = ref(true)
const initialLoading = ref(true)
const verified = ref(false)
const alreadyVerified = ref(false)
const error = ref(null)
const showResendForm = ref(false)
const resendEmail = ref('')
const resendLoading = ref(false)

const continueRoute = computed(() => {
  return authStore.isAuthenticated ? { name: 'dashboard' } : { name: 'login' }
})

const continueLabel = computed(() => {
  if (authStore.isAuthenticated) return 'Continue to dashboard'
  return 'Continue to Sign In'
})

async function verifyEmail() {
  const token = route.params.token

  if (!token) {
    error.value = 'Invalid verification link'
    loading.value = false
    initialLoading.value = false
    return
  }

  try {
    const response = await api.get(`/auth/verify-email/${token}`)
    verified.value = true
    if (authStore.isAuthenticated) {
      try {
        await authStore.fetchUser({
          redirectOnUnauthorized: false,
          skipAuthRedirect: true
        })
      } catch (refreshErr) {
        console.warn('[AUTH] Failed to refresh user after email verification:', refreshErr?.message)
      }
    }
    showSuccess('Success', response.data.message)
  } catch (err) {
    // A link that was already used fails exactly like a bad one, because the
    // token is cleared on first use. When this browser is signed in to an
    // account that is verified, say so instead of "Verification Failed".
    if (await signedInAccountIsVerified()) {
      alreadyVerified.value = true
      verified.value = true
      return
    }
    error.value = err.response?.data?.error || 'Verification failed'
  } finally {
    loading.value = false
    initialLoading.value = false
  }
}

async function signedInAccountIsVerified() {
  if (!authStore.isAuthenticated) return false
  try {
    await authStore.fetchUser({
      redirectOnUnauthorized: false,
      skipAuthRedirect: true
    })
  } catch (refreshErr) {
    console.warn('[AUTH] Failed to refresh user after a rejected verification link:', refreshErr?.message)
  }
  return authStore.user?.is_verified === true
}

async function resendVerification() {
  if (!resendEmail.value) return
  
  resendLoading.value = true
  
  try {
    const response = await api.post('/auth/resend-verification', {
      email: resendEmail.value
    })
    showSuccess('Success', response.data.message)
    showResendForm.value = false
    resendEmail.value = ''
  } catch (err) {
    showError('Error', err.response?.data?.error || 'Failed to resend verification email')
  } finally {
    resendLoading.value = false
  }
}

onMounted(() => {
  verifyEmail()
})
</script>
