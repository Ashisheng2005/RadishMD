import { invoke } from "@tauri-apps/api/core"
import { isTauriRuntime } from "@/lib/runtime"
import { catalogModel } from "./catalog"
import { emptyAiConfig, modelKey, type AiConfig, type AiModel, type AiProtocol, type AiProvider } from "./types"

interface LegacyProfile {
  id: string
  baseUrl: string
  modelName: string
  apiKey: string
}

function isProtocol(value: unknown): value is AiProtocol {
  return value === "openai-chat" || value === "openai-responses" || value === "anthropic-messages" || value === "gemini"
}

function parseModel(value: unknown): AiModel | null {
  if (!value || typeof value !== "object") return null
  const model = value as Partial<AiModel>
  if (typeof model.id !== "string" || !model.id) return null
  return {
    id: model.id,
    name: typeof model.name === "string" && model.name ? model.name : model.id,
    context: typeof model.context === "string" ? model.context.trim() : "",
    maxOutput: typeof model.maxOutput === "string" ? model.maxOutput : "",
    imageInput: model.imageInput === true,
    reasoning: model.reasoning !== false,
  }
}

function parseProvider(value: unknown): AiProvider | null {
  if (!value || typeof value !== "object") return null
  const provider = value as Partial<AiProvider>
  if (typeof provider.id !== "string" || !isProtocol(provider.protocol) || typeof provider.baseUrl !== "string") return null
  const models = Array.isArray(provider.models) ? provider.models.map(parseModel).filter((item): item is AiModel => item !== null) : []
  return {
    id: provider.id,
    displayName: typeof provider.displayName === "string" ? provider.displayName : provider.id,
    protocol: provider.protocol,
    baseUrl: provider.baseUrl.replace(/\/+$/, ""),
    apiKey: typeof provider.apiKey === "string" ? provider.apiKey : "",
    envName: typeof provider.envName === "string" ? provider.envName : undefined,
    models,
  }
}

function fromLegacy(raw: string): AiConfig {
  const parsed = JSON.parse(raw) as { version?: number; activeId?: string | null; profiles?: LegacyProfile[] }
  const profiles = Array.isArray(parsed.profiles) ? parsed.profiles.filter((item) => item && typeof item.id === "string" && typeof item.modelName === "string") : []
  const providers = profiles.map((profile) => ({
    id: profile.id,
    displayName: profile.modelName,
    protocol: "openai-chat" as const,
    baseUrl: String(profile.baseUrl || "").replace(/\/+$/, ""),
    apiKey: profile.apiKey || "",
    models: [catalogModel(profile.modelName)],
  }))
  const active = profiles.find((item) => item.id === parsed.activeId) ?? profiles[0]
  return {
    version: 2,
    activeModelId: active ? modelKey(active.id, active.modelName) : null,
    providers,
    customSystemPrompt: "",
  }
}

export function parseAiConfig(raw: string | null | undefined): AiConfig {
  if (!raw) return emptyAiConfig()
  try {
    const parsed = JSON.parse(raw) as { version?: number }
    if (parsed.version === 1) return fromLegacy(raw)
    if (parsed.version !== 2) return emptyAiConfig()
    const body = parsed as Partial<AiConfig>
    const providers = Array.isArray(body.providers) ? body.providers.map(parseProvider).filter((item): item is AiProvider => item !== null) : []
    const activeModelId = providers.some((provider) => provider.models.some((model) => modelKey(provider.id, model.id) === body.activeModelId))
      ? body.activeModelId ?? null
      : null
    const customSystemPrompt = typeof body.customSystemPrompt === "string" ? body.customSystemPrompt : ""
    return { version: 2, activeModelId, providers, customSystemPrompt }
  } catch {
    return emptyAiConfig()
  }
}

export async function loadAiConfig() {
  if (!isTauriRuntime()) return emptyAiConfig()
  const raw = await invoke<string | null>("load_ai_config")
  return parseAiConfig(raw)
}

export async function saveAiConfig(config: AiConfig) {
  if (!isTauriRuntime()) throw new Error("需要桌面版")
  await invoke("save_ai_config", { content: JSON.stringify({ ...config, version: 2 }) })
}

let configUpdateQueue: Promise<unknown> = Promise.resolve()

export function updateAiConfig(update: (current: AiConfig) => AiConfig): Promise<AiConfig> {
  const write = configUpdateQueue.catch(() => undefined).then(async () => {
    const current = await loadAiConfig()
    const next = update(current)
    await saveAiConfig(next)
    return next
  })
  configUpdateQueue = write
  return write
}

export async function envPresent(name: string) {
  if (!isTauriRuntime() || !name) return false
  return invoke<boolean>("ai_env_present", { name })
}
