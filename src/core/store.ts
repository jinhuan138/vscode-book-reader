import * as vscode from 'vscode'

type ContentStore = {
  webviewMap: Map<string, vscode.WebviewPanel>
  sliderWebview: null | vscode.WebviewView
  configQueue: Promise<void>
}

export const Store: ContentStore = {
  webviewMap: new Map(),
  sliderWebview: null,
  // 正文和侧栏共用保存队列，避免旧配置覆盖新配置。
  configQueue: Promise.resolve(),
}
