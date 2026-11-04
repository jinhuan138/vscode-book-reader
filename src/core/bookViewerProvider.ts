import * as vscode from 'vscode'
import { dirname } from 'path'
import { Store } from './store'
import { translate as bingTranslate } from 'bing-translate-api'
import { synthesizeAudio } from './ttsPlayer'
import { getWebviewHtml } from './webviewHtml'

const MAX_TRANSLATION_TEXT_LENGTH = 10000
const TRANSLATION_CHUNK_LENGTH = 1000
type RequestParams = Record<string, unknown> | null | undefined

const splitTranslationText = (text: string) => {
  const chunks: string[] = []
  let remaining = text.trim()
  while (remaining.length > TRANSLATION_CHUNK_LENGTH) {
    // 避免在表情等字符的代理对中间切开。
    const candidate = remaining.slice(0, TRANSLATION_CHUNK_LENGTH).replace(/[\uD800-\uDBFF]$/, '')
    const boundary = candidate.match(/^[\s\S]*[\n。！？ ]/u)?.[0].length ?? 0
    const splitAt = boundary >= TRANSLATION_CHUNK_LENGTH / 2 ? boundary : candidate.length
    const chunk = remaining.slice(0, splitAt).trim()
    if (chunk) chunks.push(chunk)
    remaining = remaining.slice(splitAt).trimStart()
  }
  if (remaining) chunks.push(remaining)
  return chunks
}

const translateText = async (params: RequestParams) => {
  const text = typeof params?.text === 'string' ? params.text.trim() : ''
  const to = params?.to
  if (!text || typeof to !== 'string' || !/^[A-Za-z-]{2,20}$/.test(to)) throw new Error('INVALID_INPUT')
  if (text.length > MAX_TRANSLATION_TEXT_LENGTH) throw new Error('TEXT_TOO_LONG')

  const translations: string[] = []
  let from = ''
  for (const chunk of splitTranslationText(text)) {
    const result = await bingTranslate(chunk, null, to)
    if (!result?.translation) throw new Error('TRANSLATE_FAILED')
    translations.push(result.translation)
    from ||= result.language?.from || ''
  }
  return { content: translations.join('\n'), from }
}

export class BookViewerProvider implements vscode.CustomReadonlyEditorProvider {
  constructor(private readonly context: vscode.ExtensionContext) {}

  public openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
    return { uri, dispose: (): void => {} }
  }

  public resolveCustomEditor(
    document: vscode.CustomDocument,
    webviewPanel: vscode.WebviewPanel,
  ): void {
    this.createBookPanel(document.uri, webviewPanel)
  }

  public createBookPanel(uri: vscode.Uri, webviewPanel: vscode.WebviewPanel) {
    const { webview } = webviewPanel
    const bookKey = uri.toString()
    let disposed = false

    const respond = async (id: string, result?: unknown, error?: { name: string; message: string }) => {
      if (disposed) return
      try {
        await webview.postMessage({ type: 'invokeResult', id, result, error })
      } catch { /* webview closed */ }
    }

    if (!Store.webviewMap.has(bookKey)) Store.webviewMap.set(bookKey, webviewPanel)
    webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.file(this.context.extensionPath),
        vscode.Uri.file(dirname(uri.fsPath)),
      ],
    }
    webview.onDidReceiveMessage(async (message) => {
      try {
        let result: unknown
        switch (message?.type) {
          case 'init': {
            webview.postMessage({
              type: 'openBook',
              content: webview.asWebviewUri(uri).toString(),
            })
            const config = vscode.workspace.getConfiguration('book-reader')
            for (const key of ['codeDisguise', 'alwaysDisguiseTabTitle']) {
              webview.postMessage({
                type: key,
                content: this.context.globalState.get<boolean>(key, config.get<boolean>(key, false)),
              })
            }
            return
          }
          case 'title':
            webviewPanel.title = message.content
            return
          case 'translate':
            result = await translateText(message.params)
            break
          case 'download': {
            let folder = vscode.workspace.workspaceFolders?.[0]?.uri
            if (!folder) {
              const selected = await vscode.window.showOpenDialog({
                canSelectFiles: false,
                canSelectFolders: true,
                canSelectMany: false,
                openLabel: 'Select Img Save Folder',
              })
              folder = selected?.[0]
              if (!folder) return
            }
            const title = webviewPanel.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
            const filePath = vscode.Uri.joinPath(folder, `${title}${Date.now()}.jpg`)
            await vscode.workspace.fs.writeFile(filePath, message.content)
            await vscode.commands.executeCommand('vscode.open', filePath, { forceNewWindow: true })
            return
          }
          case 'saveConfig': {
            const { key, value } = message.params
            const save = Store.configQueue.then(async () => {
              if (key === 'codeDisguise' || key === 'alwaysDisguiseTabTitle') {
                const config = vscode.workspace.getConfiguration('book-reader')
                if (config.get(key) !== value) await config.update(key, value, vscode.ConfigurationTarget.Global)
              }
              await this.context.globalState.update(key, value)
              Store.sliderWebview?.webview.postMessage({ type: key, content: value })
            })
            Store.configQueue = save.catch(() => {})
            await save
            break
          }
          case 'ttsSpeak':
            result = await synthesizeAudio(message.params)
            break
          default:
            return
        }
        await respond(message.id, result)
      } catch (error) {
        if (message.id === undefined) {
          console.error(error)
          return
        }
        await respond(message.id, undefined, {
          name: error instanceof Error ? error.name : 'Error',
          message: error instanceof Error ? error.message : String(error),
        })
      }
    })
    // 当面板关闭/销毁，从列表中移除
    webviewPanel.onDidDispose(() => {
      disposed = true
      Store.webviewMap.delete(bookKey)
    })
    webview.html = getWebviewHtml(webview, this.context.extensionPath)
  }
}
