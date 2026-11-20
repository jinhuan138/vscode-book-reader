import useStore from './useStore'
import { rendition, onReady } from './useRendition'

const { bookInfo } = useStore()

export interface Bookmark {
  label: string
  cfi: string
  href?: string
}
export interface Highlight {
  value: string
  type?: string
  color?: string
  chapter?: string
  /** Selected text. */
  quote: string
  /** User-authored note. */
  note: string
  createdAt?: number
  updatedAt?: number
}
export interface BookInfo {
  id: string
  lastLocation: string | number | undefined
  bookmarks: Bookmark[]
  highlights: Highlight[]
  title?: string
  cover?: string
}

onReady(async () => {
  const current = rendition.value
  const { book } = current
  bookInfo.value = { ...bookInfo.value, ...book.metadata }
  book.getCover?.().then(async (blob: Blob) => {
    if(!blob) return
    const cover = URL.createObjectURL(blob)
    bookInfo.value!.cover = cover
  })
  current.addEventListener('relocate', (event: any) => {
    if (current !== rendition.value || !bookInfo.value) return

    const { renderer } = current
    // 分页章节首尾各有一个过渡空白页，其位置不能用于恢复阅读进度。
    if (
      renderer.scrolled === false &&
      (renderer.page < 1 || renderer.page >= renderer.pages - 1)
    ) return

    bookInfo.value.lastLocation = event.detail.cfi
  })
})
export default function useInfo() {
  return bookInfo
}
