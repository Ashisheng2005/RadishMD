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

const MODEL_CONTEXT_WINDOWS: Record<string, string> = {
  "gpt-4.1": "1047576",
  "gpt-4.1-mini": "1047576",
  "o4-mini": "200000",
  "claude-sonnet-4-5": "200000",
  "claude-haiku-4-5": "200000",
  "deepseek-chat": "131072",
  "deepseek-reasoner": "131072",
  "qwen-plus": "1000000",
  "qwen-turbo": "1000000",
  "qwen3-max": "262144",
  "kimi-k2": "262144",
  "moonshot-v1-8k": "8192",
  "gemini-2.5-flash": "1048576",
  "gemini-2.5-pro": "1048576",
}

export function catalogContext(modelId: string) {
  return MODEL_CONTEXT_WINDOWS[modelId] ?? ""
}

export function catalogModel(id: string, reasoning = true): AiModel {
  return { id, name: id, context: catalogContext(id), maxOutput: "", imageInput: false, reasoning }
}

export const PROTOCOLS: Array<{ id: AiProtocol; label: string }> = [
  { id: "openai-chat", label: "OpenAI Chat Completions" },
  { id: "openai-responses", label: "OpenAI Responses" },
  { id: "anthropic-messages", label: "Anthropic Messages" },
  { id: "gemini", label: "Gemini API" },
]
