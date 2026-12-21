import { useEditorStore } from "@/lib/editor-store"
import { chipLabel, type SelectionChip } from "./types"

function lineRange(text: string, start: number, end: number) {
  const from = Math.min(start, end)
  const to = Math.max(start, end)
  const startLine = text.slice(0, from).split("\n").length
  const endLine = text.slice(0, Math.max(from, to - 1)).split("\n").length
  return { startLine, endLine }
}

function chipFrom(name: string, path: string | undefined, startLine: number, endLine: number, text: string): SelectionChip | null {
  const quote = text.replace(/\r\n?/g, "\n").trim()
  if (!quote) return null
  return {
    name: name || "未命名",
    path: path || null,
    startLine,
    endLine: Math.max(startLine, endLine),
    text: quote,
  }
}

function fromTextarea(textarea: HTMLTextAreaElement, baseLine: number, name: string, path: string | undefined) {
  if (textarea.selectionStart === textarea.selectionEnd) return null
  const selected = textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)
  const range = lineRange(textarea.value, textarea.selectionStart, textarea.selectionEnd)
  return chipFrom(name, path, baseLine + range.startLine - 1, baseLine + range.endLine - 1, selected)
}

function fromPreview(name: string, path: string | undefined) {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null
  const node = selection.anchorNode instanceof Element ? selection.anchorNode : selection.anchorNode?.parentElement
  const preview = node?.closest("[data-markdown-preview]")
  if (!preview) return null
  const source = node?.closest("[data-source-line]")
  const sourceLine = Number.parseInt(source?.getAttribute("data-source-line") || "", 10)
  if (!Number.isFinite(sourceLine)) return null
  const text = selection.toString()
  const extraLines = Math.max(0, text.replace(/\r\n?/g, "\n").split("\n").length - 1)
  const startLine = sourceLine + 1
  return chipFrom(name, path, startLine, startLine + extraLines, text)
}

export function captureSelection(): SelectionChip | null {
  const state = useEditorStore.getState()
  const file = state.activeFileId ? state.findNodeById(state.activeFileId) : null
  const name = file?.name || "未命名"
  const path = file?.filePath

  const active = document.activeElement
  if (active instanceof HTMLTextAreaElement && active.matches("[data-editor-textarea]")) {
    return fromTextarea(active, 1, name, path)
  }

  if (active instanceof HTMLTextAreaElement) {
    const block = active.closest("[data-source-line]")
    const sourceLine = Number.parseInt(block?.getAttribute("data-source-line") || "", 10)
    if (Number.isFinite(sourceLine)) {
      return fromTextarea(active, sourceLine + 1, name, path)
    }
  }

  return fromPreview(name, path)
}

export function userMessageContent(typed: string, chip: SelectionChip | null) {
  const question = typed.trim()
  if (!chip) return question
  const where = chip.path || "未保存"
  const quote = `引用 ${chipLabel(chip)}（${where}）\n${chip.text}`
  return question ? `${quote}\n\n${question}` : quote
}
