import type { AiModel, AiProtocol } from "./types"

export interface CatalogVendor {
  id: string
  label: string
  protocol: AiProtocol
  baseUrl: string
  envName: string
  models: string[]
}

export const CATALOG: CatalogVendor[] = [
  { id: "openai", label: "OpenAI", protocol: "openai-chat", baseUrl: "https://api.openai.com/v1", envName: "OPENAI_API_KEY", models: ["gpt-4.1", "gpt-4.1-mini", "o4-mini"] },
  { id: "anthropic", label: "Anthropic", protocol: "anthropic-messages", baseUrl: "https://api.anthropic.com", envName: "ANTHROPIC_API_KEY", models: ["claude-sonnet-4-5", "claude-haiku-4-5"] },
  { id: "deepseek", label: "DeepSeek", protocol: "openai-chat", baseUrl: "https://api.deepseek.com", envName: "DEEPSEEK_API_KEY", models: ["deepseek-chat", "deepseek-reasoner"] },
  { id: "qwen", label: "Qwen", protocol: "openai-chat", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", envName: "DASHSCOPE_API_KEY", models: ["qwen-plus", "qwen-turbo", "qwen3-max"] },
  { id: "kimi", label: "Kimi", protocol: "openai-chat", baseUrl: "https://api.moonshot.cn/v1", envName: "MOONSHOT_API_KEY", models: ["kimi-k2", "moonshot-v1-8k"] },
  { id: "gemini", label: "Gemini", protocol: "gemini", baseUrl: "https://generativelanguage.googleapis.com", envName: "GEMINI_API_KEY", models: ["gemini-2.5-flash", "gemini-2.5-pro"] },
]

export const DEFAULT_CONTEXT_WINDOW = "1M"

export function catalogModel(id: string, reasoning = true): AiModel {
  return { id, name: id, context: "", maxOutput: "", imageInput: false, reasoning }
}

export const PROTOCOLS: Array<{ id: AiProtocol; label: string }> = [
  { id: "openai-chat", label: "OpenAI Chat Completions" },
  { id: "openai-responses", label: "OpenAI Responses" },
  { id: "anthropic-messages", label: "Anthropic Messages" },
  { id: "gemini", label: "Gemini API" },
]
