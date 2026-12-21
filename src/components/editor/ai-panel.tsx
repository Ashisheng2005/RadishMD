import { useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { cancelChat, runConversation } from "@/lib/ai/chat"
import type { ChatMessage } from "@/lib/ai/types"
import { loadAiConfig, saveAiConfig } from "@/lib/ai/config"
import { captureSelection, userMessageContent } from "@/lib/ai/selection"
import { renderMathInHtml } from "@/components/editor/markdown-renderer"
import { renderMarkdownToHtml } from "@/lib/markdown-render"
import { isTauriRuntime } from "@/lib/runtime"
import { chipLabel, profileOptionLabel, type AiProfile, type SelectionChip, type ThinkingLevel } from "@/lib/ai/types"

interface ChatBubble {
  id: string
  role: "user" | "assistant"
  text: string
  chip?: SelectionChip | null
  reasoning?: string
  notes?: string[]
  error?: string
}

const LEVELS: Array<{ id: ThinkingLevel; label: string }> = [
  { id: "off", label: "关" },
  { id: "low", label: "低" },
  { id: "medium", label: "中" },
  { id: "high", label: "高" },
]

function AssistantBody({ id, text }: { id: string; text: string }) {
  const html = text ? renderMathInHtml(renderMarkdownToHtml(text)) : ""
  return <div id={`ai-body-${id}`} dangerouslySetInnerHTML={{ __html: html }} />
}

export function AiPanel({ onOpenSettings }: { onOpenSettings: () => void }) {
  const [profiles, setProfiles] = useState<AiProfile[]>([])
  const [profileId, setProfileId] = useState<string | null>(null)
  const [thinking, setThinking] = useState<ThinkingLevel>("off")
  const [draft, setDraft] = useState("")
  const [chip, setChip] = useState<SelectionChip | null>(null)
  const [messages, setMessages] = useState<ChatBubble[]>([])
  const [busy, setBusy] = useState(false)
  const [openReasoning, setOpenReasoning] = useState<Record<string, boolean>>({})
  const anchored = useRef(new Set<string>())
  const stopRef = useRef<(() => void) | null>(null)
  const requestRef = useRef("")
  const historyRef = useRef<ChatMessage[]>([])
  const chipRef = useRef<SelectionChip | null>(null)
  const cancelledRef = useRef(false)
  const desktop = isTauriRuntime()
  const profile = profiles.find((item) => item.id === profileId) ?? null

  useEffect(() => {
    const load = () => {
      void loadAiConfig().then((config) => {
        setProfiles(config.profiles)
        setProfileId(config.activeId)
      })
    }
    load()
    window.addEventListener("radishmd-ai-config", load)
    return () => window.removeEventListener("radishmd-ai-config", load)
  }, [])

  useEffect(() => {
    for (const message of messages) {
      if (message.role !== "assistant" || !message.text || anchored.current.has(message.id)) continue
      anchored.current.add(message.id)
      document.getElementById(`ai-body-${message.id}`)?.scrollIntoView({ block: "start" })
    }
  }, [messages])

  const rememberProfile = (id: string) => {
    setProfileId(id)
    void loadAiConfig().then((config) => saveAiConfig({ ...config, activeId: id }))
  }

  const captureChip = () => {
    const next = captureSelection()
    if (!next) return
    chipRef.current = next
    setChip(next)
  }

  const stop = () => {
    cancelledRef.current = true
    stopRef.current?.()
    if (requestRef.current) void cancelChat(requestRef.current)
  }

  const send = async () => {
    if (!profile || busy) return
    const typed = draft
    const quote = chipRef.current
    if (!typed.trim() && !quote) return
    cancelledRef.current = false
    const userId = crypto.randomUUID()
    const assistantId = crypto.randomUUID()
    setMessages((current) => [
      ...current,
      { id: userId, role: "user", text: typed.trim(), chip: quote },
      { id: assistantId, role: "assistant", text: "", reasoning: "", notes: [] },
    ])
    setDraft("")
    chipRef.current = null
    setChip(null)
    setBusy(true)
    let resolveStop = () => {}
    const stopped = new Promise<void>((resolve) => {
      resolveStop = resolve
    })
    stopRef.current = resolveStop
    const history = [...historyRef.current, { role: "user" as const, content: userMessageContent(typed, quote) }]
    historyRef.current = history
    try {
      historyRef.current = await runConversation({
        profile,
        thinking,
        history,
        stopped,
        isStopped: () => cancelledRef.current,
        onRequest: (requestId) => {
          requestRef.current = requestId
        },
        onDelta: (delta) => {
          setMessages((current) => current.map((item) => {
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
    } catch (error) {
      const message = error instanceof Error ? error.message : "请求失败"
      setMessages((current) => current.map((item) => item.id === assistantId ? { ...item, error: message } : item))
    } finally {
      stopRef.current = null
      requestRef.current = ""
      setBusy(false)
    }
  }

  return (
    <aside className="flex h-full w-[22rem] shrink-0 flex-col border-l border-border bg-card">
      <div className="border-b border-border px-3 py-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">对话</div>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {messages.length === 0 && <p className="text-sm text-muted-foreground">选中文档片段后点输入框，会附上位置标签。</p>}
        {messages.map((message) => (
          <div key={message.id} className="text-sm leading-relaxed">
            {message.role === "user" ? (
              <div className="rounded-md bg-muted/40 p-2">
                {message.chip && <div className="mb-1 text-xs text-primary">{chipLabel(message.chip)}</div>}
                <div className="whitespace-pre-wrap">{message.text}</div>
              </div>
            ) : (
              <div>
                {message.reasoning && (
                  <button type="button" className="mb-1 text-xs text-muted-foreground" onClick={() => setOpenReasoning((current) => ({ ...current, [message.id]: !current[message.id] }))}>
                    思考
                  </button>
                )}
                {message.reasoning && openReasoning[message.id] && (
                  <pre className="mb-2 whitespace-pre-wrap text-xs text-muted-foreground">{message.reasoning}</pre>
                )}
                {message.notes?.map((note) => <div key={note} className="text-xs text-muted-foreground">{note}</div>)}
                <AssistantBody id={message.id} text={message.text} />
                {message.error && <p className="mt-1 text-xs text-red-500">{message.error}</p>}
              </div>
            )}
          </div>
        ))}
      </div>
      <div
        className="space-y-2 border-t border-border p-3"
        onMouseDown={(event) => {
          // Read the editor selection before this click blurs it.
          if ((event.target as HTMLElement).closest("button")) return
          captureChip()
        }}
      >
        {!desktop && <p className="text-xs text-muted-foreground">需要桌面版</p>}
        {!profile && desktop && (
          <button type="button" className="text-xs text-primary" onClick={onOpenSettings}>去设置添加模型</button>
        )}
        <select
          className="h-8 w-full rounded-md border border-input bg-transparent px-2 text-sm"
          value={profileId || ""}
          disabled={!profile}
          onChange={(event) => rememberProfile(event.target.value)}
        >
          {profiles.map((item) => (
            <option key={item.id} value={item.id}>{profileOptionLabel(item)}</option>
          ))}
        </select>
        <div className="flex gap-1">
          {LEVELS.map((level) => (
            <Button key={level.id} type="button" size="sm" variant={thinking === level.id ? "secondary" : "ghost"} onClick={() => setThinking(level.id)}>
              {level.label}
            </Button>
          ))}
        </div>
        {chip && (
          <button type="button" className="rounded bg-primary/10 px-2 py-0.5 text-xs text-primary" onClick={() => { chipRef.current = null; setChip(null) }}>
            {chipLabel(chip)}
          </button>
        )}
        <textarea
          value={draft}
          disabled={!profile || !desktop}
          placeholder={profile ? "输入问题" : "先添加模型"}
          className="min-h-20 w-full resize-none rounded-md border border-input bg-transparent px-2 py-1 text-sm outline-none"
          onKeyDown={(event) => {
            if (event.key !== "Enter") return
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
        <div className="flex justify-end">
          <Button type="button" size="sm" disabled={!profile || !desktop || (!busy && !draft.trim() && !chip)} onClick={() => busy ? stop() : void send()}>
            {busy ? "停止" : "发送"}
          </Button>
        </div>
      </div>
    </aside>
  )
}
