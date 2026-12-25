export type ThinkingLevel = "off" | "low" | "medium" | "high" | "max"
export type AiProtocol = "openai-chat" | "openai-responses" | "anthropic-messages" | "gemini"

export interface AiModel {
  id: string
  name: string
  context: string
  maxOutput: string
  imageInput: boolean
  reasoning: boolean
}

export interface AiProvider {
  id: string
  displayName: string
  protocol: AiProtocol
  baseUrl: string
  apiKey: string
  envName?: string
  models: AiModel[]
}

export interface AiConfig {
  version: 2
  activeModelId: string | null
  providers: AiProvider[]
  customSystemPrompt: string
}

export interface ToolCall {
  id: string
  type: "function"
  function: {
    name: string
    arguments: string
  }
}

export interface ChatExtra {
  signature?: string
  redactedThinking?: string
  responsesItems?: unknown[]
  geminiParts?: Array<Record<string, unknown>>
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool"
  content: string
  reasoning_content?: string
  tool_calls?: ToolCall[]
  tool_call_id?: string
  extra?: ChatExtra
}

export interface SelectionChip {
  name: string
  path: string | null
  startLine: number
  endLine: number
  text: string
}

export const AI_HTTP_EVENT = "radishmd://ai-http"
export const AI_PANEL_DEFAULT_WIDTH = 352

export interface ContextUsage {
  input: number
  cached: number
}
export const THINKING_LEVELS: ThinkingLevel[] = ["off", "low", "medium", "high", "max"]

export function emptyAiConfig(): AiConfig {
  return { version: 2, activeModelId: null, providers: [], customSystemPrompt: "" }
}

export function modelKey(providerId: string, modelId: string) {
  return `${providerId}/${modelId}`
}

export function findActiveModel(config: AiConfig, activeModelId = config.activeModelId) {
  if (!activeModelId) return null
  for (const provider of config.providers) {
    for (const model of provider.models) {
      if (modelKey(provider.id, model.id) === activeModelId) return { provider, model }
    }
  }
  const [providerId, modelId] = activeModelId.split("/")
  const provider = config.providers.find((item) => item.id === providerId)
  const model = provider?.models.find((item) => item.id === modelId)
  return provider && model ? { provider, model } : null
}

export function chipLabel(chip: SelectionChip) {
  const lines = chip.startLine === chip.endLine ? `${chip.startLine}` : `${chip.startLine}-${chip.endLine}`
  return `[${chip.name}:${lines}]`
}
