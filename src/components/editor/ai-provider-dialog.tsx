import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { CATALOG, DEFAULT_CONTEXT_WINDOW, PROTOCOLS, catalogModel } from "@/lib/ai/catalog"
import { envPresent } from "@/lib/ai/config"
import { listProviderModels } from "@/lib/ai/protocols"
import type { AiModel, AiProtocol, AiProvider } from "@/lib/ai/types"

type Tab = "builtin" | "custom"

function blankModel(): AiModel {
  return { id: "", name: "", context: "", maxOutput: "", imageInput: false, reasoning: false }
}

export function AiProviderDialog({
  open,
  initial,
  onOpenChange,
  onSave,
}: {
  open: boolean
  initial: AiProvider | null
  onOpenChange: (open: boolean) => void
  onSave: (provider: AiProvider) => Promise<void>
}) {
  const [tab, setTab] = useState<Tab>("builtin")
  const [vendorId, setVendorId] = useState(CATALOG[0].id)
  const [providerId, setProviderId] = useState("")
  const [displayName, setDisplayName] = useState("")
  const [protocol, setProtocol] = useState<AiProtocol>("openai-chat")
  const [baseUrl, setBaseUrl] = useState(CATALOG[0].baseUrl)
  const [apiKey, setApiKey] = useState("")
  const [envName, setEnvName] = useState(CATALOG[0].envName)
  const [envOk, setEnvOk] = useState(false)
  const [advanced, setAdvanced] = useState(false)
  const [models, setModels] = useState<AiModel[]>([])
  const [available, setAvailable] = useState<string[]>([])
  const [picked, setPicked] = useState<string[]>([])
  const [draft, setDraft] = useState<AiModel | null>(null)
  const [busy, setBusy] = useState("")
  const [error, setError] = useState("")
  const vendor = CATALOG.find((item) => item.id === vendorId) || CATALOG[0]
  const editing = Boolean(initial)

  useEffect(() => {
    if (!open) return
    const builtin = initial ? CATALOG.find((item) => item.envName === initial.envName) : undefined
    const nextTab: Tab = initial && !builtin ? "custom" : "builtin"
    const defaultVendor = builtin || CATALOG[0]
    setTab(nextTab)
    setVendorId(defaultVendor.id)
    setProviderId(initial?.id || "")
    setDisplayName(initial?.displayName || "")
    setProtocol(initial?.protocol || (nextTab === "builtin" ? defaultVendor.protocol : "openai-chat"))
    setBaseUrl(initial?.baseUrl || (nextTab === "builtin" ? defaultVendor.baseUrl : ""))
    setApiKey(initial?.apiKey || "")
    setEnvName(nextTab === "builtin" ? initial?.envName || defaultVendor.envName : "")
    setEnvOk(false)
    setModels(initial?.models || [])
    setAvailable([])
    setPicked([])
    setDraft(null)
    setError("")
    setAdvanced(false)
    setBusy("")
  }, [open, initial])

  useEffect(() => {
    if (!open || tab !== "builtin" || !envName) {
      setEnvOk(false)
      return
    }
    let alive = true
    void envPresent(envName).then((present) => {
      if (alive) setEnvOk(present)
    }).catch(() => {
      if (alive) setEnvOk(false)
    })
    return () => {
      alive = false
    }
  }, [envName, open, tab])

  const selectTab = (next: Tab) => {
    if (next === tab || editing) return
    setError("")
    setAvailable([])
    setPicked([])
    setDraft(null)
    setModels([])
    setAdvanced(false)
    setBusy("")
    setEnvOk(false)
    if (next === "custom") {
      setTab("custom")
      setProviderId("")
      setDisplayName("")
      setProtocol("openai-chat")
      setBaseUrl("")
      setEnvName("")
      return
    }
    const nextVendor = CATALOG.find((item) => item.id === vendorId) || CATALOG[0]
    setTab("builtin")
    setVendorId(nextVendor.id)
    setDisplayName("")
    setProtocol(nextVendor.protocol)
    setBaseUrl(nextVendor.baseUrl)
    setEnvName(nextVendor.envName)
  }

  const fetchModels = async () => {
    setBusy("fetch")
    setError("")
    const fallbackModelId = models[0]?.id || draft?.id || (tab === "builtin" ? vendor.models[0] : undefined)
    try {
      const ids = await listProviderModels({
        id: providerId || "draft",
        displayName,
        protocol,
        baseUrl: baseUrl.trim(),
        apiKey,
        envName: tab === "builtin" ? envName : undefined,
        models: [],
      }, fallbackModelId)
      setAvailable(ids)
      setPicked([])
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "获取失败")
    } finally {
      setBusy("")
    }
  }

  const save = async () => {
    const id = (initial?.id || (tab === "custom" ? providerId : vendor.id)).trim()
    if (!/^[a-z][a-z0-9-]*$/.test(id)) {
      setError("Provider ID 需以小写字母开头，且只能包含小写字母、数字和连字符")
      return
    }
    const normalizedBaseUrl = baseUrl.trim().replace(/\/+$/, "")
    if (!normalizedBaseUrl) {
      setError("请填写 API 地址")
      return
    }
    const host = normalizedBaseUrl.toLowerCase()
    const defaultReasoning = protocol !== "openai-chat" || host.includes("deepseek") || host.includes("dashscope") || host.includes("aliyuncs")
    const selected = picked.map((item) => catalogModel(item, defaultReasoning))
    const nextModels = [...models, ...selected.filter((item) => !models.some((saved) => saved.id === item.id))]
    if (!nextModels.length && tab === "builtin") {
      vendor.models.forEach((item) => {
        if (!nextModels.some((saved) => saved.id === item)) nextModels.push(catalogModel(item, defaultReasoning))
      })
    }
    if (!nextModels.length) {
      setError("请添加至少一个模型")
      return
    }
    setBusy("save")
    try {
      await onSave({
        id,
        displayName: displayName.trim() || (tab === "builtin" ? vendor.label : id),
        protocol,
        baseUrl: normalizedBaseUrl,
        apiKey,
        envName: tab === "builtin" ? envName : undefined,
        models: nextModels.filter((item) => item.id),
      })
      onOpenChange(false)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "保存失败")
    } finally {
      setBusy("")
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100vh-4rem)] overflow-y-auto sm:max-w-[640px]">
        <DialogHeader>
          <DialogTitle>{initial ? "编辑提供商" : "添加提供商"}</DialogTitle>
        </DialogHeader>
        <div className="flex gap-2" role="tablist" aria-label="提供商类型">
          {(["builtin", "custom"] as const).map((item) => (
            <Button
              key={item}
              type="button"
              role="tab"
              aria-selected={tab === item}
              size="sm"
              variant={tab === item ? "secondary" : "ghost"}
              disabled={editing && tab !== item}
              onClick={() => selectTab(item)}
            >
              {item === "builtin" ? "第三方模型提供商" : "自定义模型 API"}
            </Button>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">
          {tab === "builtin"
            ? "从内置目录中选择 OpenAI、Anthropic、DeepSeek、Qwen、Kimi、Gemini，填入 API 密钥即可使用。"
            : "连接中转站、自部署服务或其他兼容接口。需要填写 API 地址、协议和模型。"}
        </p>
        {tab === "builtin" ? (
          <label className="block space-y-1 text-sm">
            提供商
            <select className="h-9 w-full rounded-md border border-input bg-transparent px-2" value={vendorId} onChange={(event) => {
              const next = CATALOG.find((item) => item.id === event.target.value) || CATALOG[0]
              setVendorId(next.id)
              setBaseUrl(next.baseUrl)
              setProtocol(next.protocol)
              setEnvName(next.envName)
              setEnvOk(false)
              setDisplayName(next.label)
              setModels([])
              setAvailable([])
              setPicked([])
              setError("")
            }}>
              {CATALOG.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </label>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1 text-sm">
              Provider ID
              <Input value={providerId} disabled={editing} placeholder="acme-gateway" onChange={(event) => setProviderId(event.target.value)} />
              <span className="block text-xs text-muted-foreground">以小写字母开头，用于标识该提供商。</span>
            </label>
            <label className="space-y-1 text-sm">
              显示名称
              <Input value={displayName} placeholder="显示名称" onChange={(event) => setDisplayName(event.target.value)} />
            </label>
          </div>
        )}
        {tab === "custom" && (
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1 text-sm">
              API 协议
              <select className="h-9 w-full rounded-md border border-input bg-transparent px-2" value={protocol} onChange={(event) => setProtocol(event.target.value as AiProtocol)}>
                {PROTOCOLS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
              </select>
            </label>
            <label className="space-y-1 text-sm">
              API 地址
              <Input value={baseUrl} placeholder="https://gateway.example/v1" onChange={(event) => setBaseUrl(event.target.value)} />
            </label>
          </div>
        )}
        <label className="block space-y-1 text-sm">
          API 密钥
          <Input
            type="password"
            value={apiKey}
            autoComplete="off"
            placeholder={tab === "builtin" && envName ? `留空使用环境变量（${envName}）` : "输入 API 密钥"}
            onChange={(event) => setApiKey(event.target.value)}
          />
        </label>
        {tab === "builtin" && !apiKey && !envOk && envName && <p className="text-xs text-amber-500">未检测到环境变量。请填写 API 密钥，或设置环境变量 {envName}。</p>}
        <div className="flex items-center justify-between">
          <span className="text-sm">模型</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!baseUrl.trim() || (tab === "builtin" ? !apiKey && !envOk : !apiKey) || busy === "fetch"}
            onClick={() => void fetchModels()}
          >
            {busy === "fetch" ? "获取中" : "获取可用模型"}
          </Button>
        </div>
        {available.length > 0 && (
          <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border p-2">
            {available.map((id) => (
              <label key={id} className="flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={picked.includes(id)}
                  onChange={(event) => setPicked((current) => event.target.checked ? [...current, id] : current.filter((item) => item !== id))}
                />
                {id}
              </label>
            ))}
          </div>
        )}
        {tab === "builtin" && !models.length && (
          <p className="rounded-md border border-dashed px-3 py-4 text-xs text-muted-foreground">
            正在使用内置目录的全部模型；挑选或添加模型后，只提供列表中的模型。
          </p>
        )}
        {models.map((model, index) => (
          <div key={`${model.id}-${index}`} className="space-y-2 rounded-md border p-3">
            <div className="flex justify-end">
              <Button type="button" size="sm" variant="ghost" onClick={() => setModels((current) => current.filter((_, item) => item !== index))}>删除</Button>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <Input value={model.id} placeholder="模型 ID" onChange={(event) => setModels((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, id: event.target.value } : item))} />
              <Input value={model.name} placeholder="显示名称" onChange={(event) => setModels((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, name: event.target.value } : item))} />
              <Input value={model.context} placeholder={`上下文窗口（留空默认 ${DEFAULT_CONTEXT_WINDOW}）`} onChange={(event) => setModels((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, context: event.target.value } : item))} />
              <Input value={model.maxOutput} placeholder="最大输出 token 数" onChange={(event) => setModels((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, maxOutput: event.target.value } : item))} />
            </div>
            <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked disabled /> 文本</label>
            <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={model.imageInput} onChange={(event) => setModels((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, imageInput: event.target.checked } : item))} /> 图片</label>
            <div className="flex items-center justify-between text-sm">
              推理等级
              <Switch checked={model.reasoning} onCheckedChange={(checked) => setModels((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, reasoning: checked } : item))} />
            </div>
          </div>
        ))}
        {draft && (
          <div className="grid gap-2 sm:grid-cols-2">
            <Input value={draft.id} placeholder="模型 ID" onChange={(event) => setDraft({ ...draft, id: event.target.value })} />
            <Input value={draft.name} placeholder="显示名称" onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
            <Button type="button" size="sm" onClick={() => { if (draft.id) setModels((current) => [...current, draft]); setDraft(null) }}>加入列表</Button>
          </div>
        )}
        <Button type="button" size="sm" variant="outline" onClick={() => setDraft(blankModel())}>+ 添加模型</Button>
        {tab === "builtin" && (
          <div>
            <button type="button" className="text-sm" onClick={() => setAdvanced((value) => !value)}>高级设置 {advanced ? "⌃" : "⌄"}</button>
            {advanced && <label className="mt-2 block space-y-1 text-sm">API 地址<Input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} /></label>}
          </div>
        )}
        {error && <p className="text-xs text-red-500">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>取消</Button>
          <Button type="button" disabled={busy === "save"} onClick={() => void save()}>{tab === "custom" && !initial ? "创建提供商" : "保存"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
