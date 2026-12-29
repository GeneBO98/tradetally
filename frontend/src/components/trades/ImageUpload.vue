<template>
  <div class="space-y-4">
    <div>
      <label class="label">Trade Images</label>
      <p class="text-sm text-gray-600 dark:text-gray-400 mb-3">
        Upload images related to this trade (charts, screenshots, etc.). Images will be compressed automatically.
      </p>
      
      <!-- File upload area -->
      <div 
        @drop="handleDrop"
        @dragover.prevent
        @dragenter.prevent
        class="slot p-6 text-center hover:border-primary-500 transition-colors"
        :class="{ 'border-primary-500': isDragOver }"
      >
        <input
          ref="fileInput"
          type="file"
          multiple
          accept="image/jpeg,image/jpg,image/png,image/webp"
          @change="handleFileSelect"
          class="hidden"
        />
        
        <div class="space-y-2">
          <PhotoIcon class="mx-auto h-6 w-6 text-gray-400" />
          <div>
            <button
              type="button"
              @click="$refs.fileInput.click()"
              class="btn-link"
            >
              Choose files
            </button>
            <span class="text-gray-500 dark:text-gray-400"> or drag and drop</span>
          </div>
          <p class="text-xs text-gray-500 dark:text-gray-400">
            JPEG, PNG, WebP up to 50MB each &middot; paste from clipboard with {{ pasteShortcut }}
          </p>
        </div>
      </div>
    </div>

    <!-- Selected files preview -->
    <div v-if="selectedFiles.length > 0" class="space-y-2">
      <h4 class="heading-sub">Selected Files</h4>
      <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
        <div
          v-for="(file, index) in selectedFiles"
          :key="index"
          class="relative group"
        >
          <div class="aspect-square bg-gray-100 dark:bg-gray-700 rounded-lg overflow-hidden">
            <img
              v-if="file.preview"
              :src="file.preview"
              :alt="file.name"
              class="w-full h-full object-cover"
            />
            <div v-else class="w-full h-full flex items-center justify-center">
              <PhotoIcon class="h-6 w-6 text-gray-400" />
            </div>
          </div>
          
          <!-- File info -->
          <div class="mt-1 text-xs text-gray-600 dark:text-gray-400">
            <p class="truncate" :title="file.name">{{ file.name }}</p>
            <p>{{ formatFileSize(file.size) }}</p>
          </div>
          
          <!-- Remove button -->
          <button
            type="button"
            @click="removeFile(index)"
            class="absolute -top-2 -right-2 bg-red-500 text-white rounded-full w-6 h-6 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
          >
            <XMarkIcon class="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>

    <!-- Upload button (only in edit mode with a tradeId) -->
    <div v-if="selectedFiles.length > 0 && tradeId" class="flex justify-end">
      <button
        type="button"
        @click="uploadImages"
        :disabled="uploading"
        class="btn-primary"
      >
        <span v-if="uploading">Uploading...</span>
        <span v-else>Upload {{ selectedFiles.length }} Image{{ selectedFiles.length > 1 ? 's' : '' }}</span>
      </button>
    </div>

    <!-- Info text for create mode -->
    <div v-if="selectedFiles.length > 0 && !tradeId" class="text-sm text-gray-600 dark:text-gray-400">
      {{ selectedFiles.length }} image{{ selectedFiles.length > 1 ? 's' : '' }} selected. They will be uploaded when the trade is created.
    </div>

    <!-- Upload progress -->
    <div v-if="uploadResults.length > 0" class="space-y-2">
      <h4 class="heading-sub">Upload Results</h4>
      <div class="space-y-1">
        <div
          v-for="result in uploadResults"
          :key="result.id || result.filename"
          class="flex items-center justify-between text-sm p-2 rounded"
          :class="result.error ? 'bg-red-50 dark:bg-red-900/20 text-red-800 dark:text-red-400' : 'bg-green-50 dark:bg-green-900/20 text-green-800 dark:text-green-400'"
        >
          <span class="truncate">{{ result.file_name || result.filename }}</span>
          <div class="flex items-center space-x-2 ml-2">
            <span v-if="!result.error && result.compressionRatio" class="text-xs">
              {{ formatPercent(result.compressionRatio) }} compressed
            </span>
            <span v-if="result.error" class="text-xs">{{ result.error }}</span>
            <CheckIcon v-if="!result.error" class="w-4 h-4" />
            <XMarkIcon v-else class="w-4 h-4" />
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { CheckIcon, PhotoIcon, XMarkIcon } from '@heroicons/vue/24/outline'
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'
import { useNotification } from '@/composables/useNotification'
import { formatPercent } from '@/utils/formatters'
import api from '@/services/api'

const props = defineProps({
  tradeId: {
    type: String,
    default: null
  }
})

const emit = defineEmits(['uploaded'])

const { showSuccess, showError } = useNotification()

const selectedFiles = ref([])
const isDragOver = ref(false)
const uploading = ref(false)
const uploadResults = ref([])

// Supported file types
const supportedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp']

const pasteShortcut = computed(() => {
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
  return isMac ? '⌘V' : 'Ctrl+V'
})

function handleFileSelect(event) {
  const files = Array.from(event.target.files)
  addFiles(files)
  // Clear the input so the same file can be selected again
  event.target.value = ''
}

function handleDrop(event) {
  event.preventDefault()
  isDragOver.value = false

  const files = Array.from(event.dataTransfer.files)
  addFiles(files)
}

function handlePaste(event) {
  if (!event.clipboardData) return
  const items = Array.from(event.clipboardData.items || [])
  const imageItems = items.filter(item => item.kind === 'file' && item.type.startsWith('image/'))
  if (imageItems.length === 0) return

  const pastedFiles = []
  for (const item of imageItems) {
    const blob = item.getAsFile()
    if (!blob) continue
    const mimeExt = (blob.type.split('/')[1] || 'png').toLowerCase()
    const ext = mimeExt === 'jpeg' ? 'jpg' : mimeExt
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
    const hasMeaningfulName = blob.name && !/^image\.[a-z]+$/i.test(blob.name)
    const name = hasMeaningfulName ? blob.name : `pasted-${timestamp}.${ext}`
    pastedFiles.push(new File([blob], name, { type: blob.type }))
  }

  if (pastedFiles.length > 0) {
    event.preventDefault()
    addFiles(pastedFiles)
  }
}

onMounted(() => {
  document.addEventListener('paste', handlePaste)
})

onBeforeUnmount(() => {
  document.removeEventListener('paste', handlePaste)
})

function addFiles(files) {
  const validFiles = files.filter(file => {
    // Check file type
    if (!supportedTypes.includes(file.type)) {
      showError('Invalid File', `${file.name} is not a supported image format`)
      return false
    }
    
    // Check file size (50MB)
    if (file.size > 50 * 1024 * 1024) {
      showError('File Too Large', `${file.name} is larger than 50MB`)
      return false
    }
    
    return true
  })

  // Create previews and add to selected files
  validFiles.forEach(file => {
    const reader = new FileReader()
    reader.onload = (e) => {
      selectedFiles.value.push({
        file: file,
        name: file.name,
        size: file.size,
        preview: e.target.result
      })
    }
    reader.readAsDataURL(file)
  })
}

function removeFile(index) {
  selectedFiles.value.splice(index, 1)
}

function formatFileSize(bytes) {
  if (bytes === 0) return '0 Bytes'
  const k = 1024
  const sizes = ['Bytes', 'KB', 'MB', 'GB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i]
}

async function uploadImages() {
  if (!props.tradeId) {
    showError('Error', 'Trade ID is required for image upload')
    return
  }

  if (selectedFiles.value.length === 0) {
    return
  }

  uploading.value = true
  uploadResults.value = []

  try {
    const formData = new FormData()
    selectedFiles.value.forEach((fileObj) => {
      formData.append('images', fileObj.file)
    })

    const response = await api.post(`/trades/${props.tradeId}/images`, formData, {
      headers: {
        'Content-Type': 'multipart/form-data'
      }
    })

    uploadResults.value = response.data.images || []
    
    const successCount = response.data.successfulUploads || 0
    const totalCount = response.data.totalImages || 0

    if (successCount === totalCount) {
      showSuccess('Success', `${successCount} image${successCount > 1 ? 's' : ''} uploaded successfully`)
      selectedFiles.value = [] // Clear selected files
      emit('uploaded') // Notify parent component
    } else {
      showError('Partial Success', `${successCount} of ${totalCount} images uploaded successfully`)
    }

  } catch (error) {
    console.error('Image upload error:', error)
    showError('Upload Failed', error.response?.data?.error || 'Failed to upload images')
  } finally {
    uploading.value = false
  }
}

async function flushPendingImages(tradeId) {
  if (selectedFiles.value.length === 0) return { success: true, count: 0 }

  try {
    const formData = new FormData()
    selectedFiles.value.forEach((fileObj) => {
      formData.append('images', fileObj.file)
    })

    const response = await api.post(`/trades/${tradeId}/images`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' }
    })

    const successCount = response.data.successfulUploads || 0
    selectedFiles.value = []
    return { success: true, count: successCount, images: response.data.images || [] }
  } catch (err) {
    console.error('[ImageUpload] Failed to flush images:', err)
    return { success: false, error: err }
  }
}

defineExpose({ selectedFiles, flushPendingImages })
</script>