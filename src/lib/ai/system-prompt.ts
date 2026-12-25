import type { ChatMessage } from "./types"

export const BASE_SYSTEM_PROMPT = "用户消息里的 [文件名:行号] 是编辑器选区。需要选区以外的内容时调用 read_document，不要编造未读到的正文。"

export function buildConversationMessages(history: ChatMessage[], customSystemPrompt = ""): ChatMessage[] {
  const custom = customSystemPrompt.trim()
  const content = custom ? `${BASE_SYSTEM_PROMPT}\n\n${custom}` : BASE_SYSTEM_PROMPT
  return [
    { role: "system", content },
    ...history.filter((message) => message.role !== "system"),
  ]
}
