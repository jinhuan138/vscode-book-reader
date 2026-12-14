import { watch, onMounted } from 'vue'
import { saveConfig } from './useVscode'
import { rendition, onReady } from './useRendition'
import { isSidebar } from './useSidebar'
import { useLocalStorage } from '@vueuse/core'

type Flow = 'paginated' | 'scrolled'
export default function useFlow() {
  const flow = useLocalStorage<Flow>('flow', 'paginated')

  const handleSetFlow = (e: KeyboardEvent) => {
    if (!e.defaultPrevented && e.key === 's') {
      flow.value = flow.value === 'paginated' ? 'scrolled' : 'paginated'
    }
  }

  onMounted(() => {
    window.addEventListener('keydown', handleSetFlow)
  })
  const setFlow = (flow: string) => {
    rendition.value?.renderer.setAttribute('flow', flow)
  }
  onReady(() => {
    setFlow(flow.value)
  })
  watch(flow, (f) => {
    setFlow(f)
    if (!isSidebar.value) {
      void saveConfig('flow', f)
    }
  })
  return flow
}
