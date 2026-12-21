import { invoke } from "@tauri-apps/api/core"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"
import { AI_CHUNK_EVENT, type AiChunk, type AiProfile, type ChatMessage, type ThinkingLevel, type ToolCall } from "./types"
import { AI_TOOLS, runTool, type ToolResult } from "./tools"

const SYSTEM_PROMPT = "用户消息里的 [文件名:行号] 是编辑器选区。需要选区以外的内容时调用 read_document，不要编造未读到的正文。"
const MAX_TOOL_ROUNDS = 4

export interface StreamResult {
  content: string
  reasoning: string
  toolCalls: ToolCall[]
  finishReason: string | null
  error?: string
}

interface ToolSlot {
  id: string
  name: string
  arguments: string
}

function profilePayload(profile: AiProfile) {
  return {
    baseUrl: profile.baseUrl.trim().replace(/\/+$/, ""),
    modelName: profile.modelName.trim(),
    apiKey: profile.apiKey,
  }
}

export async function streamOnce(options: {
  requestId: string
  profile: AiProfile
  messages: ChatMessage[]
  thinking: ThinkingLevel
  onDelta: (delta: { content?: string; reasoning?: string }) => void
  stopped: Promise<void>
}): Promise<StreamResult> {
  const slots = new Map<number, ToolSlot>()
  let content = ""
  let reasoning = ""
  let finishReason: string | null = null
  let error: string | undefined
  let resolveDone = () => {}
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })

  const unlisten: UnlistenFn = await listen<AiChunk>(AI_CHUNK_EVENT, (event) => {
    const chunk = event.payload
    if (!chunk || chunk.requestId !== options.requestId) return
    if (chunk.kind === "content" && chunk.text) {
      content += chunk.text
      options.onDelta({ content: chunk.text })
    } else if (chunk.kind === "reasoning" && chunk.text) {
      reasoning += chunk.text
      options.onDelta({ reasoning: chunk.text })
    } else if (chunk.kind === "tool_delta" && chunk.toolCall) {
      const slot = slots.get(chunk.toolCall.index) ?? { id: "", name: "", arguments: "" }
      if (chunk.toolCall.id) slot.id = chunk.toolCall.id
      if (chunk.toolCall.name) slot.name = chunk.toolCall.name
      slot.arguments += chunk.toolCall.argumentsDelta || ""
      slots.set(chunk.toolCall.index, slot)
    } else if (chunk.kind === "error") {
      error = chunk.text || "请求失败"
      resolveDone()
    } else if (chunk.kind === "done") {
      finishReason = chunk.finishReason ?? null
      resolveDone()
    }
  })

  try {
    await invoke("ai_chat_stream", {
      args: {
        requestId: options.requestId,
        profile: profilePayload(options.profile),
        messages: options.messages,
        thinking: options.thinking,
        tools: AI_TOOLS,
      },
    })
    await Promise.race([done, options.stopped])
  } finally {
    unlisten()
  }

  return {
    content,
    reasoning,
    finishReason,
    error,
    toolCalls: [...slots.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, slot]) => ({
        id: slot.id,
        type: "function" as const,
        function: { name: slot.name, arguments: slot.arguments },
      }))
      .filter((call) => call.function.name),
  }
}

export async function cancelChat(requestId: string) {
  await invoke("ai_chat_cancel", { requestId })
}

export async function runConversation(options: {
  profile: AiProfile
  thinking: ThinkingLevel
  history: ChatMessage[]
  onDelta: (delta: { content?: string; reasoning?: string; note?: string; error?: string }) => void
  stopped: Promise<void>
  isStopped: () => boolean
  onRequest: (requestId: string) => void
}) {
  const messages: ChatMessage[] = [{ role: "system", content: SYSTEM_PROMPT }, ...options.history]
  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const requestId = crypto.randomUUID()
    options.onRequest(requestId)
    const result = await streamOnce({
      requestId,
      profile: options.profile,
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
    })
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
