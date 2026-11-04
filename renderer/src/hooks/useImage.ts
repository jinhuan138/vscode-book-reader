import { ref, computed, watch } from 'vue'
import useVscode from './useVscode'
import { rendition, onReady } from './useRendition'
import { useLocalStorage } from '@vueuse/core'
import { useI18n } from 'vue-i18n'
import { isFootnoteImage } from './useFootnote'

const vscode = useVscode()

export default function useImage() {
  const { t, locale } = useI18n()
  const imageList = ref<HTMLImageElement[]>([])
  const srcList = computed(() => imageList.value.map((img) => img.src || (img.getAttribute('xlink:href') as string)))
  const indexRef = ref<number>(0)
  const showPreview = ref<boolean>(false)
  const imageDisplayModeOptions = ['Normal', 'Mini', 'Hide']
  const imageDisplayMode = useLocalStorage<'Normal' | 'Mini' | 'Hide'>('imageDisplayMode', 'Normal')
  const miniMediaScale = useLocalStorage<number>('miniMediaScale', 100)

  const updateImageTitles = () => {
    imageList.value.forEach((img) => {
      img.title = t('settings.viewImage')
    })
  }

  const downloadImage = async (index: number) => {
    if (vscode) {
      try {
        const response = await fetch(srcList.value[index])
        if (!response.ok) throw new Error('HTTP error! status: ' + response.status)
        const data = new Uint8Array(await response.arrayBuffer())
        vscode.postMessage({ type: 'download', content: data })
      } catch (error) {
        console.error('Image download failed:', error)
      }
    } else {
      const downloadLink = document.createElement('a')
      downloadLink.href = srcList.value[index]
      downloadLink.download = Date.now() + '.jpg'
      downloadLink.style.display = 'none'
      document.body.appendChild(downloadLink)
      downloadLink.click()
      document.body.removeChild(downloadLink)
    }
  }

  const initImage = () => {
    imageList.value.forEach((img, index) => {
      img.title = t('settings.viewImage')
      img.addEventListener('click', () => {
        indexRef.value = index
        showPreview.value = true
      })
    })
    handleImage()
  }

  const handleImage = () => {
    imageList.value.forEach((img) => {
      if (imageDisplayMode.value === 'Mini') {
        img.style.width = `${miniMediaScale.value}%`
        img.style.display = 'inline-block'
      } else if (imageDisplayMode.value === 'Hide') {
        img.style.display = 'none'
      } else {
        img.style.width = '100%'
        img.style.display = 'inline-block'
      }
    })
  }

  watch([imageDisplayMode, miniMediaScale], handleImage)
  watch(locale, updateImageTitles)

  onReady(() => {
    rendition.value.addEventListener('load', (event: any) => {
      const { doc } = event.detail ?? {}
      if (!doc) return

      const imgs = [...doc.querySelectorAll('img'), ...doc.querySelectorAll('image')] as HTMLImageElement[]
      imageList.value = imgs.filter((image) => !isFootnoteImage(image))
      initImage()
    })
  })
  return {
    indexRef,
    showPreview,
    srcList,
    downloadImage,
    imageDisplayModeOptions,
    imageDisplayMode,
    miniMediaScale,
  }
}
