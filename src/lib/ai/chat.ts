import { invoke } from "@tauri-apps/api/core"
import { streamProvider } from "./protocols"
import type { AiProvider, ChatExtra, ChatMessage, ContextUsage, ThinkingLevel, ToolCall } from "./types"
import { runTool, type ToolResult } from "./tools"

const SYSTEM_PROMPT = "用户消息里的 [文件名:行号] 是编辑器选区。需要选区以外的内容时调用 read_document，不要编造未读到的正文。"
const MAX_TOOL_ROUNDS = 4

export interface StreamResult {
  content: string
  reasoning: string
  toolCalls: ToolCall[]
  finishReason: string | null
  error?: string
  extra?: ChatExtra
  usage?: ContextUsage
}

interface ToolSlot {
  id: string
  name: string
  arguments: string
}

export async function streamOnce(options: {
  requestId: string
  provider: AiProvider
  modelId: string
  messages: ChatMessage[]
  thinking: ThinkingLevel
  onDelta: (delta: { content?: string; reasoning?: string }) => void
  stopped: Promise<void>
}): Promise<StreamResult> {
  const slots = new Map<number, ToolSlot>()
  let content = ""
  let reasoning = ""
  const streamed = await streamProvider({
    provider: options.provider,
    modelId: options.modelId,
    messages: options.messages,
    thinking: options.thinking,
    requestId: options.requestId,
    stopped: options.stopped,
    onDelta: (delta) => {
      if (delta.content) {
        content += delta.content
        options.onDelta({ content: delta.content })
      }
      if (delta.reasoning) {
        reasoning += delta.reasoning
        options.onDelta({ reasoning: delta.reasoning })
      }
      if (delta.toolCall) {
        const slot = slots.get(delta.toolCall.index) ?? { id: "", name: "", arguments: "" }
        if (delta.toolCall.id) slot.id = delta.toolCall.id
        if (delta.toolCall.name) slot.name = delta.toolCall.name
        slot.arguments += delta.toolCall.argumentsDelta
        slots.set(delta.toolCall.index, slot)
      }
    },
  })
  const toolCalls = [...slots.values()].filter((slot) => slot.name)
  return {
    content,
    reasoning,
    finishReason: toolCalls.length ? "tool_calls" : "stop",
    extra: streamed?.extra,
    usage: streamed?.usage,
    toolCalls: toolCalls.map((slot) => ({
      id: slot.id,
      type: "function" as const,
      function: { name: slot.name, arguments: slot.arguments },
    })),
  }
}

export async function cancelChat(requestId: string) {
  await invoke("ai_chat_cancel", { requestId })
}

export async function runConversation(options: {
  provider: AiProvider
  modelId: string
  thinking: ThinkingLevel
  history: ChatMessage[]
  onDelta: (delta: { content?: string; reasoning?: string; note?: string; error?: string }) => void
  stopped: Promise<void>
  isStopped: () => boolean
  onRequest: (requestId: string) => void
  onUsage?: (usage: ContextUsage) => void
}) {
  const messages: ChatMessage[] = [{ role: "system", content: SYSTEM_PROMPT }, ...options.history]
  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const requestId = crypto.randomUUID()
    options.onRequest(requestId)
    const result = await streamOnce({
      requestId,
      provider: options.provider,
      modelId: options.modelId,
      messages,
      thinking: options.thinking,
      onDelta: options.onDelta,
      stopped: options.stopped,
    })
    const wantsTools = result.finishReason === "tool_calls" && result.toolCalls.length > 0
    const toolCalls = result.toolCalls.map((call) => ({
      ...call,
      id: call.id || crypto.randomUUID(),
    }))
    messages.push({
      role: "assistant",
      content: result.content,
      reasoning_content: result.reasoning || undefined,
      tool_calls: wantsTools ? toolCalls : undefined,
      extra: result.extra,
    })
    if (result.usage) options.onUsage?.(result.usage)
    if (options.isStopped()) return messages.slice(1)
    if (result.error) {
      options.onDelta({ error: result.error })
      return messages.slice(1)
    }
    if (!wantsTools) return messages.slice(1)
    if (round === MAX_TOOL_ROUNDS - 1) {
      for (const call of toolCalls) {
        messages.push({ role: "tool", tool_call_id: call.id, content: "工具调用次数已达上限" })
      }
      options.onDelta({ content: "\n\n工具调用次数已达上限" })
      return messages.slice(1)
    }
    for (const call of toolCalls) {
      let toolResult: ToolResult
      try {
        toolResult = await runTool(call.function.name, call.function.arguments)
      } catch (error) {
        const message = error instanceof Error ? error.message : "工具执行失败"
        toolResult = { content: message, note: message }
      }
      options.onDelta({ note: toolResult.note })
      messages.push({ role: "tool", tool_call_id: call.id || crypto.randomUUID(), content: toolResult.content })
    }
  }
  return messages.slice(1)
}
