import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { loadAiConfig, probeAiProfile, saveAiConfig } from "@/lib/ai/config"
import { isTauriRuntime } from "@/lib/runtime"
import type { AiConfig, AiProfile } from "@/lib/ai/types"

const EMPTY_FORM = { baseUrl: "", modelName: "", apiKey: "" }

function errorText(error: unknown) {
  if (typeof error === "string") return error
  if (error instanceof Error) return error.message
  return "请求失败"
}

export function AiSettings() {
  const [config, setConfig] = useState<AiConfig | null>(null)
  const [form, setForm] = useState(EMPTY_FORM)
  const [status, setStatus] = useState<Record<string, string>>({})
  const [busyId, setBusyId] = useState<string | null>(null)
  const desktop = isTauriRuntime()

  useEffect(() => {
    void loadAiConfig().then(setConfig)
  }, [])

  const persist = async (next: AiConfig) => {
    setConfig(next)
    await saveAiConfig(next)
    window.dispatchEvent(new Event("radishmd-ai-config"))
  }

  const saveProfile = async () => {
    if (!config) return
    const baseUrl = form.baseUrl.trim().replace(/\/+$/, "")
    const modelName = form.modelName.trim()
    if (!baseUrl || !modelName || !form.apiKey.trim()) return
    const profile: AiProfile = { id: crypto.randomUUID(), baseUrl, modelName, apiKey: form.apiKey }
    try {
      await persist({ version: 1, activeId: profile.id, profiles: [...config.profiles, profile] })
      setForm(EMPTY_FORM)
    } catch (error) {
      setStatus((current) => ({ ...current, form: errorText(error) }))
    }
  }

  const removeProfile = async (id: string) => {
    if (!config) return
    const profiles = config.profiles.filter((item) => item.id !== id)
    const activeId = config.activeId === id ? profiles[0]?.id ?? null : config.activeId
    await persist({ version: 1, activeId, profiles })
  }

  const testProfile = async (profile: AiProfile) => {
    setBusyId(profile.id)
    try {
      await probeAiProfile(profile)
      setStatus((current) => ({ ...current, [profile.id]: "可用" }))
    } catch (error) {
      setStatus((current) => ({ ...current, [profile.id]: errorText(error).slice(0, 200) }))
    } finally {
      setBusyId(null)
    }
  }

  if (!desktop) {
    return <p className="text-sm text-muted-foreground">需要桌面版</p>
  }
  if (!config) {
    return <p className="text-sm text-muted-foreground">正在读取配置</p>
  }

  return (
    <div className="max-w-lg space-y-4">
      {config.profiles.length === 0 ? (
        <p className="text-sm text-muted-foreground">还没有模型配置。</p>
      ) : (
        <ul className="space-y-2">
          {config.profiles.map((profile) => (
            <li key={profile.id} className="rounded-lg border bg-muted/20 p-3">
              <div className="text-sm font-medium text-foreground">{profile.modelName}</div>
              <div className="mt-1 truncate text-xs text-muted-foreground">{profile.baseUrl}</div>
              {status[profile.id] && <p className="mt-2 text-xs text-foreground">{status[profile.id]}</p>}
              <div className="mt-2 flex gap-2">
                <Button type="button" size="sm" variant="outline" disabled={busyId === profile.id} onClick={() => void testProfile(profile)}>
                  {busyId === profile.id ? "测试中" : "测试"}
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => void removeProfile(profile.id)}>
                  删除
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="space-y-2">
        <Input value={form.baseUrl} placeholder="baseUrl，含 /v1" onChange={(event) => setForm((current) => ({ ...current, baseUrl: event.target.value }))} />
        <Input value={form.modelName} placeholder="modelName" onChange={(event) => setForm((current) => ({ ...current, modelName: event.target.value }))} />
        <Input type="password" value={form.apiKey} placeholder="apiKey" autoComplete="off" onChange={(event) => setForm((current) => ({ ...current, apiKey: event.target.value }))} />
        <Button type="button" size="sm" onClick={() => void saveProfile()}>保存</Button>
        {status.form && <p className="text-xs text-red-500">{status.form}</p>}
      </div>
    </div>
  )
}
