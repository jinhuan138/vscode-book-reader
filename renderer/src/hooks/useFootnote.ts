import { rendition, onReady, onClose } from './useRendition'

const EPUB_NS = 'http://www.idpf.org/2007/ops'
type Footnote = { text: string }
const LEGACY_NOTE_REFERENCE_ID = /^notes\d+$/i
const LEGACY_NOTE_TARGET_ID = /^notes\d+n$/i
const INLINE_NOTE_SELECTOR = '[zy-footnote], [data-footnote]'
const NOTE_ID = /^_?(?:(?:fn|ftn|footnote|endnote|note)[-_]?\d+|notes\d+n)$/i
const REFERENCE_CLASS = /(^|[-_])(noteref|fnref|footnoteref|footnote-ref|note-ref|subscript)([-_]|$)/i
const BLOCK_SELECTOR = 'p, li, dd, td, blockquote, aside, div'

const tokens = (element: Element, name: string, namespace?: string) =>
  ((namespace
    ? element.getAttributeNS?.(namespace, name) ?? element.getAttribute(`epub:${name}`)
    : element.getAttribute(name)) ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)

const targetElement = (target: any): Element | null => {
  if (!target) return null
  if (typeof target.closest === 'function') return target
  const node = (target.commonAncestorContainer ?? target) as Node | undefined
  return node?.nodeType === Node.ELEMENT_NODE ? (node as Element) : node?.parentElement ?? null
}

const inlineNoteText = (element: Element) =>
  (element.getAttribute('zy-footnote') ?? element.getAttribute('data-footnote') ?? '').trim()

const isExplicitReference = (anchor: Element) => {
  const types = tokens(anchor, 'type', EPUB_NS)
  const roles = tokens(anchor, 'role')
  return types.some((value) => ['noteref', 'biblioref', 'glossref'].includes(value)) ||
    roles.some((value) => ['doc-noteref', 'doc-biblioref', 'doc-glossref'].includes(value))
}

const isFootnoteReference = (anchor: Element) => {
  const href = anchor.getAttribute('href') ?? ''
  if (!href.includes('#') || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) return false
  if (tokens(anchor, 'type', EPUB_NS).includes('backlink') ||
    tokens(anchor, 'role').includes('doc-backlink')) return false
  if (LEGACY_NOTE_REFERENCE_ID.test(anchor.id) && /#notes\d+n$/i.test(href)) return true
  if (isExplicitReference(anchor)) return true
  if (tokens(anchor, 'class').some((value) => REFERENCE_CLASS.test(value))) return true
  try {
    if (NOTE_ID.test(decodeURIComponent(href.slice(href.indexOf('#') + 1)))) return true
  } catch { /* malformed fragments retain their original navigation */ }

  if (
    anchor.closest('[class~="subscript" i]') ||
    anchor.matches('sup') ||
    anchor.querySelector('sup') ||
    anchor.parentElement?.matches('sup')
  ) {
    return true
  }

  try {
    const verticalAlign = anchor.ownerDocument.defaultView?.getComputedStyle(anchor).verticalAlign ?? ''
    if (['super', 'top', 'text-top'].includes(verticalAlign) || /^\d/.test(verticalAlign)) return true
  } catch {
    /* detached documents may not have computed styles */
  }
  return /^(?:[\[［(（]?\d{1,4}[\]］)）]?|[①-⑳*†‡]+|注(?:释)?\s*\d{0,4})$/.test(anchor.textContent?.trim() ?? '')
}

// 共用识别规则，脚注图片不参与普通图片的缩放、隐藏和预览。
export const isFootnoteImage = (image: Element) => {
  const inline = image.closest(INLINE_NOTE_SELECTOR)
  if (inline && inlineNoteText(inline)) return true
  const anchor = image.closest('a[href*="#"]')
  return !!anchor && isFootnoteReference(anchor)
}

const isFootnoteContainer = (element: Element) => {
  const types = tokens(element, 'type', EPUB_NS)
  const roles = tokens(element, 'role')
  const hasNoteClass = tokens(element, 'class').some((value) =>
    /(^|[-_])(footnote|endnote|rearnote|note|fncontent|notecontent)([-_]|$)/i.test(value),
  )

  return (
    types.some((value) => ['footnote', 'endnote', 'rearnote', 'note'].includes(value)) ||
    roles.some((value) => ['doc-footnote', 'doc-endnote', 'note'].includes(value)) ||
    hasNoteClass
  )
}

const footnoteText = (target: any, allowUnmarked = false) => {
  const targetNode = targetElement(target)
  if (!targetNode || targetNode.matches('body, html')) return ''

  for (let element = targetNode; element?.parentElement; element = element.parentElement) {
    if (element.matches('body, html')) break
    if (isFootnoteContainer(element)) return element.textContent?.replace(/\s+/g, ' ').trim() ?? ''
  }
  if (allowUnmarked || NOTE_ID.test(targetNode.id) || LEGACY_NOTE_TARGET_ID.test(targetNode.id)) {
    const container = targetNode.closest(BLOCK_SELECTOR)
    // 不把以章节标题为目标的普通跳转扩展成整章浮窗。
    if (container && !container.querySelector('h1, h2, h3, h4, h5, h6')) {
      return container.textContent?.replace(/\s+/g, ' ').trim() ?? ''
    }
  }
  return ''
}

export default function useFootnote() {
  const annotationDocs = new Map<number, Promise<Document | null>>()
  const footnotes = new WeakMap<HTMLAnchorElement, Promise<Footnote | null>>()
  const handlers = new Map<Document, () => void>()
  let popup: HTMLDivElement | null = null
  let actionId = 0
  let removeListeners: (() => void) | undefined

  const closePopup = () => {
    actionId++
    popup?.remove()
    popup = null
  }

  const showPopup = (anchor: Element, text: string) => {
    closePopup()

    const dialog = document.createElement('div')
    const content = document.createElement('div')
    const close = document.createElement('button')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-label', 'Close')
    dialog.style.cssText =
      'position:fixed;z-index:99999;max-width:min(420px,calc(100vw - 16px));max-height:50vh;overflow:auto;padding:12px 36px 12px 14px;border:1px solid rgba(128,128,128,.45);border-radius:6px;box-shadow:0 4px 18px rgba(0,0,0,.28);background:var(--book-background-color,#fff);color:var(--book-text-color,#000);font-size:14px;line-height:1.55'
    content.textContent = text
    content.style.whiteSpace = 'pre-wrap'
    close.type = 'button'
    close.textContent = '×'
    close.setAttribute('aria-label', 'Close')
    close.style.cssText =
      'position:absolute;top:5px;right:8px;width:24px;height:24px;padding:0;border:0;background:transparent;color:inherit;font-size:20px;line-height:20px;cursor:pointer'
    close.addEventListener('click', closePopup)
    dialog.append(content, close)
    document.body.appendChild(dialog)
    popup = dialog

    const rect = anchor.getBoundingClientRect()
    const frame = anchor.ownerDocument.defaultView?.frameElement as HTMLElement | null
    const frameRect = frame?.getBoundingClientRect()
    const left = rect.left + (frameRect?.left ?? 0)
    const top = rect.top + (frameRect?.top ?? 0)
    const margin = 8
    dialog.style.left = `${Math.min(Math.max(margin, left), Math.max(margin, window.innerWidth - dialog.offsetWidth - margin))}px`
    dialog.style.top = `${Math.max(margin, top + rect.height + margin + dialog.offsetHeight > window.innerHeight ? top - dialog.offsetHeight - margin : top + rect.height + margin)}px`
  }

  const resolveFootnote = async (anchor: HTMLAnchorElement, doc: Document, index: number) => {
    if (!isFootnoteReference(anchor)) return null

    const book = rendition.value?.book
    const section = book?.sections?.[index]
    const rawHref = anchor.getAttribute('href')
    if (!book?.resolveHref || !section || !rawHref) return null

    const href = section.resolveHref?.(rawHref) ?? rawHref
    if (book.isExternal?.(href) || /^(?:https?:|mailto:|javascript:|data:|\/\/)/i.test(href)) return null
    const resolved = book.resolveHref(href)
    if (!resolved || resolved.index < 0) return null

    let targetDoc = doc
    if (resolved.index !== index) {
      let pending = annotationDocs.get(resolved.index)
      if (!pending) {
        pending = Promise.resolve(book.sections[resolved.index]?.createDocument?.() ?? null)
        annotationDocs.set(resolved.index, pending)
      }
      const loaded = await pending
      if (!loaded) return null
      targetDoc = loaded
    }

    const target = targetElement(resolved.anchor(targetDoc))
    const container = target?.closest(BLOCK_SELECTOR)
    const hasBacklink = !!container && Array.from(container.querySelectorAll('a[href*="#"]')).some((link) => {
      try {
        const backHref = book.sections[resolved.index].resolveHref?.(link.getAttribute('href')) ?? link.getAttribute('href')
        const back = book.resolveHref(backHref)
        if (back?.index !== index) return false
        const backTarget = targetElement(back.anchor(doc))
        return backTarget === anchor || !!backTarget?.contains(anchor)
      } catch { return false }
    })
    const text = footnoteText(target, isExplicitReference(anchor) || hasBacklink)
    return text ? { text } : null
  }

  const install = (doc: Document, index: number) => {
    handlers.get(doc)?.()
    const current = rendition.value
    const resolvedNotes = new WeakMap<Element, Footnote | null>()

    for (const element of doc.querySelectorAll<HTMLElement>(INLINE_NOTE_SELECTOR)) {
      const text = inlineNoteText(element)
      if (text) element.title = text
    }

    for (const anchor of doc.querySelectorAll<HTMLAnchorElement>('a[href*="#"]')) {
      if (!isFootnoteReference(anchor)) continue
      const footnote = resolveFootnote(anchor, doc, index).catch((error) => {
        console.warn('Failed to resolve footnote:', error)
        return null
      })
      footnotes.set(anchor, footnote)
      void footnote.then((info) => {
        resolvedNotes.set(anchor, info)
        if (info) anchor.title = info.text
      })
    }

    const handler = (event: Event) => {
      const target = targetElement(event.target)
      const inline = target?.closest(INLINE_NOTE_SELECTOR)
      const text = inline && inlineNoteText(inline)
      if (inline && text) {
        event.preventDefault()
        event.stopPropagation()
        showPopup(inline, text)
        return
      }
      const anchor = target?.closest('a[href*="#"]') as HTMLAnchorElement | null
      const footnote = anchor && footnotes.get(anchor)
      if (!anchor || !footnote || (resolvedNotes.has(anchor) && !resolvedNotes.get(anchor))) {
        closePopup()
        return
      }

      event.preventDefault()
      event.stopPropagation()
      closePopup()
      const action = actionId
      void footnote.then((info) => {
        if (action !== actionId || rendition.value !== current ||
          !current.renderer.getContents().some((content: any) => content.doc === doc)) return
        if (info) return showPopup(anchor, info.text)
        const rawHref = anchor.getAttribute('href')
        const href = current.book.sections[index]?.resolveHref?.(rawHref) ?? rawHref
        if (href) current.goTo?.(href)
      })
    }

    const onKeydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closePopup()
    }
    doc.addEventListener('click', handler, true)
    doc.addEventListener('keydown', onKeydown)
    handlers.set(doc, () => {
      doc.removeEventListener('click', handler, true)
      doc.removeEventListener('keydown', onKeydown)
    })
  }

  onReady(() => {
    removeListeners?.()
    const current = rendition.value
    const onLoad = (event: any) => {
      closePopup()
      for (const [doc, remove] of handlers) {
        if (!doc.defaultView?.frameElement?.isConnected) {
          remove()
          handlers.delete(doc)
        }
      }
      const { doc, index } = event.detail ?? {}
      if (doc && typeof index === 'number') install(doc, index)
    }
    current.addEventListener('load', onLoad)
    current.addEventListener('relocate', closePopup)
    for (const { doc, index } of current.renderer.getContents()) install(doc, index)
    removeListeners = () => {
      current.removeEventListener('load', onLoad)
      current.removeEventListener('relocate', closePopup)
    }
  })

  onClose(() => {
    removeListeners?.()
    removeListeners = undefined
    handlers.forEach((remove) => remove())
    handlers.clear()
    annotationDocs.clear()
    closePopup()
  })
}
