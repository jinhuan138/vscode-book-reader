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
type Segment = { text: string; mark: string | null; start?: number; end?: number }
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
      if (part) segments.push({
        text: part,
        mark,
        start: start / characters.length,
        end: Math.min(start + MAX_EDGE_CHARS, characters.length) / characters.length,
      })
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

function getSentenceTimes(batch: Segment[], words: SpeechAudio['words'], duration: number) {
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
  const wordPositions = sentences.map((): { time: number; progress: number }[] => [])
  const anchors = [{ index: 0, time: 0 }]
  let offset = 0
  for (const [index, sentence] of sentences.entries()) {
    if (!sentence) continue
    const start = spoken.indexOf(sentence, offset)
    if (start === -1) continue
    offset = start + sentence.length
    for (const [position, time] of wordTimes) {
      if (position < start) continue
      if (position >= offset) break
      wordPositions[index].push({ time, progress: (position - start) / sentence.length })
    }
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
  return { times, wordPositions }
}

function getSpokenProgress(
  elapsed: number, start: number, end: number, words: { time: number; progress: number }[],
) {
  let previous = { time: start, progress: 0 }
  for (const word of words) {
    if (word.time <= previous.time || word.time >= end) continue
    if (word.time > elapsed) {
      return previous.progress + (word.progress - previous.progress) * (elapsed - previous.time) / (word.time - previous.time)
    }
    previous = word
  }
  return previous.progress + (1 - previous.progress) * (elapsed - previous.time) / (end - previous.time)
}

function getRangePosition(range: Range) {
  const root = range.commonAncestorContainer
  const doc = range.startContainer.ownerDocument
  if (!doc) return
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const parts: { node: Text; start: number; end: number }[] = []
  let length = 0
  for (let node = root.nodeType === Node.TEXT_NODE ? root : walker.nextNode(); node; node = walker.nextNode()) {
    if (!range.intersectsNode(node)) continue
    const text = node as Text
    const start = node === range.startContainer ? range.startOffset : 0
    const end = node === range.endContainer ? range.endOffset : text.length
    if (start >= end) continue
    parts.push({ node: text, start, end })
    length += end - start
  }
  if (!length) return
  return (progress: number) => {
    let offset = Math.max(0, Math.min(length - 1, Math.floor(progress * length)))
    for (const part of parts) {
      const size = part.end - part.start
      if (offset < size) return { node: part.node, offset: part.start + offset }
      offset -= size
    }
  }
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
  let markedRange: Range | undefined

  const getMarkRange = (mark: string): Range | undefined => {
    markedRange = undefined
    try {
      rendition.value?.tts?.setMark(mark)
      return markedRange
    } catch {
      // 无效标记不影响继续朗读。
      return undefined
    }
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
      let followPage: ((progress: number) => void) | undefined
      const show = (index: number) => {
        if (settled) return
        segmentIndex = firstIndex + index
        followPage = undefined
        const segment = batch[index]
        const range = segment.mark === null ? undefined : getMarkRange(segment.mark)
        const current = rendition.value
        const renderer = current?.renderer
        if (!range || !renderer || range.startContainer.ownerDocument !== renderer.getContents()[0]?.doc) return
        const locate = (target: Range) => {
          Promise.resolve(renderer.scrollToAnchor(target, true)).then(() => {
            if (target === range || settled || segmentIndex !== firstIndex + index || rendition.value !== current) return
            // 翻页用读到的位置定位，高亮仍覆盖完整句子。
            const selection = range.startContainer.ownerDocument?.defaultView?.getSelection()
            if (!selection) return
            selection.removeAllRanges()
            selection.addRange(range)
          }).catch(finish)
        }
        const positionAt = renderer.scrolled === false ? getRangePosition(range) : undefined
        const tailFrom = (position: { node: Text; offset: number }) => {
          const tail = range.cloneRange()
          tail.setStart(position.node, position.offset)
          return tail
        }
        const start = segment.start ?? 0
        const end = segment.end ?? 1
        const first = start > 0 ? positionAt?.(start) : undefined
        locate(first ? tailFrom(first) : range)
        if (!positionAt) return
        followPage = progress => {
          const visible: Range | undefined = current.lastLocation?.range
          const position = positionAt(start + (end - start) * progress)
          if (visible && position && visible.startContainer.ownerDocument === position.node.ownerDocument &&
            visible.comparePoint(position.node, position.offset) > 0) {
            locate(tailFrom(position))
          }
        }
      }
      signal.addEventListener('abort', onAbort, { once: true })
      if (speech) {
        const playAudio = async () => {
          const context = audioContext
          if (!context) throw new Error('Speech audio is unavailable')
          const buffer = await context.decodeAudioData(speech.audio)
          if (settled) return
          if (context.state !== 'running') throw new Error('请点击朗读开关以启用音频播放。')

          const { times, wordPositions } = getSentenceTimes(batch, speech.words, buffer.duration)
          const source = context.createBufferSource()
          source.buffer = buffer
          const startedAt = context.currentTime
          source.start(startedAt)
          let frame = 0
          cleanup = () => {
            cancelAnimationFrame(frame)
            source.onended = null
            source.stop()
            source.disconnect()
          }
          source.onended = () => finish()
          source.connect(context.destination)
          let highlighted = -1
          const updateHighlight = () => {
            if (settled) return
            const elapsed = context.currentTime - startedAt
            const next = times.findIndex(time => time > elapsed)
            const index = next === -1 ? times.length - 1 : Math.max(0, next - 1)
            if (index !== highlighted) {
              highlighted = index
              show(index)
            }
            const end = times[index + 1] ?? buffer.duration
            followPage?.(getSpokenProgress(elapsed, times[index], end, wordPositions[index]))
            if (!settled && elapsed < buffer.duration) frame = requestAnimationFrame(updateHighlight)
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
          utterance.onend = utterance.onerror = utterance.onstart = utterance.onboundary = null
          window.speechSynthesis.cancel()
        }
        utterance.onstart = () => show(0)
        utterance.onboundary = event => followPage?.(event.charIndex / utterance.text.length)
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
        await current.initTTS('sentence', (range: Range) => { markedRange = range })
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
          speech = prefetched ? await prefetched.speech : undefined
          if (!speech && isCurrent(controller)) speech = await synthesize(batch.text)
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
