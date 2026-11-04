import { ref, watch } from 'vue'
import { createGlobalState, useEventListener, useLocalStorage } from '@vueuse/core'
import { ElMessage } from 'element-plus'
import 'element-plus/es/components/message/style/css'
import { rendition } from './useRendition'
import { isSidebar } from './useSidebar'
import useVscode, { saveConfig, type SpeechAudio } from './useVscode'
import { edgeVoiceOptions } from './edgeVoices'

type TTSConfig = {
  speed: number
  engine: 'system' | 'edge'
  edgeVoice: string
  systemVoice: number
}
type Segment = { text: string; mark: string | null }
const MAX_EDGE_CHARS = 600

function cleanText(text: string): string {
  return text
    .replace(
      /(?:\s*(?:\[(?:\d{1,4}|[\u4e00-\u9fff]{1,8}|[ivxlcdmIVXLCDM]{1,10})\]|【(?:\d{1,4}|[\u4e00-\u9fff]{1,8})】|（(?:\d{1,4}|[\u4e00-\u9fff]{1,8})）))+/gu,
      '',
    )
    .replace(/\s+/g, ' ')
    .trim()
}

function parseSSML(ssml: string) {
  const document = new DOMParser().parseFromString(ssml, 'application/xml')
  const root = document.documentElement
  if (root.localName !== 'speak') throw new Error('Invalid speech markup')
  const segments: Segment[] = []
  let mark: string | null = null
  let text = ''
  const appendSentence = () => {
    const sentence = cleanText(text)
    text = ''
    if (!sentence) return
    if (sentence.length <= MAX_EDGE_CHARS) {
      segments.push({ text: sentence, mark })
      return
    }
    // 单个句子超出请求上限时才硬拆，避免截断 Unicode 字符。
    const characters = Array.from(sentence)
    for (let start = 0; start < characters.length; start += MAX_EDGE_CHARS) {
      const part = characters.slice(start, start + MAX_EDGE_CHARS).join('').trim()
      if (part) segments.push({ text: part, mark })
    }
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT | NodeFilter.SHOW_CDATA_SECTION)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType !== Node.ELEMENT_NODE) {
      text += node.nodeValue ?? ''
      continue
    }
    const element = node as Element
    if (element.localName === 'mark') {
      appendSentence()
      mark = element.getAttribute('name')
    } else if (element.localName === 'break') {
      text += ' '
    }
  }
  appendSentence()
  return { lang: root.getAttribute('xml:lang') || 'zh-CN', segments }
}

function getSentenceTimes(batch: Segment[], words: SpeechAudio['words'], duration: number): number[] {
  const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]/gu, '')
  const wordTimes = new Map<number, number>()
  let spoken = ''
  for (const word of words) {
    const text = normalize(word.text)
    if (!text) continue
    wordTimes.set(spoken.length, word.start / 1000)
    spoken += text
  }
  const sentences = batch.map(({ text }) => normalize(text))
  const anchors = [{ index: 0, time: 0 }]
  let offset = 0
  for (const [index, sentence] of sentences.entries()) {
    if (!sentence) continue
    const start = spoken.indexOf(sentence, offset)
    if (start === -1) continue
    offset = start + sentence.length
    const time = wordTimes.get(start)
    if (index > 0 && time !== undefined && time > anchors[anchors.length - 1].time && time < duration) {
      anchors.push({ index, time })
    }
  }
  anchors.push({ index: batch.length, time: duration })

  const times: number[] = []
  const weights = sentences.map(sentence => Math.max(1, sentence.length))
  for (let i = 1; i < anchors.length; i++) {
    const start = anchors[i - 1]
    const end = anchors[i]
    // 缺失的句子按长度分配相邻时间戳之间的播放时间。
    const totalWeight = weights.slice(start.index, end.index).reduce((sum, weight) => sum + weight, 0)
    let elapsedWeight = 0
    for (let index = start.index; index < end.index; index++) {
      times.push(start.time + (end.time - start.time) * elapsedWeight / totalWeight)
      elapsedWeight += weights[index]
    }
  }
  return times
}

const engineList = [
  { label: 'Edge TTS', value: 'edge' },
  { label: 'System', value: 'system' },
]

// 同一阅读页面共用播放器，避免面板和消息监听各自创建一套朗读状态。
export default createGlobalState(() => {
  const vscode = useVscode()
  const isReading = ref(false)
  const ttsConfig = useLocalStorage<TTSConfig>('ttsConfig', {
    speed: 1,
    engine: 'system',
    edgeVoice: 'zh-CN-XiaoxiaoNeural',
    systemVoice: 0,
  })
  const systemVoiceList = ref<SpeechSynthesisVoice[]>([])
  const loadVoices = () => {
    systemVoiceList.value = window.speechSynthesis?.getVoices() ?? []
  }
  loadVoices()
  useEventListener(window.speechSynthesis, 'voiceschanged', loadVoices)

  let audioContext: AudioContext | undefined
  let session: AbortController | undefined
  let segments: Segment[] = []
  let segmentIndex = 0
  let blockLang = 'zh-CN'
  let pendingChapterDoc: Document | null = null
  let highlightRanges: Range[] | null = null

  const highlight = (range: Range) => {
    const current = rendition.value
    if (range.startContainer.ownerDocument !== current?.renderer.getContents?.()[0]?.doc) return
    if (highlightRanges) highlightRanges.push(range.cloneRange())
    else current.renderer.scrollToAnchor(range, true)
  }

  const setMarks = (marks: string[]) => {
    const current = rendition.value
    if (!current?.tts) return
    const ranges: Range[] = []
    highlightRanges = ranges
    try {
      for (const mark of marks) current.tts.setMark?.(mark)
    } catch {
      // 无效标记不影响继续朗读。
    } finally {
      highlightRanges = null
    }
    if (!ranges.length) return
    const range = ranges[0].cloneRange()
    const last = ranges[ranges.length - 1]
    try {
      range.setEnd(last.endContainer, last.endOffset)
    } catch { /* 跨文档时保留首段范围。 */ }
    current.renderer.scrollToAnchor(range, true)
  }

  const cancel = () => {
    session?.abort()
    session = undefined
  }

  const stop = () => {
    cancel()
    pendingChapterDoc = null
    segments = []
    segmentIndex = 0
    for (const { doc } of rendition.value?.renderer?.getContents?.() ?? []) {
      doc.defaultView?.getSelection()?.removeAllRanges()
    }
  }

  const isCurrent = (controller: AbortController) =>
    isReading.value && session === controller && !controller.signal.aborted

  const play = (batch: Segment[], firstIndex: number, speech: SpeechAudio | undefined, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (signal.aborted) return resolve()
      let settled = false
      let cleanup = () => {}
      const finish = (error?: unknown) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        cleanup()
        if (error !== undefined) reject(error)
        else resolve()
      }
      const onAbort = () => finish()
      const show = (index: number) => {
        if (signal.aborted || settled) return
        if (index >= 0) segmentIndex = firstIndex + index
        const active = index < 0 ? batch : [batch[index]]
        try {
          setMarks(active.flatMap(({ mark }) => mark === null ? [] : [mark]))
        } catch (error) {
          finish(error)
        }
      }
      signal.addEventListener('abort', onAbort, { once: true })
      if (speech) {
        const playAudio = async () => {
          const context = audioContext
          if (!context) throw new Error('Speech audio is unavailable')
          const buffer = await context.decodeAudioData(speech.audio)
          if (settled || signal.aborted) return
          if (context.state !== 'running') throw new Error('请点击朗读开关以启用音频播放。')

          const times = getSentenceTimes(batch, speech.words, buffer.duration)
          const source = context.createBufferSource()
          source.buffer = buffer
          source.connect(context.destination)
          source.onended = () => finish()
          const startedAt = context.currentTime
          let started = false
          let frame = 0
          cleanup = () => {
            cancelAnimationFrame(frame)
            source.onended = null
            if (started) source.stop()
            source.disconnect()
          }
          source.start(startedAt)
          started = true
          let highlighted = -2
          const updateHighlight = () => {
            if (settled) return
            const elapsed = context.currentTime - startedAt
            const next = times.findIndex(time => time > elapsed)
            const index = next === -1 ? times.length - 1 : Math.max(0, next - 1)
            if (index !== highlighted) {
              highlighted = index
              show(index)
            }
            if (!settled && next !== -1) frame = requestAnimationFrame(updateHighlight)
          }
          updateHighlight()
        }
        void playAudio().catch(finish)
      } else {
        const utterance = new SpeechSynthesisUtterance(batch[0].text)
        utterance.voice = systemVoiceList.value[ttsConfig.value.systemVoice] ?? null
        utterance.lang = blockLang
        utterance.rate = ttsConfig.value.speed
        cleanup = () => {
          utterance.onend = utterance.onerror = utterance.onstart = null
          window.speechSynthesis.cancel()
        }
        utterance.onstart = () => show(0)
        utterance.onend = () => finish()
        utterance.onerror = (event) => finish(new Error(event.error))
        window.speechSynthesis.speak(utterance)
      }
    })

  const loadBlock = (ssml: string) => {
    const parsed = parseSSML(ssml)
    blockLang = parsed.lang
    segments = parsed.segments
    segmentIndex = 0
  }

  const read = async (controller: AbortController) => {
    const current = rendition.value
    const prepareBatch = (firstIndex: number) => {
      let end = firstIndex + 1
      let text = segments[firstIndex].text
      while (end < segments.length && text.length + 1 + segments[end].text.length <= MAX_EDGE_CHARS) {
        text += ' ' + segments[end++].text
      }
      return { end, text }
    }
    const synthesize = async (text: string) => {
      if (!vscode) throw new Error('Edge TTS requires the VS Code extension')
      return vscode.invoke('ttsSpeak', {
        text,
        voice: ttsConfig.value.edgeVoice,
        speed: ttsConfig.value.speed,
      }, { signal: controller.signal })
    }
    let prefetched: { end: number; text: string; speech: Promise<SpeechAudio | undefined> } | undefined
    try {
      if (!segments.length) {
        await current.initTTS('sentence', highlight)
        if (!isCurrent(controller)) return
        const range = current.lastLocation?.range
        const ssml = range ? current.tts.from(range) : current.tts.start()
        if (!ssml) {
          isReading.value = false
          return
        }
        loadBlock(ssml)
      }
      while (isCurrent(controller)) {
        if (segmentIndex >= segments.length) {
          const ssml = current.tts.next()
          if (ssml) {
            loadBlock(ssml)
            continue
          }
          const index = current.renderer.getContents()[0]?.index
          const hasNextSection = typeof index === 'number' && current.book.sections
            ?.slice(index + 1).some((section: { linear?: string }) => section.linear !== 'no')
          if (hasNextSection) await current.renderer.nextSection()
          // 成功切章时 load 已取消旧会话；新章的 relocate 负责续读。
          if (isCurrent(controller)) isReading.value = false
          return
        }
        const firstIndex = segmentIndex
        let end = firstIndex + 1
        let speech: SpeechAudio | undefined
        if (ttsConfig.value.engine === 'edge') {
          const batch = prefetched ?? prepareBatch(firstIndex)
          end = batch.end
          speech = await prefetched?.speech
          if (!isCurrent(controller)) return
          speech ??= await synthesize(batch.text)
          if (!isCurrent(controller)) return
          prefetched = undefined
          if (end < segments.length) {
            const next = prepareBatch(end)
            // 预取失败时继续播放当前批，轮到下一批再请求一次。
            prefetched = { ...next, speech: synthesize(next.text).catch(() => undefined) }
          }
        }
        await play(segments.slice(firstIndex, end), firstIndex, speech, controller.signal)
        if (!isCurrent(controller)) return
        segmentIndex = end
      }
    } catch (error) {
      if (!isCurrent(controller)) return
      console.error('[TTS] 朗读失败:', error)
      isReading.value = false
      ElMessage.warning(`朗读失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const start = () => {
    cancel()
    if (!rendition.value || (ttsConfig.value.engine === 'system' && !window.speechSynthesis)) {
      isReading.value = false
      return
    }
    if (ttsConfig.value.engine === 'edge') {
      // 在朗读开关的点击事件里启用音频，合成完成后沿用同一个上下文。
      try {
        audioContext ??= new AudioContext()
        if (audioContext.state !== 'running') void audioContext.resume().catch(() => {})
      } catch (error) {
        isReading.value = false
        ElMessage.warning(`朗读失败：${error instanceof Error ? error.message : String(error)}`)
        return
      }
    }
    session = new AbortController()
    void read(session)
  }

  watch(isReading, (enabled) => {
    if (enabled) start()
    else stop()
  }, { flush: 'sync' })

  watch(rendition, (current, previous, onCleanup) => {
    isReading.value = false
    if (previous) previous.tts = null
    if (!current) return
    const onLoad = ({ detail }: CustomEvent<{ doc: Document }>) => {
      if (!isReading.value) return
      cancel()
      segments = []
      pendingChapterDoc = detail.doc
    }
    const onRelocate = () => {
      if (!isReading.value || !pendingChapterDoc ||
        current.lastLocation?.range?.startContainer.ownerDocument !== pendingChapterDoc) return
      pendingChapterDoc = null
      start()
    }
    current.addEventListener('load', onLoad)
    current.addEventListener('relocate', onRelocate)
    onCleanup(() => {
      current.removeEventListener('load', onLoad)
      current.removeEventListener('relocate', onRelocate)
    })
  }, { flush: 'sync', immediate: true })

  watch(ttsConfig, (config) => {
    if (!isSidebar.value) void saveConfig('ttsConfig', JSON.stringify(config))
    if (isReading.value && !pendingChapterDoc) start()
  }, { deep: true })

  useEventListener(window, 'pagehide', () => {
    isReading.value = false
  })

  return { isReading, ttsConfig, engineList, edgeVoiceOptions, systemVoiceList }
})
