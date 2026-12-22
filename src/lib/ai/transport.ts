import { invoke } from "@tauri-apps/api/core"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"
import { AI_HTTP_EVENT } from "./types"

interface HttpEvent {
  requestId: string
  kind: "head" | "chunk" | "end" | "error"
  status?: number
  headers?: Record<string, string>
  data?: string
  text?: string
}

function bytesToBase64(bytes: Uint8Array) {
  let binary = ""
  const step = 0x8000
  for (let index = 0; index < bytes.length; index += step) {
    binary += String.fromCharCode(...bytes.subarray(index, index + step))
  }
  return btoa(binary)
}

function base64ToBytes(value: string) {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

export function createAiFetch(envName?: string, groupId?: string): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init)
    const requestId = crypto.randomUUID()
    const body = new Uint8Array(await request.arrayBuffer())
    const headers: Record<string, string> = {}
    request.headers.forEach((value, key) => {
      headers[key] = value
    })
    const queue: Uint8Array[] = []
    const waiters: Array<() => void> = []
    let ended = false
    let failed: string | null = null
    let status = 200
    let responseHeaders = new Headers()
    let resolveHead = () => {}
    const head = new Promise<void>((resolve) => {
      resolveHead = resolve
    })
    const wake = () => {
      waiters.splice(0).forEach((resolve) => resolve())
    }
    const unlisten: UnlistenFn = await listen<HttpEvent>(AI_HTTP_EVENT, (event) => {
      const payload = event.payload
      if (!payload || payload.requestId !== requestId) return
      if (payload.kind === "head") {
        status = payload.status || 200
        try {
          responseHeaders = new Headers(payload.headers)
        } catch {
          responseHeaders = new Headers()
        }
        resolveHead()
      } else if (payload.kind === "chunk" && payload.data) {
        queue.push(base64ToBytes(payload.data))
        wake()
      } else if (payload.kind === "error") {
        failed = payload.text || "请求失败"
        ended = true
        resolveHead()
        wake()
      } else if (payload.kind === "end") {
        ended = true
        wake()
      }
    })
    const close = () => {
      unlisten()
      void invoke("ai_chat_cancel", { requestId }).catch(() => undefined)
    }
    try {
      await invoke("ai_http_stream", {
        args: {
          requestId,
          method: request.method,
          url: request.url,
          headers,
          bodyBase64: bytesToBase64(body),
          envName: envName || null,
          groupId: groupId || null,
        },
      })
    } catch (error) {
      close()
      throw error
    }
    await head
    if (failed) {
      close()
      throw new Error(failed)
    }
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        while (queue.length === 0 && !ended) {
          await new Promise<void>((resolve) => waiters.push(resolve))
        }
        const next = queue.shift()
        if (next) controller.enqueue(next)
        else {
          controller.close()
          unlisten()
        }
      },
      cancel() {
        close()
      },
    })
    return new Response(stream, { status, headers: responseHeaders })
  }
}
