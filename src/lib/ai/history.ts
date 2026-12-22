import { invoke } from "@tauri-apps/api/core"
import { isTauriRuntime } from "@/lib/runtime"

export interface ChatSummary {
  id: string
  title: string
  updatedAt: number
}

export interface ChatRecord {
  id: string
  title: string
  updatedAt: number
  modelKey: string | null
  thinking: string
  usageInput: number | null
  usageCached: number | null
  body: string
}

export async function listChats() {
  if (!isTauriRuntime()) return []
  return invoke<ChatSummary[]>("chat_list")
}

export async function loadChat(id: string) {
  if (!isTauriRuntime()) return null
  return invoke<ChatRecord | null>("chat_load", { id })
}

export async function saveChat(record: ChatRecord) {
  if (!isTauriRuntime()) throw new Error("需要桌面版")
  await invoke("chat_save", { record })
}

export async function deleteChat(id: string) {
  if (!isTauriRuntime()) throw new Error("需要桌面版")
  await invoke("chat_delete", { id })
}
