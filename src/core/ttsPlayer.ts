import { EdgeTTS } from 'node-edge-tts'

function getErrorMessage(error: unknown): string {
    if (error instanceof AggregateError) {
        const details = error.errors.map((detail: unknown) => getErrorMessage(detail)).join('; ')
        return details || error.message || 'Network connection failed'
    }
    if (error instanceof Error) return error.message || error.name
    if (typeof error === 'string') return error
    return 'Unknown Edge TTS error'
}

function speedToRate(speed: number): string {
    const n = Math.round((speed - 1) * 100)
    return n >= 0 ? `+${n}%` : `${n}%`
}

type SpeechAudio = { audio: ArrayBuffer; words: { text: string; start: number }[] }

const RATE_LIMIT_MESSAGE = 'Edge 语音请求过于频繁（HTTP 429），请稍后重试。'
let rateLimitedUntil = 0

export async function synthesizeAudio(
    params: Record<string, unknown> | null | undefined,
): Promise<SpeechAudio> {
    const { text, voice, speed = 1 } = params ?? {}
    if (typeof text !== 'string' || !text.trim() || typeof voice !== 'string' || !voice.trim() ||
        typeof speed !== 'number' || !Number.isFinite(speed) || speed <= 0) {
        throw new Error('Invalid speech parameters')
    }
    if (Date.now() < rateLimitedUntil) throw new Error(RATE_LIMIT_MESSAGE)

    const tts = new EdgeTTS({
        voice,
        lang: voice.split('-').slice(0, 2).join('-'),
        outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
        saveSubtitles: true,
        rate: speedToRate(speed),
        timeout: 30000,
    })

    const chunks: Buffer[] = []
    const words: SpeechAudio['words'] = []
    try {
        for await (const chunk of tts.streamAudio(text)) {
            if (Buffer.isBuffer(chunk)) chunks.push(chunk)
            else words.push({ text: chunk.part, start: chunk.start })
        }
    } catch (error) {
        const message = getErrorMessage(error)
        if (/Unexpected server response:\s*429\b/i.test(message)) {
            rateLimitedUntil = Date.now() + 30000
            throw new Error(RATE_LIMIT_MESSAGE)
        }
        if (error instanceof Error && error.message === message) throw error
        throw new Error(message, { cause: error })
    }

    if (!chunks.length) throw new Error('Edge TTS returned no audio')
    // 只发送本段音频的字节，避免传递 Buffer 底层内存池。
    return { audio: Uint8Array.from(Buffer.concat(chunks)).buffer, words }
}
