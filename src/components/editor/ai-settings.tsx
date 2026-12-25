import { useEffect, useState } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { loadAiConfig, saveAiConfig } from "@/lib/ai/config"
import { probeProvider } from "@/lib/ai/protocols"
import { isTauriRuntime } from "@/lib/runtime"
import { modelKey, type AiConfig, type AiProvider } from "@/lib/ai/types"
import { AiProviderDialog } from "./ai-provider-dialog"

const SYSTEM_PROMPT_MAX_LENGTH = 4000

function errorText(error: unknown) {
  if (typeof error === "string") return error
  if (error instanceof Error) return error.message
  return "请求失败"
}

export function AiSettings() {
  const [config, setConfig] = useState<AiConfig | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [editing, setEditing] = useState<AiProvider | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [status, setStatus] = useState<Record<string, string>>({})
  const [systemPromptDraft, setSystemPromptDraft] = useState("")
  const [savingSystemPrompt, setSavingSystemPrompt] = useState(false)
  const desktop = isTauriRuntime()

  const reload = () => {
    setLoadError(null)
    void loadAiConfig()
      .then((next) => {
        setConfig(next)
        setSystemPromptDraft(next.customSystemPrompt)
        setLoadError(null)
      })
      .catch((error) => {
        setLoadError(errorText(error))
      })
  }

  useEffect(() => {
    reload()
  }, [])

  const persist = async (next: AiConfig) => {
    await saveAiConfig(next)
    setConfig(next)
    window.dispatchEvent(new Event("radishmd-ai-config"))
  }

  const saveProvider = async (provider: AiProvider) => {
    if (!config) return
    const exists = config.providers.some((item) => item.id === provider.id)
    if (!editing && exists) throw new Error(`提供商 ID「${provider.id}」已存在，请更换 ID`)
    const providers = exists
      ? config.providers.map((item) => item.id === provider.id ? provider : item)
      : [...config.providers, provider]
    const activeModelId = config.activeModelId && providers.some((item) => item.models.some((model) => modelKey(item.id, model.id) === config.activeModelId))
      ? config.activeModelId
      : modelKey(provider.id, provider.models[0].id)
    await persist({ ...config, activeModelId, providers })
  }

  const removeProvider = async (id: string) => {
    if (!config) return
    const providers = config.providers.filter((item) => item.id !== id)
    const activeModelId = providers.some((item) => item.models.some((model) => modelKey(item.id, model.id) === config.activeModelId))
      ? config.activeModelId
      : providers[0]?.models[0] ? modelKey(providers[0].id, providers[0].models[0].id) : null
    try {
      await persist({ ...config, activeModelId, providers })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "保存模型配置失败")
    }
  }

  const saveSystemPrompt = async () => {
    if (!config) return
    setSavingSystemPrompt(true)
    try {
      await persist({ ...config, customSystemPrompt: systemPromptDraft })
      toast.success("系统提示词已保存")
    } catch (error) {
      toast.error(errorText(error))
    } finally {
      setSavingSystemPrompt(false)
    }
  }

  const systemPromptDirty = config !== null && systemPromptDraft !== config.customSystemPrompt

  const testProvider = async (provider: AiProvider) => {
    const model = provider.models[0]
    if (!model) return
    try {
      await probeProvider(provider, model.id)
      setStatus((current) => ({ ...current, [provider.id]: "可用" }))
    } catch (error) {
      setStatus((current) => ({ ...current, [provider.id]: errorText(error).slice(0, 200) }))
    }
  }

  if (!desktop) return <p className="text-sm text-muted-foreground">需要桌面版</p>
  if (!config) {
    if (!loadError) return <p className="text-sm text-muted-foreground">正在读取配置</p>
    return (
      <div className="space-y-2">
        <p className="text-sm text-destructive">读取配置失败：{loadError}</p>
        <Button type="button" size="sm" variant="outline" onClick={reload}>重试</Button>
      </div>
    )
  }

  return (
    <div className="max-w-lg space-y-4">
      <div className="space-y-2 rounded-lg border bg-muted/20 p-3">
        <label htmlFor="ai-custom-system-prompt" className="block text-sm font-medium">系统提示词</label>
        <p className="text-xs text-muted-foreground">
          对所有模型生效。内置系统指令固定在请求最前面，这里的内容会追加在其后，仅影响之后的请求，不会显示在聊天记录中。
        </p>
        <Textarea
          id="ai-custom-system-prompt"
          value={systemPromptDraft}
          rows={4}
          maxLength={SYSTEM_PROMPT_MAX_LENGTH}
          placeholder="例如：请使用简洁、专业的中文回答，先给结论再说明原因。"
          className="min-h-24 resize-y bg-background text-sm"
          onChange={(event) => setSystemPromptDraft(event.target.value)}
        />
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">
            {systemPromptDraft.length}/{SYSTEM_PROMPT_MAX_LENGTH}{systemPromptDirty ? " · 未保存" : ""}
          </span>
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!systemPromptDraft || savingSystemPrompt}
              onClick={() => setSystemPromptDraft("")}
            >
              清空
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!systemPromptDirty || savingSystemPrompt}
              onClick={() => void saveSystemPrompt()}
            >
              {savingSystemPrompt ? "保存中" : "保存提示词"}
            </Button>
          </div>
        </div>
      </div>
      {config.providers.length === 0 && <p className="text-sm text-muted-foreground">还没有提供商。</p>}
      {config.providers.map((provider) => (
        <div key={provider.id} className="rounded-lg border bg-muted/20 p-3">
          <button type="button" className="text-left" onClick={() => { setEditing(provider); setDialogOpen(true) }}>
            <div className="text-sm font-medium">{provider.displayName}</div>
            <div className="mt-1 truncate text-xs text-muted-foreground">{provider.baseUrl}</div>
            <div className="mt-1 text-xs text-muted-foreground">{provider.models.map((model) => model.name).join("、")}</div>
          </button>
          {status[provider.id] && <p className="mt-2 text-xs">{status[provider.id]}</p>}
          <div className="mt-2 flex gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => void testProvider(provider)}>测试</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => void removeProvider(provider.id)}>删除</Button>
          </div>
        </div>
      ))}
      <Button type="button" size="sm" onClick={() => { setEditing(null); setDialogOpen(true) }}>添加提供商</Button>
      <AiProviderDialog open={dialogOpen} initial={editing} onOpenChange={setDialogOpen} onSave={saveProvider} />
    </div>
  )
}
