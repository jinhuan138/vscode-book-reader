import * as vscode from 'vscode'
import { Store } from '../store'
import { synthesizeAudio } from '../ttsPlayer'
import { getWebviewHtml } from '../webviewHtml'

export class SidebarViewerProvider implements vscode.WebviewViewProvider {
  private extensionPath: string
  private context: vscode.ExtensionContext

  constructor(context: vscode.ExtensionContext) {
    this.extensionPath = context.extensionPath
    this.context = context
  }

  private buildLocalResourceRoots(): vscode.Uri[] {
    const roots = [vscode.Uri.file(this.extensionPath)]
    const config = vscode.workspace.getConfiguration('book-reader')
    const bookFolderPath = config.get<string>('bookFolderPath')
    if (bookFolderPath) {
      roots.push(vscode.Uri.file(bookFolderPath))
    }
    const workspaceFolders = vscode.workspace.workspaceFolders
    if (workspaceFolders) {
      roots.push(...workspaceFolders.map((f) => f.uri))
    }
    return roots
  }

  private updateLocalResourceRoots(webview: vscode.Webview) {
    const newRoots = this.buildLocalResourceRoots()
    const oldRoots = webview.options.localResourceRoots ?? []

    const rootsMap = new Map<string, vscode.Uri>()
    for (const uri of [...oldRoots, ...newRoots]) {
      rootsMap.set(uri.toString(), uri)
    }

    webview.options = {
      enableScripts: true,
      localResourceRoots: Array.from(rootsMap.values()),
    }
  }
  resolveWebviewView(webviewView: vscode.WebviewView) {
    Store.sliderWebview = webviewView
    const webview = webviewView.webview
    let disposed = false

    const respond = async (id: string, result?: unknown, error?: { name: string; message: string }) => {
      if (disposed) return
      try {
        await webview.postMessage({ type: 'invokeResult', id, result, error })
      } catch { /* Webview closed. */ }
    }

    this.updateLocalResourceRoots(webview)
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('book-reader.bookFolderPath')) this.updateLocalResourceRoots(webview)
    })
    webview.onDidReceiveMessage(async (message) => {
      try {
        let result: unknown
        switch (message?.type) {
          case 'init': {
            webview.postMessage({ type: 'isSidebar', content: true })
            const config = vscode.workspace.getConfiguration('book-reader')
            for (const key of ['codeDisguise', 'alwaysDisguiseTabTitle']) {
              webview.postMessage({ type: key, content: this.context.globalState.get<boolean>(key, config.get<boolean>(key, false)) })
            }
            return
          }
          case 'title':
            webviewView.title = message.content
            return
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
            const title = (webviewView.title ?? '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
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
    webviewView.onDidDispose(() => {
      disposed = true
    })
    webview.html = getWebviewHtml(webview, this.extensionPath)
  }
}
