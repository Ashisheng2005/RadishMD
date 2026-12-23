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

function abortErrorOf(signal: AbortSignal) {
  return signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError")
}

export function createAiFetch(envName?: string, groupId?: string): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init)
    const signal = request.signal
    if (signal.aborted) throw abortErrorOf(signal)
    const requestId = crypto.randomUUID()
    const body = new Uint8Array(await request.arrayBuffer())
    if (signal.aborted) throw abortErrorOf(signal)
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
    let unlisten: UnlistenFn | null = null
    let cleanedUp = false
    let cancelled = false
    let resolveHead = () => {}
    const head = new Promise<void>((resolve) => {
      resolveHead = resolve
    })
    const wake = () => {
      waiters.splice(0).forEach((resolve) => resolve())
    }
    const detach = () => {
      if (unlisten) {
        unlisten()
        unlisten = null
      }
    }
    const cancelBackend = () => {
      void invoke("ai_chat_cancel", { requestId }).catch(() => undefined)
    }
    // Unlisten first, then wake pending reads; the backend cancellation is best-effort.
    const cleanup = (cancel: boolean) => {
      if (cleanedUp) return
      cleanedUp = true
      signal.removeEventListener("abort", onAbort)
      detach()
      if (cancel) cancelBackend()
      wake()
    }
    const onAbort = () => {
      resolveHead()
      wake()
      cleanup(true)
    }
    signal.addEventListener("abort", onAbort, { once: true })

    try {
      unlisten = await listen<HttpEvent>(AI_HTTP_EVENT, (event) => {
        if (cleanedUp) return
        const payload = event.payload
        if (!payload || payload.requestId !== requestId) return
        if (payload.kind === "head") {
          status = payload.status ?? 200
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
          resolveHead()
          wake()
        }
      })
    } catch (error) {
      cleanup(false)
      throw error
    }
    if (signal.aborted || cleanedUp) {
      detach()
      cleanup(false)
      throw abortErrorOf(signal)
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
      cleanup(false)
      if (signal.aborted) throw abortErrorOf(signal)
      throw error
    }
    await head
    if (signal.aborted) throw abortErrorOf(signal)
    if (failed) {
      const message = failed
      cleanup(false)
      throw new Error(message)
    }
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        while (queue.length === 0 && !ended && !signal.aborted && !cleanedUp) {
          await new Promise<void>((resolve) => waiters.push(resolve))
        }
        if (signal.aborted) {
          cleanup(false)
          controller.error(abortErrorOf(signal))
          return
        }
        if (cancelled) return
        if (failed) {
          const message = failed
          cleanup(false)
          controller.error(new Error(message))
          return
        }
        const next = queue.shift()
        if (next) {
          controller.enqueue(next)
          return
        }
        if (ended) {
          cleanup(false)
          controller.close()
        }
      },
      cancel() {
        cancelled = true
        cleanup(true)
      },
    })
    return new Response(stream, { status, headers: responseHeaders })
  }
}
