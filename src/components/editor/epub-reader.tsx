import { useEffect, useRef, useState } from "react"
import ePub, { type Book, type Contents, type NavItem, type Rendition } from "epubjs"
import { invoke } from "@tauri-apps/api/core"
import { ChevronLeft, ChevronRight, ListTree, LoaderCircle } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useEditorStore } from "@/lib/editor-store"
import { EpubLazyResources } from "@/lib/epub-lazy-resources"
import { openExternalTarget } from "@/lib/runtime"

type ReaderStatus = "loading" | "ready" | "error"

interface ReaderLocation {
  start?: {
    index?: number
    cfi?: string
    displayed?: { page?: number; total?: number }
  }
  atStart?: boolean
  atEnd?: boolean
}

interface ReaderPosition {
  index: number
  page: number
  totalPages: number
  atStart: boolean
  atEnd: boolean
}

const READER_STYLE_ID = "radishmd-epub-reader"
const WHEEL_TURN_THRESHOLD = 40
const WHEEL_LINE_HEIGHT = 40
const WHEEL_PAGE_HEIGHT = 800
const WHEEL_IDLE_MS = 90
const READER_CSP = [
  "default-src 'none'",
  "img-src blob: data:",
  "style-src 'unsafe-inline' blob: data:",
  "font-src blob: data:",
  "media-src blob: data:",
  "script-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "connect-src 'none'",
  "form-action 'none'",
].join("; ")

function readerThemeCss(dark: boolean) {
  const background = dark ? "#171717" : "#fafafa"
  const foreground = dark ? "#dedede" : "#1f1f1f"
  const link = dark ? "#7cb2ff" : "#315fa8"
  const selection = dark ? "rgba(124, 178, 255, 0.32)" : "rgba(49, 95, 168, 0.2)"
  return [
    `html, body { background-color: ${background} !important; color: ${foreground} !important; }`,
    `html { color-scheme: ${dark ? "dark" : "light"}; }`,
    `body, body * { -webkit-user-select: text !important; user-select: text !important; }`,
    dark ? `body * { color: ${foreground} !important; background-color: transparent !important; }` : "",
    `a, a * { color: ${link} !important; }`,
    `::selection { background: ${selection} !important; }`,
  ].join("\n")
}

function readerContents(rendition: Rendition) {
  const contents = rendition.getContents() as unknown as Contents[] | Contents | null | undefined
  if (!contents) return []
  return Array.isArray(contents) ? contents : [contents]
}

function injectReaderCsp(html: string) {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${READER_CSP}" />`
  return html.replace(/<head(?:\s[^>]*)?>/i, (head) => `${head}${meta}`)
}

function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message?: unknown }).message ?? "")
  }
  return ""
}

function asArrayBuffer(data: ArrayBuffer | ArrayBufferView | number[]) {
  if (data instanceof ArrayBuffer) return data
  if (ArrayBuffer.isView(data)) {
    return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
  }
  return Uint8Array.from(data).buffer
}

async function readEpubBytes(path: string) {
  return asArrayBuffer(await invoke<ArrayBuffer | ArrayBufferView | number[]>("read_epub_bytes", { path }))
}

function revokeReaderBlobUrls(book: Book) {
  const archive = book.archive as unknown as { urlCache?: Record<string, string> } | undefined
  const resources = book.resources as unknown as { replacementUrls?: Array<string | null | undefined> } | undefined
  const urls = new Set<string>([
    ...Object.values(archive?.urlCache ?? {}),
    ...(resources?.replacementUrls ?? []).filter((url): url is string => typeof url === "string"),
  ])
  for (const url of urls) {
    if (url.startsWith("blob:")) URL.revokeObjectURL(url)
  }
}

function TableOfContents({
  items,
  depth = 0,
  onSelect,
}: {
  items: NavItem[]
  depth?: number
  onSelect: (href: string) => void
}) {
  return (
    <ol className="space-y-0.5">
      {items.map((item, index) => (
        <li key={`${item.id || item.href}-${index}`}>
          <button
            type="button"
            title={item.label}
            className="block w-full truncate rounded-sm py-1 pr-2 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            style={{ paddingLeft: `${8 + depth * 12}px` }}
            onClick={() => onSelect(item.href)}
          >
            {item.label}
          </button>
          {item.subitems && item.subitems.length > 0 && (
            <TableOfContents items={item.subitems} depth={depth + 1} onSelect={onSelect} />
          )}
        </li>
      ))}
    </ol>
  )
}

export function EpubReader() {
  const activeFileId = useEditorStore((state) => state.activeFileId)
  const filePath = useEditorStore((state) => (
    state.activeFileId ? state.findNodeById(state.activeFileId)?.filePath ?? null : null
  ))
  const saveEpubLocation = useEditorStore((state) => state.saveEpubLocation)
  const [status, setStatus] = useState<ReaderStatus>("loading")
  const [loadError, setLoadError] = useState("")
  const [title, setTitle] = useState("")
  const [chapterCount, setChapterCount] = useState(0)
  const [toc, setToc] = useState<NavItem[]>([])
  const [tocOpen, setTocOpen] = useState(false)
  const [position, setPosition] = useState<ReaderPosition>({
    index: 0,
    page: 1,
    totalPages: 1,
    atStart: true,
    atEnd: false,
  })
  const [reloadKey, setReloadKey] = useState(0)
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"))
  const viewerRef = useRef<HTMLDivElement>(null)
  const renditionRef = useRef<Rendition | null>(null)
  const readerCssRef = useRef(readerThemeCss(dark))
  readerCssRef.current = readerThemeCss(dark)
  const fileName = filePath?.split(/[\\/]/).pop() || "EPUB"
  const goPrevious = () => {
    void renditionRef.current?.prev().catch(() => undefined)
  }
  const goNext = () => {
    void renditionRef.current?.next().catch(() => undefined)
  }

  useEffect(() => {
    const root = document.documentElement
    const observer = new MutationObserver(() => {
      setDark(root.classList.contains("dark"))
    })
    observer.observe(root, { attributes: true, attributeFilter: ["class"] })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    let disposed = false
    let book: Book | null = null
    let rendition: Rendition | null = null
    let lazyResources: EpubLazyResources | null = null
    let resizeObserver: ResizeObserver | null = null
    const watchedDocuments = new Set<Document>()
    let wheelLocked = false
    let wheelDirection = 0
    let wheelDelta = 0
    let lastWheelAt = 0
    let wheelUnlockTimer = 0

    const handleLinkClick = (event: Event) => {
      const target = event.target as { closest?: (selector: string) => Element | null } | null
      const link = target?.closest?.("a[href]")
      const href = link?.getAttribute("href")?.trim()
      if (!href) return
      if (/^(https?:|mailto:)/i.test(href) || href.startsWith("//")) {
        event.preventDefault()
        event.stopPropagation()
        void openExternalTarget(href)
      } else if (/^[a-z][a-z\d+.-]*:/i.test(href)) {
        event.preventDefault()
        event.stopPropagation()
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      const target = event.target as { tagName?: string; isContentEditable?: boolean } | null
      const tagName = target?.tagName
      if (tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT" || target?.isContentEditable) return
      if (event.key === "ArrowLeft") {
        event.preventDefault()
        goPrevious()
      } else if (event.key === "ArrowRight") {
        event.preventDefault()
        goNext()
      }
    }
    const armWheelUnlock = () => {
      window.clearTimeout(wheelUnlockTimer)
      wheelUnlockTimer = window.setTimeout(() => {
        wheelLocked = false
        wheelDirection = 0
        wheelDelta = 0
      }, WHEEL_IDLE_MS)
    }
    const handleWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return
      const rawDelta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX
      if (!rawDelta) return
      event.preventDefault()
      const scale = event.deltaMode === 1 ? WHEEL_LINE_HEIGHT : event.deltaMode === 2 ? WHEEL_PAGE_HEIGHT : 1
      const delta = rawDelta * scale
      if (wheelLocked) {
        if (Math.sign(delta) === wheelDirection) {
          armWheelUnlock()
          return
        }
        window.clearTimeout(wheelUnlockTimer)
        wheelLocked = false
        wheelDirection = 0
        wheelDelta = 0
      }
      const now = performance.now()
      if (now - lastWheelAt > WHEEL_IDLE_MS * 2) wheelDelta = 0
      lastWheelAt = now
      wheelDelta += delta
      if (Math.abs(wheelDelta) < WHEEL_TURN_THRESHOLD) return
      const direction = Math.sign(wheelDelta)
      wheelDelta = 0
      wheelLocked = true
      wheelDirection = direction
      armWheelUnlock()
      if (direction > 0) goNext()
      else goPrevious()
    }
    const handleContent = (contents: Contents) => {
      contents.addStylesheetCss(readerCssRef.current, READER_STYLE_ID)
      const doc = contents.document
      if (watchedDocuments.has(doc)) return
      watchedDocuments.add(doc)
      doc.addEventListener("click", handleLinkClick, true)
      doc.addEventListener("keydown", handleKeyDown)
      doc.addEventListener("wheel", handleWheel, { passive: false })
    }
    const teardown = () => {
      window.clearTimeout(wheelUnlockTimer)
      resizeObserver?.disconnect()
      resizeObserver = null
      for (const doc of watchedDocuments) {
        doc.removeEventListener("click", handleLinkClick, true)
        doc.removeEventListener("keydown", handleKeyDown)
        doc.removeEventListener("wheel", handleWheel)
      }
      watchedDocuments.clear()
      if (rendition) {
        const active = rendition
        rendition = null
        if (renditionRef.current === active) renditionRef.current = null
        try {
          active.destroy()
        } catch (error) {
          console.warn("[RadishMD][epub] renderer cleanup failed", error)
        }
      }
      if (book) {
        const active = book
        book = null
        lazyResources?.dispose()
        lazyResources = null
        revokeReaderBlobUrls(active)
        try {
          active.destroy()
        } catch (error) {
          console.warn("[RadishMD][epub] book cleanup failed", error)
        }
      }
    }

    setStatus("loading")
    setLoadError("")
    setTitle(fileName)
    setChapterCount(0)
    setToc([])
    setTocOpen(false)
    setPosition({ index: 0, page: 1, totalPages: 1, atStart: true, atEnd: false })

    if (!filePath || !viewerRef.current) {
      setStatus("error")
      setLoadError("找不到要打开的 EPUB 文件")
      return
    }

    void (async () => {
      try {
        let data: ArrayBuffer | null = await readEpubBytes(filePath)
        if (disposed) return
        book = ePub({ replacements: "none" })
        // Stop epub.js from eagerly decompressing every manifest asset to a Blob URL.
        const lazyBook = book as unknown as { replacements: () => Promise<unknown> }
        lazyBook.replacements = () => Promise.resolve()
        await book.open(data, "binary")
        data = null
        await book.opened
        if (disposed) return

        const [metadata, navigation] = await Promise.all([book.loaded.metadata, book.loaded.navigation])
        if (disposed) return
        setTitle(metadata.title?.trim() || fileName)
        setChapterCount((book.spine as unknown as { length?: number }).length ?? 0)
        setToc(navigation.toc)

        lazyResources = new EpubLazyResources(book.resources, book.archive)
        const resources = lazyResources
        book.spine.hooks.serialize.register(async (_output: string, section: { index: number; url: string; output?: string }) => {
          section.output = await resources.materialize(section.index, section.url, section.output ?? "")
        })
        book.spine.hooks.serialize.register((_output: string, section: { output?: string }) => {
          section.output = injectReaderCsp(section.output ?? "")
        })
        rendition = book.renderTo(viewerRef.current as HTMLDivElement, {
          width: "100%",
          height: "100%",
          flow: "paginated",
          spread: "none",
          allowScriptedContent: false,
        })
        renditionRef.current = rendition
        rendition.hooks.content.register(handleContent)
        rendition.on("relocated", (location: ReaderLocation) => {
          if (disposed) return
          const start = location.start
          const index = start?.index ?? 0
          const page = start?.displayed?.page ?? 1
          const totalPages = start?.displayed?.total ?? 1
          lazyResources?.retain(index)
          setPosition({
            index,
            page,
            totalPages,
            atStart: location.atStart === true || (index === 0 && page <= 1),
            atEnd: location.atEnd === true,
          })
          if (start?.cfi && activeFileId) saveEpubLocation(activeFileId, start.cfi)
        })

        const savedLocation = activeFileId ? useEditorStore.getState().epubLocations[activeFileId] : undefined
        try {
          await rendition.display(savedLocation)
        } catch (error) {
          if (disposed) return
          if (!savedLocation) throw error
          await rendition.display()
        }
        if (disposed) return
        const viewer = viewerRef.current as HTMLDivElement
        let lastWidth = viewer.clientWidth
        let lastHeight = viewer.clientHeight
        resizeObserver = new ResizeObserver((entries) => {
          const rect = entries[0]?.contentRect
          if (!rendition || !rect || rect.width <= 0 || rect.height <= 0) return
          if (Math.abs(rect.width - lastWidth) < 1 && Math.abs(rect.height - lastHeight) < 1) return
          lastWidth = rect.width
          lastHeight = rect.height
          rendition.resize(rect.width, rect.height)
        })
        resizeObserver.observe(viewer)
        setStatus("ready")
      } catch (error) {
        if (disposed) return
        teardown()
        const detail = errorMessage(error)
        console.warn("[RadishMD][epub] open failed", detail)
        setLoadError(/[\u3400-\u9fff]/.test(detail) ? detail.slice(0, 300) : "文件可能已损坏、受 DRM 保护或格式不受支持。")
        setStatus("error")
      }
    })()

    return () => {
      disposed = true
      teardown()
    }
  }, [activeFileId, filePath, reloadKey, saveEpubLocation])

  useEffect(() => {
    const rendition = renditionRef.current
    if (!rendition) return
    for (const contents of readerContents(rendition)) {
      contents.addStylesheetCss(readerThemeCss(dark), READER_STYLE_ID)
    }
  }, [dark, status])

  const goTo = (href: string) => {
    setTocOpen(false)
    void renditionRef.current?.display(href).catch((error) => {
      console.warn("[RadishMD][epub] navigation failed", href, error)
    })
  }

  const ready = status === "ready"
  const chapterLabel = chapterCount > 0 ? `${Math.min(position.index + 1, chapterCount)} / ${chapterCount}` : "—"

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-background">
      <div className="flex min-h-9 shrink-0 items-center gap-2 border-b border-border bg-muted/30 px-3 py-1.5">
        <div className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground" title={title || fileName}>
          {title || fileName}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant={tocOpen ? "secondary" : "ghost"}
            size="icon-sm"
            aria-label="目录"
            title="目录"
            aria-controls="epub-toc-panel"
            aria-expanded={tocOpen}
            disabled={!ready || toc.length === 0}
            onClick={() => setTocOpen((open) => !open)}
          >
            <ListTree className="h-4 w-4" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="上一页"
            title="上一页"
            disabled={!ready || position.atStart}
            onClick={goPrevious}
          >
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <span className="min-w-16 px-1 text-center text-[11px] tabular-nums text-muted-foreground" aria-live="polite">
            {ready ? `${chapterLabel}${position.totalPages > 1 ? ` · ${position.page}/${position.totalPages}` : ""}` : "—"}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="下一页"
            title="下一页"
            disabled={!ready || position.atEnd}
            onClick={goNext}
          >
            <ChevronRight className="h-4 w-4" />
          </Button>
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1">
        {tocOpen && (
          <nav id="epub-toc-panel" aria-label="目录" className="absolute inset-y-0 left-0 z-20 w-60 overflow-y-auto border-r border-border bg-card p-2 shadow-sm">
            <div className="mb-2 px-2 text-xs font-medium text-muted-foreground">目录</div>
            {toc.length > 0 ? (
              <TableOfContents items={toc} onSelect={goTo} />
            ) : (
              <p className="px-2 py-4 text-center text-xs text-muted-foreground">本书没有目录</p>
            )}
          </nav>
        )}
        <div className="relative min-w-0 flex-1">
          <div ref={viewerRef} className="h-full w-full" aria-busy={status === "loading"} />
          {status === "loading" && (
            <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-background px-6 text-center text-muted-foreground" role="status" aria-live="polite">
              <LoaderCircle className="h-5 w-5 animate-spin" />
              <p className="text-sm">正在打开 EPUB…</p>
              <div className="h-1 w-48 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label="正在打开 EPUB">
                <div className="epub-loading-progress h-full rounded-full bg-primary" />
              </div>
              <p className="text-xs">文件较大时，解析可能需要一点时间</p>
            </div>
          )}
          {status === "error" && (
            <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-background px-6 text-center" role="alert">
              <p className="text-sm font-medium">无法打开 EPUB</p>
              <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
                {loadError || "文件可能已损坏、受 DRM 保护或格式不受支持。"}
              </p>
              <Button type="button" variant="outline" size="sm" className="mt-1" onClick={() => setReloadKey((key) => key + 1)}>
                重试
              </Button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
