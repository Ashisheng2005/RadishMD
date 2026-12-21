import { invoke } from "@tauri-apps/api/core"
import { isTauriRuntime } from "@/lib/runtime"
import { emptyAiConfig, type AiConfig, type AiProfile } from "./types"

export function parseAiConfig(raw: string | null | undefined): AiConfig {
  if (!raw) return emptyAiConfig()
  try {
    const parsed = JSON.parse(raw) as Partial<AiConfig>
    if (parsed.version !== 1 || !Array.isArray(parsed.profiles)) return emptyAiConfig()
    const profiles = parsed.profiles.filter((item): item is AiProfile => {
      return Boolean(item && typeof item.id === "string" && typeof item.baseUrl === "string" && typeof item.modelName === "string" && typeof item.apiKey === "string")
    })
    const activeId = profiles.some((item) => item.id === parsed.activeId) ? parsed.activeId ?? null : profiles[0]?.id ?? null
    return { version: 1, activeId, profiles }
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
  if (!isTauriRuntime()) {
    throw new Error("需要桌面版")
  }
  await invoke("save_ai_config", { content: JSON.stringify(config) })
}

export async function probeAiProfile(profile: Pick<AiProfile, "baseUrl" | "modelName" | "apiKey">) {
  if (!isTauriRuntime()) {
    throw new Error("需要桌面版")
  }
  await invoke("ai_probe_provider", {
    profile: {
      baseUrl: profile.baseUrl.trim().replace(/\/+$/, ""),
      modelName: profile.modelName.trim(),
      apiKey: profile.apiKey,
    },
  })
}
