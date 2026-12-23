import { invoke } from "@tauri-apps/api/core"
import { streamProvider, type FinishReason } from "./protocols"
import type { AiProvider, ChatExtra, ChatMessage, ContextUsage, ThinkingLevel, ToolCall } from "./types"
import { runTool, type ToolResult } from "./tools"

const SYSTEM_PROMPT = "用户消息里的 [文件名:行号] 是编辑器选区。需要选区以外的内容时调用 read_document，不要编造未读到的正文。"
const MAX_TOOL_ROUNDS = 4

export interface StreamResult {
  content: string
  reasoning: string
  toolCalls: ToolCall[]
  finishReason: FinishReason | null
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
  const collectToolCalls = (): ToolCall[] =>
    [...slots.values()]
      .filter((slot) => slot.name)
      .map((slot) => ({
        id: slot.id,
        type: "function" as const,
        function: { name: slot.name, arguments: slot.arguments },
      }))
  let streamed: Awaited<ReturnType<typeof streamProvider>> | undefined
  try {
    streamed = await streamProvider({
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
  } catch (error) {
    const message = error instanceof Error ? error.message : "请求失败"
    return {
      content,
      reasoning,
      toolCalls: collectToolCalls(),
      finishReason: null,
      error: message.slice(0, 500),
    }
  }
  return {
    content,
    reasoning,
    toolCalls: collectToolCalls(),
    finishReason: streamed?.finishReason ?? null,
    extra: streamed?.extra,
    usage: streamed?.usage,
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
    const stopped = options.isStopped()
    const truncated = result.finishReason === "length"
    const blocked = result.finishReason === "other"
    const incomplete = stopped || Boolean(result.error) || truncated || blocked
    // Never persist a partial tool call without matching tool results, and do not
    // replay extra protocol state (responses items / signatures) from an incomplete round.
    const completeToolCalls = result.toolCalls.map((call) => ({
      ...call,
      id: call.id || crypto.randomUUID(),
    }))
    const wantsTools = !incomplete && completeToolCalls.length > 0
    messages.push({
      role: "assistant",
      content: result.content,
      reasoning_content: result.reasoning || undefined,
      tool_calls: wantsTools ? completeToolCalls : undefined,
      extra: incomplete ? undefined : result.extra,
    })
    if (result.usage) options.onUsage?.(result.usage)
    if (stopped) return messages.slice(1)
    if (result.error) {
      options.onDelta({ error: result.error })
      return messages.slice(1)
    }
    if (truncated) {
      options.onDelta({ error: "回答已达到输出上限，内容可能被截断" })
      return messages.slice(1)
    }
    if (blocked) {
      options.onDelta({ error: "模型因内容策略或其他原因停止了响应" })
      return messages.slice(1)
    }
    if (!wantsTools) return messages.slice(1)
    if (round === MAX_TOOL_ROUNDS - 1) {
      for (const call of completeToolCalls) {
        messages.push({ role: "tool", tool_call_id: call.id, content: "工具调用次数已达上限" })
      }
      options.onDelta({ content: "\n\n工具调用次数已达上限" })
      return messages.slice(1)
    }
    for (const call of completeToolCalls) {
      let toolResult: ToolResult
      try {
        toolResult = await runTool(call.function.name, call.function.arguments)
      } catch (error) {
        const message = error instanceof Error ? error.message : "工具执行失败"
        toolResult = { content: message, note: message }
      }
      options.onDelta({ note: toolResult.note })
      messages.push({ role: "tool", tool_call_id: call.id, content: toolResult.content })
    }
  }
  return messages.slice(1)
}
