export type ThinkingLevel = "off" | "low" | "medium" | "high"

export interface AiProfile {
  id: string
  baseUrl: string
  modelName: string
  apiKey: string
}

export interface AiConfig {
  version: 1
  activeId: string | null
  profiles: AiProfile[]
}

export interface ToolCall {
  id: string
  type: "function"
  function: {
    name: string
    arguments: string
  }
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool"
  content: string
  reasoning_content?: string
  tool_calls?: ToolCall[]
  tool_call_id?: string
}

export interface SelectionChip {
  name: string
  path: string | null
  startLine: number
  endLine: number
  text: string
}

export interface AiChunk {
  requestId: string
  kind: "content" | "reasoning" | "tool_delta" | "done" | "error"
  text?: string | null
  finishReason?: string | null
  toolCall?: {
    index: number
    id: string
    name: string
    argumentsDelta: string
  } | null
}

export const AI_CHUNK_EVENT = "radishmd://ai-chunk"
export const AI_PANEL_WIDTH = "22rem"

export function emptyAiConfig(): AiConfig {
  return { version: 1, activeId: null, profiles: [] }
}

export function chipLabel(chip: SelectionChip) {
  const lines = chip.startLine === chip.endLine ? `${chip.startLine}` : `${chip.startLine}-${chip.endLine}`
  return `[${chip.name}:${lines}]`
}

export function profileOptionLabel(profile: AiProfile) {
  let host = profile.baseUrl
  try {
    host = new URL(profile.baseUrl).host
  } catch {
    host = profile.baseUrl.slice(0, 24)
  }
  return host ? `${profile.modelName} · ${host}` : profile.modelName
}
