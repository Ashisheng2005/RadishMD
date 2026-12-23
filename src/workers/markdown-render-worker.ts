import { renderMarkdownToHtmlChunks, type MarkdownRenderChunk } from "../lib/markdown-render"

type MarkdownRenderRequest =
  | {
      type: "render"
      requestId: number
      content: string
      activeFilePath: string | null
      activeFileId: string | null
      forceFull?: boolean
    }

export interface MarkdownRenderPatchChunk {
  key: string
  sourceLine: number
  html?: string
}

type MarkdownRenderResponse =
  | {
      type: "ready"
    }
  | {
      type: "patch"
      requestId: number
      chunks: MarkdownRenderPatchChunk[]
    }

type MarkdownRenderWorkerScope = {
  postMessage: (message: MarkdownRenderResponse) => void
  onmessage: ((event: MessageEvent<MarkdownRenderRequest>) => void) | null
}

const workerGlobal = self as unknown as MarkdownRenderWorkerScope
const renderCache = new Map<string, string>()
const MAX_CACHE_ENTRIES = 1200
let lastActiveFileId: string | null | undefined
let lastChunks = new Map<string, string>()

function pruneCache() {
  while (renderCache.size > MAX_CACHE_ENTRIES) {
    const oldest = renderCache.keys().next().value
    if (oldest === undefined) break
    renderCache.delete(oldest)
  }
}

function toPatchChunks(chunks: MarkdownRenderChunk[], forceFull: boolean): MarkdownRenderPatchChunk[] {
  const nextChunks = new Map<string, string>()
  const patch = chunks.map((chunk) => {
    nextChunks.set(chunk.key, chunk.html)
    const previousHtml = lastChunks.get(chunk.key)
    if (forceFull || previousHtml === undefined || previousHtml !== chunk.html) {
      return { key: chunk.key, html: chunk.html, sourceLine: chunk.sourceLine }
    }
    return { key: chunk.key, sourceLine: chunk.sourceLine }
  })
  lastChunks = nextChunks
  return patch
}

workerGlobal.postMessage({ type: "ready" } satisfies MarkdownRenderResponse)

workerGlobal.onmessage = (event: MessageEvent<MarkdownRenderRequest>) => {
  const message = event.data

  if (message.type !== "render") {
    return
  }

  if (lastActiveFileId !== message.activeFileId) {
    lastActiveFileId = message.activeFileId
    lastChunks.clear()
    renderCache.clear()
  }

  const chunks = renderMarkdownToHtmlChunks(message.content, message.activeFilePath, renderCache)
  pruneCache()
  workerGlobal.postMessage({
    type: "patch",
    requestId: message.requestId,
    chunks: toPatchChunks(chunks, Boolean(message.forceFull)),
  } satisfies MarkdownRenderResponse)
}
