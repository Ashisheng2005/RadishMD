import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, useTransition } from "react"
import { ImageLightbox } from "./image-lightbox"
import { renderMarkdownToHtmlChunks, type MarkdownRenderChunk } from "@/lib/markdown-render"
import { resolveImageSource } from "@/lib/image-utils"
import { useEditorStore } from "@/lib/editor-store"
import { cn } from "@/lib/utils"
import { openExternalTarget } from "@/lib/runtime"
import { loadMermaid } from "@/lib/mermaid-loader"
import {
  buildVirtualPreviewLayout,
  findVirtualPreviewIndexAtOffset,
  getVirtualPreviewRange,
  VIRTUAL_PREVIEW_THRESHOLD,
  type VirtualPreviewLayout,
} from "@/lib/preview-virtualizer"
import { registerPreviewNavigation } from "@/lib/preview-navigation"
import katex from "katex"
import "katex/dist/katex.min.css"

const CHUNK_RENDER_MAX_BATCH = 20
const CHUNK_RENDER_BUDGET_MS = 6
const CHUNK_RENDER_YIELD_MS = 8
const MERMAID_ROOT_MARGIN = "600px 0px"
const MATH_ROOT_MARGIN = "600px 0px"
const MATH_PLACEHOLDER_PATTERN = /%%MATH_INLINE:|data-math-block=/

type MarkdownRenderPatchChunk = {
  key: string
  sourceLine: number
  html?: string
}

type MarkdownRenderWorkerMessage =
  | { type: "ready" }
  | { type: "patch"; requestId: number; chunks: MarkdownRenderPatchChunk[] }

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
}

// Decode HTML entities in a string
function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
}

// Resolve image paths in HTML chunks on the main thread (worker can't use convertFileSrc)
function resolveImagePathsInHtml(chunks: MarkdownRenderChunk[], baseFilePath: string | null): MarkdownRenderChunk[] {
  return chunks.map((chunk) => {
    // Replace image src attributes with resolved asset URLs
    const resolvedHtml = chunk.html.replace(
      /<img\s+([^>]*?)src=["']([^"']+)["']([^>]*?)>/gi,
      (_match, before, src, after) => {
        // Decode HTML entities before resolving (the src was HTML-escaped by buildImageTag)
        const decodedSrc = decodeHtmlEntities(src)
        const resolvedSrc = resolveImageSource(decodedSrc, baseFilePath)
        // Re-escape for HTML attribute context
        const escapedSrc = resolvedSrc
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
        return `<img ${before}src="${escapedSrc}"${after}>`
      }
    )
    return { ...chunk, html: resolvedHtml }
  })
}

// Renders math placeholders in HTML chunks - called only in main thread
export function renderMathInHtml(html: string): string {
  // Payload is encodeURIComponent output. A bare % must not match: decodeURIComponent throws on it.
  html = html.replace(/%%MATH_INLINE:((?:%[0-9A-Fa-f]{2}|[A-Za-z0-9\-_.!~*'()])+)%%/g, (_match, encoded) => {
    const formula = decodeURIComponent(encoded)
    try {
      return katex.renderToString(formula, { throwOnError: false, displayMode: false })
    } catch {
      return `<code class="text-red-500">${escapeHtml(formula)}</code>`
    }
  })
  // Render block math placeholders
  html = html.replace(/<div class="katex-display" data-math-block="([^"]+)"><\/div>/g, (_match, encoded) => {
    const formula = decodeURIComponent(encoded)
    try {
      return `<div class="katex-display">${katex.renderToString(formula, { throwOnError: false, displayMode: true })}</div>`
    } catch {
      return `<div class="katex-display text-red-500"><code>${escapeHtml(formula)}</code></div>`
    }
  })
  return html
}

// Initialize mermaid with theme based on dark mode
let mermaidInitialized = false
function ensureMermaidInitialized(mermaid: Awaited<ReturnType<typeof loadMermaid>>) {
  if (mermaidInitialized) return
  const isDark = document.documentElement.classList.contains("dark")
  mermaid.initialize({
    startOnLoad: false,
    theme: isDark ? "dark" : "base",
    themeVariables: isDark
      ? {
          primaryColor: "#6c47ff",
          primaryTextColor: "#fff",
          primaryBorderColor: "#555",
          lineColor: "#888",
          secondaryColor: "#555",
          tertiaryColor: "#333",
          background: "#1a1a1a",
          mainBkg: "#2d2d2d",
          secondBkg: "#3d3d3d",
          border1: "#555",
          border2: "#666",
          arrowheadColor: "#888",
          fontFamily: "ui-sans-serif, system-ui, sans-serif",
        }
      : {
          primaryColor: "#6c47ff",
          primaryTextColor: "#1a1a1a",
          primaryBorderColor: "#ccc",
          lineColor: "#333",
          secondaryColor: "#f0f0f0",
          tertiaryColor: "#fff",
          background: "#ffffff",
          mainBkg: "#f8f8f8",
          secondBkg: "#f0f0f0",
          border1: "#e0e0e0",
          border2: "#d0d0d0",
          arrowheadColor: "#333",
          fontFamily: "ui-sans-serif, system-ui, sans-serif",
        },
  })
  mermaidInitialized = true
}

async function renderMermaidElement(div: Element, isVisible: () => boolean) {
  if (div.getAttribute("data-mermaid-rendered") === "true" || div.getAttribute("data-mermaid-rendering") === "true") {
    return
  }

  const id = div.getAttribute("data-mermaid-id")
  const content = div.getAttribute("data-mermaid-content")
  if (!id || !content) return

  div.setAttribute("data-mermaid-rendering", "true")
  const encodedContent = decodeURIComponent(content)

  try {
    const mermaid = await loadMermaid()
    if (!div.isConnected || !isVisible()) return
    ensureMermaidInitialized(mermaid)

    const { svg } = await mermaid.render(id, encodedContent)
    if (!div.isConnected || !isVisible()) return

    ;(div as HTMLElement).style.minHeight = ""
    div.innerHTML = svg
    div.setAttribute("data-mermaid-rendered", "true")
  } catch (err) {
    console.error("[RadishMD] mermaid render error", err)
    if (!div.isConnected || !isVisible()) return

    ;(div as HTMLElement).style.minHeight = ""
    const errorMsg = err instanceof Error ? err.message : String(err)
    div.innerHTML = `<div class="mermaid-error p-4 rounded-lg border border-red-300 bg-red-50 dark:border-red-700 dark:bg-red-900/20 my-2">
  <p class="text-sm font-medium text-red-600 dark:text-red-400 mb-1">⚠️ 流程图渲染失败</p>
  <p class="text-xs text-red-500/80 mb-2 font-mono">${escapeHtml(errorMsg)}</p>
  <pre class="text-xs text-red-500 whitespace-pre-wrap border-t border-red-200 dark:border-red-800 pt-2 mt-1">${escapeHtml(encodedContent)}</pre>
</div>`
    div.setAttribute("data-mermaid-rendered", "true")
  } finally {
    div.removeAttribute("data-mermaid-rendering")
  }
}

function releaseMermaidElement(div: Element) {
  if (div.getAttribute("data-mermaid-rendered") !== "true") return
  const element = div as HTMLElement
  const height = element.getBoundingClientRect().height
  if (height > 0) element.style.minHeight = `${height}px`
  div.innerHTML = ""
  div.removeAttribute("data-mermaid-rendered")
}

type DisplayChunkCacheEntry = {
  sourceHtml: string
  baseFilePath: string | null
  sourceLine: number
  chunk: MarkdownRenderChunk
}

const PreviewChunk = memo(function PreviewChunk({
  chunkKey,
  html,
  sourceLine,
  onMeasured,
}: {
  chunkKey: string
  html: string
  sourceLine: number
  onMeasured?: (key: string, height: number) => void
}) {
  const elementRef = useRef<HTMLDivElement>(null)
  const hasDeferredMath = useMemo(() => MATH_PLACEHOLDER_PATTERN.test(html), [html])
  const [mathVisible, setMathVisible] = useState(!hasDeferredMath)
  const [reservedHeight, setReservedHeight] = useState<number | null>(null)

  useEffect(() => {
    if (!hasDeferredMath) {
      setMathVisible(true)
      setReservedHeight(null)
      return
    }

    const element = elementRef.current
    if (!element) return

    if (typeof IntersectionObserver === "undefined") {
      setMathVisible(true)
      return
    }

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setReservedHeight(null)
          setMathVisible(true)
          return
        }
        const height = element.getBoundingClientRect().height
        if (height > 0) setReservedHeight(height)
        setMathVisible(false)
      },
      {
        root: element.closest("[data-editor-scroll-container]"),
        rootMargin: MATH_ROOT_MARGIN,
      },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [hasDeferredMath])

  useEffect(() => {
    if (!onMeasured) return
    const element = elementRef.current
    if (!element) return
    const report = () => onMeasured(chunkKey, element.getBoundingClientRect().height)
    report()
    const observer = new ResizeObserver(report)
    observer.observe(element)
    return () => observer.disconnect()
  }, [chunkKey, html, onMeasured])

  // Keep the innerHTML prop stable, including when only sourceLine changes.
  // Mermaid writes SVG into this DOM after React has mounted the placeholder.
  const renderedHtml = useMemo(
    () => (hasDeferredMath && mathVisible ? renderMathInHtml(html) : html),
    [hasDeferredMath, html, mathVisible],
  )
  const innerHtml = useMemo(() => ({ __html: renderedHtml }), [renderedHtml])
  return (
    <div
      ref={elementRef}
      data-source-line={sourceLine}
      style={{
        display: onMeasured ? "flow-root" : undefined,
        minHeight: reservedHeight ?? undefined,
        visibility: hasDeferredMath && !mathVisible ? "hidden" : undefined,
      }}
      dangerouslySetInnerHTML={innerHtml}
    />
  )
})

interface MarkdownRendererProps {
  content: string
  className?: string
}

const EMPTY_VIRTUAL_LAYOUT: VirtualPreviewLayout = {
  offsets: [0],
  heights: [],
  total: 0,
  indexByKey: new Map(),
}

export function MarkdownRenderer({ content, className }: MarkdownRendererProps) {
  const [previewImage, setPreviewImage] = useState<{ src: string; alt?: string } | null>(null)
  const [renderedChunks, setRenderedChunks] = useState<MarkdownRenderChunk[]>([])
  const [isRendering, setIsRendering] = useState(false)
  const [isWorkerReady, setIsWorkerReady] = useState(false)
  const [isPending, startTransition] = useTransition()
  const deferredContent = useDeferredValue(content)
  const workerRef = useRef<Worker | null>(null)
  const renderRequestIdRef = useRef(0)
  const renderDebounceTimerRef = useRef<number | null>(null)
  const chunkRenderTimerRef = useRef<number | null>(null)
  const chunkRenderTokenRef = useRef(0)
  const forceFullRequestIdRef = useRef(0)
  const displayChunkCacheRef = useRef(new Map<string, DisplayChunkCacheEntry>())
  const latestRenderInputRef = useRef<{ requestId: number; content: string; activeFilePath: string | null; activeFileId: string | null }>({
    requestId: 0,
    content: "",
    activeFilePath: null,
    activeFileId: null,
  })
  const lastActiveFileIdRef = useRef<string | null | undefined>(undefined)
  const contentRef = useRef<HTMLDivElement>(null)
  const measuredHeightsRef = useRef(new Map<string, number>())
  const measureVersionRef = useRef(0)
  const [measureVersion, setMeasureVersion] = useState(0)
  const lastVirtualWidthRef = useRef(0)
  const [viewport, setViewport] = useState({ scrollTop: 0, height: 0, width: 0, contentTop: 0 })
  const viewportRef = useRef(viewport)
  const virtualLayoutRef = useRef<VirtualPreviewLayout>(EMPTY_VIRTUAL_LAYOUT)
  const activeFileId = useEditorStore((state) => state.activeFileId)
  const activeFilePath = useEditorStore((state) => {
    if (!state.activeFileId) {
      return null
    }

    return state.findNodeById(state.activeFileId)?.filePath ?? null
  })

  const virtualize = renderedChunks.length > VIRTUAL_PREVIEW_THRESHOLD
  const virtualLayout = useMemo(
    () => virtualize ? buildVirtualPreviewLayout(renderedChunks, measuredHeightsRef.current, viewport.width) : null,
    [renderedChunks, measureVersion, viewport.width, virtualize],
  )
  virtualLayoutRef.current = virtualLayout ?? EMPTY_VIRTUAL_LAYOUT
  const virtualRange = useMemo(
    () => virtualLayout
      ? getVirtualPreviewRange(virtualLayout, Math.max(0, viewport.scrollTop - viewport.contentTop), viewport.height)
      : null,
    [virtualLayout, viewport.contentTop, viewport.height, viewport.scrollTop],
  )
  const virtualStart = virtualRange?.start ?? 0
  const virtualEnd = virtualRange?.end ?? renderedChunks.length
  const visibleChunks = virtualRange ? renderedChunks.slice(virtualStart, virtualEnd) : renderedChunks

  const notifyMeasured = useCallback((key: string, height: number) => {
    if (!Number.isFinite(height) || height <= 0) return
    const layout = virtualLayoutRef.current
    const index = layout.indexByKey.get(key)
    if (index === undefined) return
    const previous = measuredHeightsRef.current.get(key) ?? layout.heights[index]
    const delta = height - previous
    if (Math.abs(delta) < 0.5) return

    measuredHeightsRef.current.set(key, height)
    const scroller = contentRef.current?.parentElement
    if (scroller && layout.offsets[index] <= scroller.scrollTop - viewportRef.current.contentTop + 1) {
      scroller.scrollTop += delta
    }
    measureVersionRef.current += 1
    setMeasureVersion(measureVersionRef.current)
  }, [])

  useEffect(() => {
    measuredHeightsRef.current.clear()
    lastVirtualWidthRef.current = 0
    measureVersionRef.current += 1
    setMeasureVersion(measureVersionRef.current)
  }, [activeFileId])

  useEffect(() => {
    if (!virtualize) return
    const content = contentRef.current
    const scroller = content?.parentElement
    if (!content || !scroller) return

    let frame = 0
    const update = () => {
      frame = 0
      const next = {
        scrollTop: scroller.scrollTop,
        height: scroller.clientHeight,
        width: content.clientWidth,
        contentTop: content.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop,
      }
      const previous = viewportRef.current
      if (previous.scrollTop === next.scrollTop && previous.height === next.height &&
        previous.width === next.width && previous.contentTop === next.contentTop) return
      viewportRef.current = next
      setViewport(next)
    }
    const schedule = () => {
      if (frame) return
      frame = requestAnimationFrame(update)
    }

    update()
    scroller.addEventListener("scroll", schedule, { passive: true })
    const observer = new ResizeObserver(schedule)
    observer.observe(scroller)
    observer.observe(content)
    window.addEventListener("resize", schedule)
    return () => {
      if (frame) cancelAnimationFrame(frame)
      scroller.removeEventListener("scroll", schedule)
      observer.disconnect()
      window.removeEventListener("resize", schedule)
    }
  }, [activeFileId, virtualize])

  useEffect(() => {
    if (!virtualize) {
      lastVirtualWidthRef.current = viewport.width
      return
    }
    if (viewport.width <= 0) return
    const previousWidth = lastVirtualWidthRef.current
    lastVirtualWidthRef.current = viewport.width
    if (previousWidth > 0 && Math.abs(previousWidth - viewport.width) > 0.5) {
      measuredHeightsRef.current.clear()
      measureVersionRef.current += 1
      setMeasureVersion(measureVersionRef.current)
    }
  }, [viewport.width, virtualize])

  const cancelScheduledChunkRender = useCallback(() => {
    chunkRenderTokenRef.current += 1

    if (chunkRenderTimerRef.current !== null) {
      window.clearTimeout(chunkRenderTimerRef.current)
      chunkRenderTimerRef.current = null
    }
  }, [])

  // Mermaid diagrams are rendered near the preview viewport and released after they leave it.
  useEffect(() => {
    if (!contentRef.current) return
    const container = contentRef.current

    const mermaidDivs = Array.from(container.querySelectorAll(".mermaid-diagram"))

    if (mermaidDivs.length === 0) return

    const previewScroller = container.parentElement

    if (typeof IntersectionObserver === "undefined") {
      mermaidDivs.forEach((div) => {
        void renderMermaidElement(div, () => true)
      })
      return
    }

    const visibleDiagrams = new WeakSet<Element>()
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            visibleDiagrams.add(entry.target)
            void renderMermaidElement(entry.target, () => visibleDiagrams.has(entry.target))
            return
          }
          visibleDiagrams.delete(entry.target)
          releaseMermaidElement(entry.target)
        })
      },
      {
        root: previewScroller,
        rootMargin: MERMAID_ROOT_MARGIN,
      },
    )

    mermaidDivs.forEach((div) => observer.observe(div))

    return () => observer.disconnect()
  }, [renderedChunks, virtualEnd, virtualStart])

  const enqueueChunkRender = useCallback(
    (requestId: number, chunks: MarkdownRenderPatchChunk[]) => {
      const { activeFilePath: baseFilePath, activeFileId: renderFileId } = latestRenderInputRef.current
      const token = chunkRenderTokenRef.current + 1
      chunkRenderTokenRef.current = token

      if (chunkRenderTimerRef.current !== null) {
        window.clearTimeout(chunkRenderTimerRef.current)
        chunkRenderTimerRef.current = null
      }

      let needsFull = false
      const prepared = chunks.map((item) => {
        const cached = displayChunkCacheRef.current.get(item.key)
        if (item.html === undefined) {
          if (!cached || cached.baseFilePath !== baseFilePath) {
            needsFull = true
            return null
          }
          return { item, html: item.html, dirty: false }
        }
        if (cached && cached.sourceHtml === item.html && cached.baseFilePath === baseFilePath) {
          return { item, html: item.html, dirty: false }
        }
        return { item, html: item.html, dirty: true }
      })

      if (needsFull) {
        // A superseded request can leave the main-thread display cache behind the
        // worker's last chunk map. Ask once for a full payload instead of guessing.
        if (forceFullRequestIdRef.current !== requestId && workerRef.current) {
          forceFullRequestIdRef.current = requestId
          const input = latestRenderInputRef.current
          workerRef.current.postMessage({
            type: "render",
            requestId,
            content: input.content,
            activeFilePath: input.activeFilePath,
            activeFileId: input.activeFileId,
            forceFull: true,
          })
        }
        return
      }

      const dirtyIndices: number[] = []
      prepared.forEach((entry, index) => {
        if (entry?.dirty) dirtyIndices.push(index)
      })
      let dirtyCursor = 0

      const finalize = () => {
        if (token !== chunkRenderTokenRef.current || requestId !== renderRequestIdRef.current ||
          useEditorStore.getState().activeFileId !== renderFileId) {
          return
        }

        const keepKeys = new Set<string>()
        const nextChunks: MarkdownRenderChunk[] = []
        for (const item of chunks) {
          keepKeys.add(item.key)
          const cached = displayChunkCacheRef.current.get(item.key)
          if (!cached || cached.baseFilePath !== baseFilePath) continue
          if (cached.sourceLine === item.sourceLine) {
            nextChunks.push(cached.chunk)
            continue
          }
          const chunk = { key: item.key, html: cached.chunk.html, sourceLine: item.sourceLine }
          displayChunkCacheRef.current.set(item.key, { ...cached, sourceLine: item.sourceLine, chunk })
          nextChunks.push(chunk)
        }
        for (const key of Array.from(displayChunkCacheRef.current.keys())) {
          if (!keepKeys.has(key)) displayChunkCacheRef.current.delete(key)
        }

        startTransition(() => {
          setRenderedChunks((previousChunks) => (
            token === chunkRenderTokenRef.current && requestId === renderRequestIdRef.current &&
              useEditorStore.getState().activeFileId === renderFileId ? nextChunks : previousChunks
          ))
        })
        setIsRendering(false)
      }

      const renderNextBatch = () => {
        if (token !== chunkRenderTokenRef.current || requestId !== renderRequestIdRef.current ||
          useEditorStore.getState().activeFileId !== renderFileId) {
          return
        }

        const startedAt = performance.now()
        let processed = 0
        while (dirtyCursor < dirtyIndices.length) {
          const index = dirtyIndices[dirtyCursor]
          dirtyCursor += 1
          const entry = prepared[index]
          if (!entry || entry.html === undefined) continue
          const item = entry.item
          const displayChunk = resolveImagePathsInHtml([{
            key: item.key,
            html: entry.html,
            sourceLine: item.sourceLine,
          }], baseFilePath)[0]
          displayChunkCacheRef.current.set(item.key, {
            sourceHtml: entry.html,
            baseFilePath,
            sourceLine: item.sourceLine,
            chunk: { key: item.key, html: displayChunk.html, sourceLine: item.sourceLine },
          })
          processed += 1
          if (processed >= CHUNK_RENDER_MAX_BATCH || performance.now() - startedAt >= CHUNK_RENDER_BUDGET_MS) {
            break
          }
        }

        if (dirtyCursor < dirtyIndices.length) {
          chunkRenderTimerRef.current = window.setTimeout(renderNextBatch, CHUNK_RENDER_YIELD_MS)
          return
        }

        chunkRenderTimerRef.current = null
        finalize()
      }

      renderNextBatch()
    },
    [startTransition]
  )

  useEffect(() => {
    const worker = typeof Worker === "undefined" ? null : new Worker(new URL("../../workers/markdown-render-worker.ts", import.meta.url), {
      type: "module",
    })

    workerRef.current = worker

    if (worker) {
      worker.onmessage = (event: MessageEvent<MarkdownRenderWorkerMessage>) => {
        const message = event.data

        if (message.type === "ready") {
          setIsWorkerReady(true)
          return
        }

        if (message.type === "patch" && typeof message.requestId === "number") {
          if (message.requestId !== renderRequestIdRef.current) {
            return
          }

          enqueueChunkRender(message.requestId, message.chunks || [])
        }
      }

      worker.onerror = (error) => {
        console.error("[RadishMD][markdown-render] worker error", error)
      }
    }

    return () => {
      if (renderDebounceTimerRef.current !== null) {
        window.clearTimeout(renderDebounceTimerRef.current)
        renderDebounceTimerRef.current = null
      }
      cancelScheduledChunkRender()
      renderRequestIdRef.current += 1
      workerRef.current = null
      setIsWorkerReady(false)
      setIsRendering(false)
      lastActiveFileIdRef.current = undefined
      worker?.terminate()
    }
  }, [cancelScheduledChunkRender, enqueueChunkRender])

  useEffect(() => {
    if (lastActiveFileIdRef.current === activeFileId &&
      latestRenderInputRef.current.requestId === renderRequestIdRef.current &&
      latestRenderInputRef.current.content === content &&
      latestRenderInputRef.current.activeFilePath === activeFilePath &&
      (typeof Worker === "undefined" || isWorkerReady)) {
      return
    }
    // Invalidate old work as soon as input changes, including the debounce interval.
    renderRequestIdRef.current += 1
    const requestId = renderRequestIdRef.current
    cancelScheduledChunkRender()
    if (renderDebounceTimerRef.current !== null) {
      window.clearTimeout(renderDebounceTimerRef.current)
      renderDebounceTimerRef.current = null
    }
    const fileChanged = activeFileId !== lastActiveFileIdRef.current
    if (fileChanged) {
      displayChunkCacheRef.current.clear()
      setRenderedChunks([])
      setPreviewImage(null)
    }
    setIsRendering(true)
    if (typeof Worker !== "undefined" && !isWorkerReady) {
      return
    }
    if (!fileChanged && deferredContent !== content) return

    lastActiveFileIdRef.current = activeFileId
    latestRenderInputRef.current = { requestId, content, activeFilePath, activeFileId }
    const render = () => {
      renderDebounceTimerRef.current = null
      if (requestId !== renderRequestIdRef.current) return
      if (workerRef.current) {
        workerRef.current.postMessage({
          type: "render",
          requestId,
          content,
          activeFilePath,
          activeFileId,
        })
      } else {
        enqueueChunkRender(
          requestId,
          renderMarkdownToHtmlChunks(content, activeFilePath).map((chunk) => ({
            key: chunk.key,
            sourceLine: chunk.sourceLine,
            html: chunk.html,
          })),
        )
      }
    }
    if (fileChanged) render()
    else renderDebounceTimerRef.current = window.setTimeout(render, 220)
  }, [activeFileId, activeFilePath, content, deferredContent, isWorkerReady, cancelScheduledChunkRender, enqueueChunkRender])

  useEffect(() => {
    if (!virtualize || !virtualLayout) return
    return registerPreviewNavigation({
      scrollToSourceLine(lineIndex) {
        const scroller = contentRef.current?.parentElement
        if (!scroller || renderedChunks.length === 0) return false
        let index = renderedChunks.findIndex((chunk) => chunk.sourceLine === lineIndex)
        if (index < 0) index = renderedChunks.findIndex((chunk) => chunk.sourceLine >= lineIndex)
        if (index < 0) index = renderedChunks.length - 1
        const layout = virtualLayoutRef.current
        const top = layout.offsets[index] + layout.heights[index] / 2 - scroller.clientHeight / 2
        scroller.scrollTo({ top: Math.max(0, top), behavior: "smooth" })
        return true
      },
      sourceLineAtScrollTop() {
        const scroller = contentRef.current?.parentElement
        if (!scroller) return null
        const y = Math.max(0, scroller.scrollTop - viewportRef.current.contentTop + 24)
        const index = findVirtualPreviewIndexAtOffset(virtualLayoutRef.current.offsets, y)
        return renderedChunks[index]?.sourceLine ?? null
      },
    })
  }, [renderedChunks, virtualize, virtualLayout])

  const isRenderLoading = isRendering || isPending

  function openRenderedTarget(target: string) {
    void openExternalTarget(target)
  }

  const handleClickCapture = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null
    if (!target) return

    const imageElement = target.closest("img[src]") as HTMLImageElement | null
    if (imageElement) {
      const imageSource = imageElement.getAttribute("src")
      if (!imageSource) return

      event.preventDefault()

      if (event.ctrlKey || event.metaKey) {
        openRenderedTarget(imageSource)
        return
      }

      setPreviewImage({
        src: imageSource,
        alt: imageElement.getAttribute("alt") || undefined,
      })
      return
    }

    const linkElement = target.closest("a[href]") as HTMLAnchorElement | null
    if (!linkElement) return

    const targetUrl = linkElement.getAttribute("href")
    if (!targetUrl) return

    event.preventDefault()

    if (!event.ctrlKey && !event.metaKey) {
      return
    }

    openRenderedTarget(targetUrl)
  }

  return (
    <>
      <div
        ref={contentRef}
        className={cn(
          "prose prose-sm max-w-none",
          "prose-headings:text-foreground prose-p:text-foreground",
          "prose-strong:text-foreground prose-em:text-foreground",
          "prose-code:text-primary",
          className
        )}
        style={{ overflowAnchor: "none" }}
        onClickCapture={handleClickCapture}
      >
        {renderedChunks.length === 0 && isRenderLoading ? (
          <div className="px-1 py-8 text-center text-sm text-muted-foreground">
            正在渲染预览...
          </div>
        ) : null}
        {virtualLayout && virtualRange ? (
          <div aria-hidden="true" style={{ height: virtualLayout.offsets[virtualStart] }} />
        ) : null}
        {visibleChunks.map((chunk) => (
          <PreviewChunk
            key={chunk.key}
            chunkKey={chunk.key}
            sourceLine={chunk.sourceLine}
            html={chunk.html}
            onMeasured={virtualize ? notifyMeasured : undefined}
          />
        ))}
        {virtualLayout && virtualRange ? (
          <div aria-hidden="true" style={{ height: virtualLayout.total - virtualLayout.offsets[virtualEnd] }} />
        ) : null}
      </div>
      {previewImage && (
        <ImageLightbox
          open={Boolean(previewImage)}
          onOpenChange={(open) => {
            if (!open) {
              setPreviewImage(null)
            }
          }}
          src={previewImage.src}
          alt={previewImage.alt}
        />
      )}
    </>
  )
}
