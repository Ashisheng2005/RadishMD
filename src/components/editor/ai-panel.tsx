import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { ArrowUp, Square } from "lucide-react"
import { toast } from "sonner"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cancelChat, runConversation } from "@/lib/ai/chat"
import { DEFAULT_CONTEXT_WINDOW } from "@/lib/ai/catalog"
import type { ChatMessage } from "@/lib/ai/types"
import { loadAiConfig, updateAiConfig } from "@/lib/ai/config"
import { deleteChat, listChats, loadChat, saveChat, type ChatSummary } from "@/lib/ai/history"
import { captureSelection, userMessageContent } from "@/lib/ai/selection"
import { renderMathInHtml } from "@/components/editor/markdown-renderer"
import { renderMarkdownToHtml } from "@/lib/markdown-render"
import { isTauriRuntime, openExternalTarget } from "@/lib/runtime"
import { chipLabel, findActiveModel, modelKey, THINKING_LEVELS, type AiConfig, type ContextUsage, type SelectionChip, type ThinkingLevel } from "@/lib/ai/types"

interface ChatBubble {
  id: string
  role: "user" | "assistant"
  text: string
  chip?: SelectionChip | null
  reasoning?: string
  notes?: string[]
  error?: string
}

const LEVELS = THINKING_LEVELS
const PANEL_MIN = 280
const PANEL_MAX = 640
const INPUT_LINE_HEIGHT = 20
const INPUT_VERTICAL_PADDING = 8
const INPUT_SINGLE_LINE_HEIGHT = INPUT_LINE_HEIGHT + INPUT_VERTICAL_PADDING
const INPUT_THREE_LINE_HEIGHT = INPUT_LINE_HEIGHT * 3 + INPUT_VERTICAL_PADDING

function contextLimit(value: string) {
  const match = value.trim().toLowerCase().replace(/[,_\s]/g, "").match(/(\d+(?:\.\d+)?)([km])?/)
  if (!match) return null
  const amount = Number(match[1])
  if (!Number.isFinite(amount) || amount <= 0) return null
  if (match[2] === "k") return Math.round(amount * 1000)
  if (match[2] === "m") return Math.round(amount * 1_000_000)
  return Math.round(amount)
}

function chatTitle(bubbles: ChatBubble[]) {
  const first = bubbles.find((item) => item.role === "user")
  const line = (first?.text || (first?.chip ? chipLabel(first.chip) : "")).split("\n")[0].trim()
  return (line || "新对话").slice(0, 24)
}

function formatChatTime(value: number) {
  const date = new Date(value)
  const pad = (part: number) => String(part).padStart(2, "0")
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function asThinking(value: string): ThinkingLevel {
  return THINKING_LEVELS.includes(value as ThinkingLevel) ? value as ThinkingLevel : "off"
}

function formatTokens(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}m`
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`
  return String(value)
}

function UsageRow({ usage, limit }: { usage: ContextUsage | null; limit: number | null }) {
  const ratio = usage && limit ? Math.round((usage.input / limit) * 100) : null
  return (
    <div className="flex items-center justify-between gap-2 px-3 py-1.5 text-[11px] text-muted-foreground">
      <span className="truncate">上下文 {usage ? formatTokens(usage.input) : "—"}</span>
      <span className="truncate">缓存 {usage ? formatTokens(usage.cached) : "—"}</span>
      <span className="truncate">占比 {ratio == null ? "—" : `${ratio}%`}</span>
    </div>
  )
}

function AssistantBody({ id, text }: { id: string; text: string }) {
  const html = text ? renderMathInHtml(renderMarkdownToHtml(text)) : ""
  return (
    <div
      id={`ai-body-${id}`}
      onClick={(event) => {
        const link = (event.target as HTMLElement | null)?.closest("a[href]") as HTMLAnchorElement | null
        if (!link) return
        event.preventDefault()
        const target = link.getAttribute("href")
        if (target && /^(https?:|mailto:)/i.test(target)) void openExternalTarget(target)
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
}

export function AiPanel({ width, onWidthChange, onOpenSettings }: { width: number; onWidthChange: (width: number) => void; onOpenSettings: () => void }) {
  const [config, setConfig] = useState<AiConfig | null>(null)
  const [menu, setMenu] = useState<"root" | "models" | "effort">("root")
  const [thinking, setThinking] = useState<ThinkingLevel>("off")
  const [draft, setDraft] = useState("")
  const [chip, setChip] = useState<SelectionChip | null>(null)
  const [messages, setMessages] = useState<ChatBubble[]>([])
  const [busy, setBusy] = useState(false)
  const [usage, setUsage] = useState<ContextUsage | null>(null)
  const [view, setView] = useState<"list" | "chat">("list")
  const [chats, setChats] = useState<ChatSummary[]>([])
  const [pendingDelete, setPendingDelete] = useState<ChatSummary | null>(null)
  const [modelMissing, setModelMissing] = useState(false)
  const [reasoningOverrides, setReasoningOverrides] = useState<Record<string, boolean>>({})
  const [draftMultiline, setDraftMultiline] = useState(false)
  const anchored = useRef(new Set<string>())
  const draftInputRef = useRef<HTMLTextAreaElement>(null)
  const stopRef = useRef<(() => void) | null>(null)
  const requestRef = useRef("")
  const historyRef = useRef<ChatMessage[]>([])
  const messagesRef = useRef<ChatBubble[]>([])
  const conversationIdRef = useRef("")
  const titleRef = useRef("")
  const savedModelKey = useRef<string | null>(null)
  const waitingForConfig = useRef(false)
  const listSeq = useRef(0)
  const openSeq = useRef(0)
  const usageRef = useRef<ContextUsage | null>(null)
  const chipRef = useRef<SelectionChip | null>(null)
  const cancelledRef = useRef(false)
  const desktop = isTauriRuntime()
  const active = !modelMissing && config ? findActiveModel(config) : null

  const commitMessages = (updater: ChatBubble[] | ((current: ChatBubble[]) => ChatBubble[])) => {
    const next = typeof updater === "function" ? updater(messagesRef.current) : updater
    messagesRef.current = next
    setMessages(next)
  }

  const rememberUsage = (next: ContextUsage | null) => {
    usageRef.current = next
    setUsage(next)
  }

  const saveActiveModel = async (id: string) => {
    try {
      const next = await updateAiConfig((current) => (
        findActiveModel(current, id) ? { ...current, activeModelId: id } : current
      ))
      setConfig(next)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "保存模型选择失败")
    }
  }

  useEffect(() => {
    const load = () => {
      void loadAiConfig()
        .then(setConfig)
        .catch((error) => {
          console.warn("[RadishMD][ai] load config failed", error)
        })
    }
    load()
    window.addEventListener("radishmd-ai-config", load)
    return () => window.removeEventListener("radishmd-ai-config", load)
  }, [])

  const refreshList = async () => {
    const seq = ++listSeq.current
    const items = await listChats()
    if (seq === listSeq.current) setChats(items)
  }

  const applySavedModel = (modelKey: string | null, current = config) => {
    savedModelKey.current = modelKey
    if (!current) {
      waitingForConfig.current = true
      return
    }
    waitingForConfig.current = false
    const found = modelKey ? findActiveModel(current, modelKey) : null
    if (!found) {
      setModelMissing(true)
      return
    }
    setModelMissing(false)
    if (modelKey && current.activeModelId !== modelKey) {
      setConfig({ ...current, activeModelId: modelKey })
      void saveActiveModel(modelKey)
    }
    if (!found.model.reasoning) setThinking("off")
  }

  useEffect(() => {
    if (!desktop || view !== "list") return
    void refreshList().catch((error) => {
      toast.error(error instanceof Error ? error.message : "读取对话失败")
    })
  }, [desktop, view])

  useEffect(() => {
    if (!config || !waitingForConfig.current) return
    applySavedModel(savedModelKey.current, config)
  }, [config])

  const activeKey = active ? modelKey(active.provider.id, active.model.id) : ""
  const activeReasoning = active?.model.reasoning ?? false
  const streamingAssistantId = busy ? messages[messages.length - 1]?.id : undefined

  // Measure only while focused and single-line. Once expanded, edits no longer
  // re-run this effect, so shrinking IME candidates cannot collapse it again.
  const draftToMeasure = draftMultiline ? null : draft
  const expandDraftIfNeeded = () => {
    const input = draftInputRef.current
    if (!input || draftMultiline || document.activeElement !== input) return
    const previousHeight = input.style.height
    const previousTransition = input.style.transition
    const scrollTop = input.scrollTop
    input.style.transition = "none"
    input.style.height = `${INPUT_SINGLE_LINE_HEIGHT}px`
    const wrapped = input.scrollHeight > INPUT_SINGLE_LINE_HEIGHT
    input.style.height = previousHeight
    input.style.transition = previousTransition
    input.scrollTop = scrollTop
    if (wrapped) {
      setDraftMultiline(true)
    }
  }
  useLayoutEffect(expandDraftIfNeeded, [draftToMeasure, width, draftMultiline])

  useEffect(() => {
    if (active && !active.model.reasoning) setThinking("off")
  }, [activeKey, activeReasoning])

  useEffect(() => () => {
    cancelledRef.current = true
    stopRef.current?.()
    if (requestRef.current) void cancelChat(requestRef.current).catch(() => undefined)
  }, [])

  useEffect(() => {
    for (const message of messages) {
      if (message.role !== "assistant" || !message.text || anchored.current.has(message.id)) continue
      anchored.current.add(message.id)
      document.getElementById(`ai-body-${message.id}`)?.scrollIntoView({ block: "start" })
    }
  }, [messages])

  const rememberModel = (id: string) => {
    if (!config) return
    setConfig({ ...config, activeModelId: id })
    void saveActiveModel(id)
    const picked = findActiveModel(config, id)
    if (picked && !picked.model.reasoning) setThinking("off")
    savedModelKey.current = id
    waitingForConfig.current = false
    setModelMissing(false)
    setMenu("root")
  }

  const captureChip = () => {
    const next = captureSelection()
    if (!next) return
    chipRef.current = next
    setChip(next)
  }

  const clearDraft = () => {
    setDraft("")
    setDraftMultiline(false)
  }

  const startNew = () => {
    openSeq.current += 1
    waitingForConfig.current = false
    conversationIdRef.current = ""
    titleRef.current = ""
    historyRef.current = []
    commitMessages([])
    clearDraft()
    chipRef.current = null
    setChip(null)
    rememberUsage(null)
    setModelMissing(false)
    setThinking("off")
    setReasoningOverrides({})
    setView("chat")
  }

  const openChat = async (id: string) => {
    const seq = ++openSeq.current
    try {
      const record = await loadChat(id)
      if (seq !== openSeq.current) return
      if (!record) {
        toast.error("对话不存在")
        return
      }
      const parsed = JSON.parse(record.body) as { bubbles?: ChatBubble[]; wire?: ChatMessage[] }
      conversationIdRef.current = record.id
      titleRef.current = record.title
      historyRef.current = Array.isArray(parsed.wire) ? parsed.wire : []
      commitMessages(Array.isArray(parsed.bubbles) ? parsed.bubbles : [])
      clearDraft()
      chipRef.current = null
      setChip(null)
      setThinking(asThinking(record.thinking))
      setReasoningOverrides({})
      rememberUsage(record.usageInput == null ? null : { input: record.usageInput, cached: record.usageCached ?? 0 })
      applySavedModel(record.modelKey)
      setView("chat")
    } catch (error) {
      if (seq !== openSeq.current) return
      toast.error(error instanceof Error ? error.message : "打开对话失败")
    }
  }

  const confirmDelete = async () => {
    if (!pendingDelete) return
    const target = pendingDelete
    setPendingDelete(null)
    try {
      await deleteChat(target.id)
      listSeq.current += 1
      if (conversationIdRef.current === target.id) {
        conversationIdRef.current = ""
        titleRef.current = ""
        setView("list")
      }
      setChats((current) => current.filter((item) => item.id !== target.id))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "删除对话失败")
    }
  }

  const stop = () => {
    cancelledRef.current = true
    stopRef.current?.()
    if (requestRef.current) void cancelChat(requestRef.current).catch(() => undefined)
  }

  const send = async () => {
    if (!active || busy) return
    const typed = draft
    const quote = chipRef.current
    if (!typed.trim() && !quote) return
    cancelledRef.current = false
    const userId = crypto.randomUUID()
    const assistantId = crypto.randomUUID()
    commitMessages((current) => [
      ...current,
      { id: userId, role: "user", text: typed.trim(), chip: quote },
      { id: assistantId, role: "assistant", text: "", reasoning: "", notes: [] },
    ])
    clearDraft()
    chipRef.current = null
    setChip(null)
    setBusy(true)
    let resolveStop = () => {}
    const stopped = new Promise<void>((resolve) => {
      resolveStop = resolve
    })
    stopRef.current = resolveStop
    const level = active.model.reasoning ? thinking : "off"
    const customSystemPrompt = config?.customSystemPrompt ?? ""
    const history = [...historyRef.current, { role: "user" as const, content: userMessageContent(typed, quote) }]
    historyRef.current = history
    let requestStarted = false
    let failed = false
    let hasOutput = false
    let completed = false
    try {
      historyRef.current = await runConversation({
        provider: active.provider,
        modelId: active.model.id,
        thinking: level,
        history,
        stopped,
        isStopped: () => cancelledRef.current,
        customSystemPrompt,
        onRequest: (requestId) => {
          requestStarted = true
          requestRef.current = requestId
        },
        onUsage: rememberUsage,
        onDelta: (delta) => {
          if (delta.content || delta.reasoning || delta.note) hasOutput = true
          if (delta.error) failed = true
          commitMessages((current) => current.map((item) => {
            if (item.id !== assistantId) return item
            return {
              ...item,
              text: delta.content ? item.text + delta.content : item.text,
              reasoning: delta.reasoning ? `${item.reasoning || ""}${delta.reasoning}` : item.reasoning,
              notes: delta.note ? [...(item.notes || []), delta.note] : item.notes,
              error: delta.error || item.error,
            }
          }))
        },
      })
      completed = true
    } catch (error) {
      failed = true
      const message = error instanceof Error ? error.message : "请求失败"
      commitMessages((current) => current.map((item) => item.id === assistantId ? { ...item, error: message } : item))
    } finally {
      stopRef.current = null
      requestRef.current = ""
      if (desktop && requestStarted && ((completed && !failed) || hasOutput)) {
        const id = conversationIdRef.current || crypto.randomUUID()
        conversationIdRef.current = id
        if (!titleRef.current) titleRef.current = chatTitle(messagesRef.current)
        const record = {
          id,
          title: titleRef.current,
          updatedAt: Date.now(),
          modelKey: modelKey(active.provider.id, active.model.id),
          thinking: level,
          usageInput: usageRef.current?.input ?? null,
          usageCached: usageRef.current?.cached ?? null,
          body: JSON.stringify({ bubbles: messagesRef.current, wire: historyRef.current }),
        }
        try {
          await saveChat(record)
        } catch (error) {
          toast.error(error instanceof Error ? error.message : "保存对话失败")
        }
        try {
          await refreshList()
        } catch (error) {
          toast.error(error instanceof Error ? error.message : "刷新对话列表失败")
        }
      }
      setBusy(false)
    }
  }

  return (
    <aside data-ai-conversation className="relative flex h-full shrink-0 flex-col border-l border-border bg-card" style={{ width }}>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="调整对话栏宽度"
        className="absolute inset-y-0 left-0 z-20 w-1.5 -translate-x-1/2 cursor-col-resize hover:bg-primary/40"
        onPointerDown={(event) => {
          event.preventDefault()
          const startX = event.clientX
          const start = width
          const previous = document.body.style.cursor
          document.body.style.cursor = "col-resize"
          const move = (ev: PointerEvent) => onWidthChange(Math.min(PANEL_MAX, Math.max(PANEL_MIN, start + startX - ev.clientX)))
          const stop = () => {
            document.body.style.cursor = previous
            window.removeEventListener("pointermove", move)
            window.removeEventListener("pointerup", stop)
          }
          window.addEventListener("pointermove", move)
          window.addEventListener("pointerup", stop)
        }}
      />
      <div className="flex items-center justify-between border-b border-border px-3 py-2">
        {view === "chat" ? (
          <button type="button" className="text-xs text-muted-foreground disabled:opacity-40" disabled={busy} onClick={() => setView("list")}>返回</button>
        ) : (
          <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">对话</span>
        )}
        {view === "list" ? (
          <Button type="button" size="sm" disabled={!desktop} onClick={startNew}>新对话</Button>
        ) : (
          <span className="text-xs font-medium uppercase tracking-wider text-muted-foreground">对话</span>
        )}
      </div>
      {view === "list" ? (
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
          {!desktop && <p className="text-sm text-muted-foreground">需要桌面版</p>}
          {desktop && chats.length === 0 && <p className="text-sm text-muted-foreground">还没有对话</p>}
          {chats.map((item) => (
            <div key={item.id} className="flex items-center gap-2 rounded-md px-1 py-1 hover:bg-muted/40">
              <button type="button" className="min-w-0 flex-1 text-left" onClick={() => void openChat(item.id)}>
                <div className="truncate text-sm">{item.title}</div>
                <div className="text-xs text-muted-foreground">{formatChatTime(item.updatedAt)}</div>
              </button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setPendingDelete(item)}>删除</Button>
            </div>
          ))}
        </div>
      ) : (
      <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {messages.length === 0 && <p className="text-sm text-muted-foreground">选中文档片段后点输入框，会附上位置标签。</p>}
        {messages.map((message) => {
          const reasoningActive = message.id === streamingAssistantId && !message.text
          const showReasoning = reasoningOverrides[message.id] ?? reasoningActive
          return (
            <div key={message.id} className="text-sm leading-relaxed">
              {message.role === "user" ? (
                <div className="rounded-md bg-muted/40 p-2">
                  {message.chip && <div className="mb-1 text-xs text-primary">{chipLabel(message.chip)}</div>}
                  <div className="whitespace-pre-wrap">{message.text}</div>
                </div>
              ) : (
                <div>
                  {message.reasoning && (
                    <button
                      type="button"
                      aria-expanded={showReasoning}
                      className="mb-1 text-xs text-muted-foreground"
                      onClick={() => setReasoningOverrides((current) => ({ ...current, [message.id]: !(current[message.id] ?? reasoningActive) }))}
                    >
                      思考
                    </button>
                  )}
                  {message.reasoning && showReasoning && (
                    <pre className="mb-2 whitespace-pre-wrap text-xs text-muted-foreground">{message.reasoning}</pre>
                  )}
                  {message.notes?.map((note) => <div key={note} className="text-xs text-muted-foreground">{note}</div>)}
                  <AssistantBody id={message.id} text={message.text} />
                  {message.error && <p className="mt-1 text-xs text-red-500">{message.error}</p>}
                </div>
              )}
            </div>
          )
        })}
      </div>
      <div
        className="border-t border-border p-3"
        onMouseDown={(event) => {
          // Read the editor selection before this click blurs it.
          if ((event.target as HTMLElement).closest("button")) return
          captureChip()
        }}
      >
        {!desktop && <p className="mb-2 text-xs text-muted-foreground">需要桌面版</p>}
        <div className="rounded-xl border border-border bg-muted/30 p-2">
          {chip && (
            <button type="button" className="mb-1 rounded bg-primary/10 px-2 py-0.5 text-xs text-primary" onClick={() => { chipRef.current = null; setChip(null) }}>
              {chipLabel(chip)}
            </button>
          )}
          <textarea
            ref={draftInputRef}
            rows={1}
            value={draft}
            disabled={!active || !desktop}
            placeholder={active ? "输入问题" : "先添加模型"}
            className="block w-full resize-none overflow-y-auto bg-transparent px-1 py-1 text-sm leading-5 outline-none transition-[height] duration-200 ease-out motion-reduce:transition-none"
            style={{ height: draftMultiline ? INPUT_THREE_LINE_HEIGHT : INPUT_SINGLE_LINE_HEIGHT }}
            onFocus={expandDraftIfNeeded}
            onBlur={() => setDraftMultiline(false)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return
              if (event.nativeEvent.isComposing || event.keyCode === 229) return
              event.stopPropagation()
              if (event.ctrlKey && event.shiftKey) {
                event.preventDefault()
                const target = event.currentTarget
                const cursor = target.selectionStart + 1
                const next = `${target.value.slice(0, target.selectionStart)}\n${target.value.slice(target.selectionEnd)}`
                setDraft(next)
                requestAnimationFrame(() => target.setSelectionRange(cursor, cursor))
                return
              }
              if (event.shiftKey || event.altKey || event.metaKey) return
              event.preventDefault()
              void send()
            }}
            onChange={(event) => setDraft(event.target.value)}
          />
          <div className="flex items-center justify-between gap-2">
            <Popover onOpenChange={(open) => { if (!open) setMenu("root") }}>
              <PopoverTrigger asChild>
                <button type="button" className="truncate rounded-full px-2 py-1 text-xs text-muted-foreground hover:bg-muted" onClick={() => { if (!config?.providers.some((provider) => provider.models.length)) onOpenSettings() }}>
                  {active ? `${active.model.name}  ${thinking}` : "选择模型"}
                </button>
              </PopoverTrigger>
              {config && config.providers.some((provider) => provider.models.length) && (
                <PopoverContent align="start" className="w-64 p-1">
                  {menu === "root" && (
                    <div className="space-y-1">
                      <button type="button" className="flex w-full items-center justify-between rounded px-2 py-1.5 text-sm" onClick={() => setMenu("models")}>
                        <span>模型</span><span className="truncate text-xs text-muted-foreground">{active?.model.name || "未选择"} &gt;</span>
                      </button>
                      <button type="button" className="flex w-full items-center justify-between rounded px-2 py-1.5 text-sm" disabled={!active?.model.reasoning} onClick={() => active?.model.reasoning && setMenu("effort")}>
                        <span>推理等级</span><span className="text-xs text-muted-foreground">{active?.model.reasoning ? thinking : "off"} &gt;</span>
                      </button>
                    </div>
                  )}
                  {menu === "models" && config?.providers.map((provider) => (
                    <div key={provider.id} className="px-2 py-1">
                      <div className="text-xs text-muted-foreground">{provider.displayName}</div>
                      {provider.models.map((model) => (
                        <button key={model.id} type="button" className="block w-full truncate rounded px-1 py-1 text-left text-sm hover:bg-muted" onClick={() => rememberModel(modelKey(provider.id, model.id))}>
                          {model.name}
                        </button>
                      ))}
                    </div>
                  ))}
                  {menu === "effort" && LEVELS.map((level) => (
                    <button key={level} type="button" className="block w-full rounded px-2 py-1.5 text-left text-sm hover:bg-muted" onClick={() => { setThinking(level); setMenu("root") }}>
                      {level}
                    </button>
                  ))}
                </PopoverContent>
              )}
            </Popover>
            <Button type="button" size="icon" className="h-8 w-8 rounded-full" disabled={!active || !desktop || (!busy && !draft.trim() && !chip)} onClick={() => busy ? stop() : void send()}>
              {busy ? <Square className="h-3.5 w-3.5" /> : <ArrowUp className="h-4 w-4" />}
            </Button>
          </div>
        </div>
      </div>
      <UsageRow usage={usage} limit={contextLimit(active?.model.context?.trim() || DEFAULT_CONTEXT_WINDOW)} />
      </div>
      )}
      <AlertDialog open={pendingDelete !== null} onOpenChange={(open) => { if (!open) setPendingDelete(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除这段对话？</AlertDialogTitle>
            <AlertDialogDescription>删除后不能恢复。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmDelete()}>删除</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </aside>
  )
}
