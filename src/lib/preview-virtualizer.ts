import type { MarkdownRenderChunk } from "./markdown-render"

export const VIRTUAL_PREVIEW_THRESHOLD = 300
export const VIRTUAL_PREVIEW_OVERSCAN = 800

export interface VirtualPreviewLayout {
  offsets: number[]
  heights: number[]
  total: number
  indexByKey: Map<string, number>
}

function textOfHtml(html: string) {
  return html
    .replace(/%%MATH_INLINE:[\s\S]*?%%/g, " x ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&[a-z#0-9]+;/gi, "x")
    .replace(/\s+/g, " ")
    .trim()
}

function weightedTextLength(text: string) {
  let length = 0
  for (const character of text) {
    length += character.codePointAt(0)! > 0xff ? 2.8 : 1
  }
  return length
}

function lineCount(text: string, width: number) {
  const charactersPerLine = Math.max(20, width / 5.2)
  return Math.max(1, Math.ceil(weightedTextLength(text) / charactersPerLine))
}

// Used only for offscreen rows that have never been measured. Visible rows replace these estimates
// with real ResizeObserver measurements.
export function estimatePreviewChunkHeight(html: string, width: number) {
  const trimmed = html.trim()
  const text = textOfHtml(trimmed)

  if (trimmed.includes("mermaid-diagram")) return 300
  if (trimmed.includes("katex-display")) return 110

  const heading = trimmed.match(/^<h([1-6])\b/)
  if (heading) {
    const heights = [0, 108, 85, 80, 74, 68, 62]
    return heights[Number(heading[1])]
  }
  if (trimmed.startsWith("<hr")) return 64
  if (trimmed.startsWith("<table")) {
    return 32 + Math.max(2, (trimmed.match(/<tr\b/g) || []).length) * 42
  }
  if (trimmed.startsWith("<pre") || trimmed.includes("language-")) {
    const lines = Math.max(1, text.split("\n").length)
    return 34 + lines * 22
  }
  if (/^<(ul|ol)\b/.test(trimmed)) {
    const items = Math.max(1, (trimmed.match(/<li\b/g) || []).length)
    const perItem = Math.max(1, Math.ceil(weightedTextLength(text) / Math.max(20, width / 5.2) / items))
    return 24 + items * perItem * 28
  }
  if (trimmed.startsWith("<blockquote")) {
    return lineCount(text, Math.max(80, width - 36)) * 26 + 36
  }
  if (trimmed.startsWith("<img")) return 320

  const images = (trimmed.match(/<img\b/g) || []).length
  return lineCount(text, width) * 26 + 24 + images * 300
}

export function buildVirtualPreviewLayout(
  chunks: MarkdownRenderChunk[],
  measuredHeights: Map<string, number>,
  width: number,
): VirtualPreviewLayout {
  const offsets: number[] = new Array(chunks.length + 1)
  const heights: number[] = new Array(chunks.length)
  const indexByKey = new Map<string, number>()
  let total = 0

  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index]
    offsets[index] = total
    indexByKey.set(chunk.key, index)
    const measured = measuredHeights.get(chunk.key)
    const height = measured && measured > 0
      ? measured
      : estimatePreviewChunkHeight(chunk.html, width)
    heights[index] = height
    total += height
  }
  offsets[chunks.length] = total

  return { offsets, heights, total, indexByKey }
}

export function findVirtualPreviewIndexAtOffset(offsets: number[], value: number) {
  let low = 0
  let high = offsets.length - 2
  let result = 0
  while (low <= high) {
    const middle = (low + high) >> 1
    if (offsets[middle] <= value) {
      result = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return result
}

export function getVirtualPreviewRange(
  layout: VirtualPreviewLayout,
  scrollTop: number,
  viewportHeight: number,
  overscan = VIRTUAL_PREVIEW_OVERSCAN,
) {
  const count = layout.heights.length
  if (count === 0) return { start: 0, end: 0 }

  const start = findVirtualPreviewIndexAtOffset(layout.offsets, Math.max(0, scrollTop - overscan))
  const end = Math.min(count, findVirtualPreviewIndexAtOffset(layout.offsets, scrollTop + viewportHeight + overscan) + 1)
  return { start, end: Math.max(start + 1, end) }
}
