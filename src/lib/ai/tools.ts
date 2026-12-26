import { readFileSnapshot, useEditorStore, type FileNode } from "@/lib/editor-store"
import { getFileKind } from "@/lib/file-kind"

const MAX_LINES = 200
const MAX_CHARS = 16000

export const READ_DOCUMENT_TOOL = {
  type: "function",
  function: {
    name: "read_document",
    description: "读取已打开文档的一段正文。用户选区不够、或问题依赖上下文时调用。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "文档路径。省略则读当前文档。" },
        start_line: { type: "integer", description: "起始行，从 1 开始。" },
        end_line: { type: "integer", description: "结束行，包含该行。" },
      },
    },
  },
}

export const AI_TOOLS = [READ_DOCUMENT_TOOL]

export interface ToolResult {
  content: string
  note: string
}

function findFile(path?: string): FileNode | null {
  const state = useEditorStore.getState()
  if (!path) {
    return state.activeFileId ? state.findNodeById(state.activeFileId) : null
  }
  return state.findNodeByPath(path)
}

export async function readDocument(args: { path?: string; start_line?: number; end_line?: number }): Promise<ToolResult> {
  const file = findFile(args.path)
  if (!file || file.type !== "file") {
    return { content: "文档未打开", note: "文档未打开" }
  }
  const kind = file.kind ?? getFileKind(file.filePath)
  if (kind === "pdf" || kind === "epub") {
    return { content: "该文件不是可读取的文本文档", note: "该文件不是可读取的文本文档" }
  }

  const state = useEditorStore.getState()
  let text = file.id === state.activeFileId ? state.content : file.content
  const unloaded = text == null || (text === "" && file.sourceModified == null && !file.isDirty && !file.isNew)
  if (unloaded && file.filePath) {
    text = (await readFileSnapshot(file.filePath)).content
  }
  if (text == null) {
    return { content: "文档未打开", note: "文档未打开" }
  }

  const lines = text.replace(/\r\n?/g, "\n").split("\n")
  const start = Math.min(Math.max(lines.length, 1), Math.max(1, Math.floor(args.start_line || 1)))
  const requestedEnd = Math.floor(args.end_line || start + MAX_LINES - 1)
  let end = Math.min(lines.length, Math.max(start, requestedEnd))
  let truncated = false
  if (end - start + 1 > MAX_LINES) {
    end = start + MAX_LINES - 1
    truncated = true
  }

  const numbered: string[] = []
  let chars = 0
  let last = start - 1
  for (let line = start; line <= end; line += 1) {
    const row = `${line}| ${lines[line - 1]}`
    const separator = numbered.length > 0 ? 1 : 0
    if (chars + separator + row.length > MAX_CHARS) {
      if (numbered.length === 0) {
        numbered.push(row.slice(0, MAX_CHARS))
        last = line
      }
      truncated = true
      break
    }
    numbered.push(row)
    chars += separator + row.length
    last = line
  }

  const where = `${file.name}:${start}-${last}`
  const tail = truncated ? `\n已截断，实际返回 ${where}` : ""
  return {
    content: `${file.name} ${file.filePath || "未保存"}\n${numbered.join("\n")}${tail}`,
    note: `已读取 ${where}`,
  }
}

export async function runTool(name: string, rawArgs: string): Promise<ToolResult> {
  if (name !== "read_document") {
    return { content: `未知工具 ${name}`, note: `未知工具 ${name}` }
  }
  let args: { path?: string; start_line?: number; end_line?: number } = {}
  if (rawArgs.trim()) {
    try {
      args = JSON.parse(rawArgs) as typeof args
    } catch {
      return { content: "工具参数不是合法 JSON", note: "工具参数无效" }
    }
  }
  return readDocument(args)
}
