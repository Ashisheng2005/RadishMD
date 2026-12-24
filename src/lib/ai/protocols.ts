import type Anthropic from "@anthropic-ai/sdk"
import type { Content } from "@google/genai"
import type OpenAI from "openai"
import { AI_TOOLS } from "./tools"
import { createAiFetch } from "./transport"
import type { AiProvider, ChatExtra, ChatMessage, ContextUsage, ThinkingLevel as Effort } from "./types"

export interface ProtocolDelta {
  content?: string
  reasoning?: string
  toolCall?: { index: number; id: string; name: string; argumentsDelta: string }
}

const BUDGET: Record<Exclude<Effort, "off">, number> = { low: 2048, medium: 8192, high: 16384, max: 32000 }
const ANSWER_TOKENS = 8192
const PROBE_TIMEOUT_MS = 20000

export type FinishReason = "stop" | "tool_calls" | "length" | "other"

function normalizeFinishReason(reason: string | null | undefined): FinishReason | null {
  if (!reason) return null
  const value = reason.toLowerCase()
  if (value === "finish_reason_unspecified") return null
  if (value === "stop" || value === "end_turn" || value === "stop_sequence") return "stop"
  if (value === "tool_calls" || value === "tool_use" || value === "function_call") return "tool_calls"
  if (value === "length" || value === "max_tokens" || value === "max_output_tokens") return "length"
  return "other"
}

function hostOf(baseUrl: string) {
  try {
    return new URL(baseUrl).host.toLowerCase()
  } catch {
    return baseUrl.toLowerCase()
  }
}

function vendorOf(provider: AiProvider, modelId: string) {
  const host = hostOf(provider.baseUrl)
  const model = modelId.toLowerCase()
  if (model.startsWith("deepseek") || host.includes("deepseek")) return "deepseek"
  if (model.startsWith("qwen") || host.includes("dashscope") || host.includes("aliyuncs")) return "qwen"
  return "openai"
}

function keyAndFetch(provider: AiProvider, groupId?: string) {
  const useEnv = !provider.apiKey && Boolean(provider.envName)
  return {
    apiKey: provider.apiKey || "unused",
    fetch: createAiFetch(useEnv ? provider.envName : undefined, groupId),
  }
}

function throwSdk(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error)
  throw new Error(message.slice(0, 200))
}

function parseJson(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}") as unknown
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

function followingTools(messages: ChatMessage[], index: number) {
  const tools: ChatMessage[] = []
  for (let cursor = index + 1; cursor < messages.length && messages[cursor].role === "tool"; cursor += 1) {
    tools.push(messages[cursor])
  }
  return tools
}

function toolName(messages: ChatMessage[], index: number, tool: ChatMessage) {
  return messages[index].tool_calls?.find((call) => call.id === tool.tool_call_id)?.function.name || "read_document"
}

function anthropicMessages(messages: ChatMessage[]): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message.role === "system" || message.role === "tool") continue
    if (message.role === "user") {
      out.push({ role: "user", content: message.content })
      continue
    }
    const blocks: Anthropic.ContentBlockParam[] = []
    if (message.extra?.redactedThinking) blocks.push({ type: "redacted_thinking", data: message.extra.redactedThinking })
    if (message.extra?.signature) {
      blocks.push({ type: "thinking", thinking: message.reasoning_content || "", signature: message.extra.signature })
    }
    if (message.content) blocks.push({ type: "text", text: message.content })
    for (const call of message.tool_calls || []) {
      blocks.push({ type: "tool_use", id: call.id, name: call.function.name, input: parseJson(call.function.arguments) })
    }
    if (!blocks.length) continue
    out.push({ role: "assistant", content: blocks })
    const tools = followingTools(messages, index)
    if (tools.length) {
      out.push({
        role: "user",
        content: tools.map((tool) => ({
          type: "tool_result" as const,
          tool_use_id: tool.tool_call_id || "",
          content: tool.content,
        })),
      })
    }
  }
  return out
}

function responsesInput(messages: ChatMessage[]) {
  const input: unknown[] = []
  for (const message of messages) {
    if (message.role === "system") continue
    if (message.role === "tool") {
      input.push({ type: "function_call_output", call_id: message.tool_call_id, output: message.content })
      continue
    }
    if (message.role === "user") {
      input.push({ role: "user", content: message.content })
      continue
    }
    if (message.extra?.responsesItems?.length) {
      input.push(...message.extra.responsesItems)
      continue
    }
    if (message.tool_calls?.length) {
      for (const call of message.tool_calls) {
        input.push({ type: "function_call", call_id: call.id, name: call.function.name, arguments: call.function.arguments || "{}" })
      }
      continue
    }
    if (message.content) input.push({ role: "assistant", content: message.content })
  }
  return input
}

function geminiContents(messages: ChatMessage[]) {
  const contents: Content[] = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message.role === "system" || message.role === "tool") continue
    if (message.role === "user") {
      contents.push({ role: "user", parts: [{ text: message.content }] })
      continue
    }
    const parts = message.extra?.geminiParts?.length
      ? message.extra.geminiParts
      : [
          ...(message.content ? [{ text: message.content }] : []),
          ...(message.tool_calls || []).map((call) => ({
            functionCall: { id: call.id, name: call.function.name, args: parseJson(call.function.arguments) },
          })),
        ]
    if (parts.length) contents.push({ role: "model", parts })
    const tools = followingTools(messages, index)
    if (!tools.length) continue
    contents.push({
      role: "user",
      parts: tools.map((tool) => ({
        functionResponse: {
          id: tool.tool_call_id,
          name: toolName(messages, index, tool),
          response: { output: tool.content },
        },
      })),
    })
  }
  return contents
}

function readUsage(raw: {
  prompt_tokens?: number | null
  input_tokens?: number | null
  prompt_tokens_details?: { cached_tokens?: number | null } | null
  input_tokens_details?: { cached_tokens?: number | null } | null
  prompt_cache_hit_tokens?: number | null
  cache_read_input_tokens?: number | null
  cache_creation_input_tokens?: number | null
} | null | undefined): ContextUsage | undefined {
  if (!raw) return undefined
  const cached = raw.prompt_tokens_details?.cached_tokens
    ?? raw.input_tokens_details?.cached_tokens
    ?? raw.prompt_cache_hit_tokens
    ?? raw.cache_read_input_tokens
    ?? 0
  if (typeof raw.prompt_tokens === "number") return { input: raw.prompt_tokens, cached }
  if (typeof raw.input_tokens === "number") {
    const created = raw.cache_creation_input_tokens ?? 0
    return { input: raw.input_tokens + cached + created, cached }
  }
  return undefined
}

function providerBase(baseUrl: string) {
  return baseUrl.replace(/\/v1\/?$/, "")
}

async function fetchModelIds(provider: AiProvider, signal?: AbortSignal) {
  const auth = keyAndFetch(provider)
  if (provider.protocol === "anthropic-messages") {
    const { default: AnthropicClient } = await import("@anthropic-ai/sdk")
    const client = new AnthropicClient({ apiKey: auth.apiKey, baseURL: providerBase(provider.baseUrl), fetch: auth.fetch, dangerouslyAllowBrowser: true, maxRetries: 0 })
    const page = await client.models.list(undefined, { signal })
    return page.data.map((item) => item.id).filter(Boolean)
  }
  if (provider.protocol === "gemini") {
    const { GoogleGenAI } = await import("@google/genai")
    const ai = new GoogleGenAI({
      apiKey: auth.apiKey,
      httpOptions: { baseUrl: provider.baseUrl, fetch: auth.fetch, retryOptions: { attempts: 1 } },
    })
    const pager = await ai.models.list({ config: { abortSignal: signal } })
    return pager.page.map((item) => item.name?.split("/").pop() || "").filter(Boolean)
  }
  const { default: OpenAIClient } = await import("openai")
  const client = new OpenAIClient({ apiKey: auth.apiKey, baseURL: provider.baseUrl, fetch: auth.fetch, dangerouslyAllowBrowser: true, maxRetries: 0 })
  const page = await client.models.list({ signal })
  return page.data.map((item) => item.id).filter(Boolean)
}

async function shortCompletion(provider: AiProvider, modelId: string) {
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const stopped = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      resolve()
    }, PROBE_TIMEOUT_MS)
  })
  try {
    await streamProvider({
      provider,
      modelId,
      messages: [{ role: "user", content: "hi" }],
      thinking: "off",
      onDelta: () => undefined,
      stopped,
      maxOutputTokens: 16,
    })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
  if (timedOut) throw new Error("连接测试超时")
}

export async function listProviderModels(provider: AiProvider, fallbackModelId?: string) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
  try {
    return await fetchModelIds(provider, controller.signal)
  } catch (error) {
    if (!fallbackModelId) {
      if (controller.signal.aborted) throw new Error("获取模型列表超时")
      throwSdk(error)
    }
    await shortCompletion(provider, fallbackModelId)
    return []
  } finally {
    clearTimeout(timer)
  }
}

export async function probeProvider(provider: AiProvider, modelId: string) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
  const ids = await fetchModelIds(provider, controller.signal).catch(() => null)
  clearTimeout(timer)
  if (ids && ids.length > 0) return
  await shortCompletion(provider, modelId)
}

export async function streamProvider(options: {
  provider: AiProvider
  modelId: string
  messages: ChatMessage[]
  thinking: Effort
  onDelta: (delta: ProtocolDelta) => void
  stopped: Promise<void>
  requestId?: string
  maxOutputTokens?: number
}): Promise<{ extra?: ChatExtra; usage?: ContextUsage; finishReason?: FinishReason | null } | undefined> {
  const controller = new AbortController()
  options.stopped.then(() => controller.abort())
  try {
    if (options.provider.protocol === "anthropic-messages") return await streamAnthropic(options, controller.signal)
    if (options.provider.protocol === "gemini") return await streamGemini(options, controller.signal)
    if (options.provider.protocol === "openai-responses") return await streamResponses(options, controller.signal)
    return await streamChat(options, controller.signal)
  } catch (error) {
    if (controller.signal.aborted) return undefined
    throwSdk(error)
  }
}

async function streamChat(options: Parameters<typeof streamProvider>[0], signal: AbortSignal) {
  const auth = keyAndFetch(options.provider, options.requestId)
  const { default: OpenAIClient } = await import("openai")
  const client = new OpenAIClient({ apiKey: auth.apiKey, baseURL: options.provider.baseUrl, fetch: auth.fetch, dangerouslyAllowBrowser: true, maxRetries: 0 })
  const vendor = vendorOf(options.provider, options.modelId)
  const body: Record<string, unknown> = {
    model: options.modelId,
    messages: options.messages.map((message) => {
      const hasCalls = (message.tool_calls?.length || 0) > 0
      return {
        role: message.role,
        content: hasCalls && !message.content ? null : message.content,
        tool_calls: hasCalls ? message.tool_calls : undefined,
        tool_call_id: message.tool_call_id,
        reasoning_content: vendor === "deepseek" && message.reasoning_content ? message.reasoning_content : undefined,
      }
    }),
    stream: true,
    stream_options: { include_usage: true },
    tools: AI_TOOLS,
    tool_choice: "auto",
  }
  if (options.thinking === "off") {
    if (vendor === "deepseek") body.thinking = { type: "disabled" }
    if (vendor === "qwen") {
      body.enable_thinking = false
      body.chat_template_kwargs = { enable_thinking: false }
    }
  } else if (vendor === "qwen") {
    body.enable_thinking = true
    body.chat_template_kwargs = { enable_thinking: true }
  } else {
    body.reasoning_effort = options.thinking
    if (vendor === "deepseek") body.thinking = { type: "enabled" }
  }
  if (options.maxOutputTokens) body.max_tokens = options.maxOutputTokens
  const stream = await client.chat.completions.create(body as unknown as OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming, { signal })
  let usage: ContextUsage | undefined
  let finishReason: FinishReason | null = null
  for await (const chunk of stream) {
    if (signal.aborted) return { usage, finishReason }
    const delta = chunk.choices[0]?.delta
    if (delta?.content) options.onDelta({ content: delta.content })
    const reasoning = (delta as { reasoning_content?: string } | undefined)?.reasoning_content
    if (reasoning) options.onDelta({ reasoning })
    for (const call of delta?.tool_calls || []) {
      options.onDelta({
        toolCall: {
          index: call.index,
          id: call.id || "",
          name: call.function?.name || "",
          argumentsDelta: call.function?.arguments || "",
        },
      })
    }
    const next = readUsage(chunk.usage)
    if (next) usage = next
    const reason = normalizeFinishReason(chunk.choices[0]?.finish_reason)
    if (reason) finishReason = reason
  }
  return { usage, finishReason }
}

async function streamResponses(options: Parameters<typeof streamProvider>[0], signal: AbortSignal) {
  const auth = keyAndFetch(options.provider, options.requestId)
  const { default: OpenAIClient } = await import("openai")
  const client = new OpenAIClient({ apiKey: auth.apiKey, baseURL: options.provider.baseUrl, fetch: auth.fetch, dangerouslyAllowBrowser: true, maxRetries: 0 })
  const stream = await client.responses.create({
    model: options.modelId,
    input: responsesInput(options.messages),
    stream: true,
    instructions: options.messages.find((message) => message.role === "system")?.content,
    reasoning: { effort: options.thinking === "off" ? "none" : options.thinking },
    tools: AI_TOOLS.map((tool) => ({
      type: "function" as const,
      name: tool.function.name,
      description: tool.function.description,
      parameters: tool.function.parameters,
      strict: false,
    })),
    ...(options.maxOutputTokens ? { max_output_tokens: options.maxOutputTokens } : {}),
  } as OpenAI.Responses.ResponseCreateParamsStreaming, { signal })
  const names = new Map<string, { index: number; name: string }>()
  const items: unknown[] = []
  let usage: ContextUsage | undefined
  let finishReason: FinishReason | null = null
  let index = 0
  for await (const event of stream) {
    if (signal.aborted) break
    if (event.type === "error") throw new Error(event.message || "Responses 请求失败")
    if (event.type === "response.failed") throw new Error(event.response.error?.message || "Responses 请求失败")
    if (event.type === "response.incomplete") {
      finishReason = event.response.incomplete_details?.reason === "max_output_tokens" ? "length" : "other"
      usage = readUsage(event.response.usage) ?? usage
    }
    if (event.type === "response.output_text.delta") options.onDelta({ content: event.delta })
    if (event.type === "response.reasoning_text.delta" || event.type === "response.reasoning_summary_text.delta") {
      options.onDelta({ reasoning: event.delta })
    }
    if (event.type === "response.output_item.added" && event.item.type === "function_call") {
      names.set(event.item.id || String(index), { index, name: event.item.name })
      options.onDelta({ toolCall: { index, id: event.item.call_id || event.item.id || "", name: event.item.name, argumentsDelta: "" } })
      index += 1
    }
    if (event.type === "response.function_call_arguments.delta") {
      const known = names.get(event.item_id) || { index: 0, name: "" }
      options.onDelta({ toolCall: { index: known.index, id: "", name: known.name, argumentsDelta: event.delta } })
    }
    if (event.type === "response.output_item.done") {
      const kind = event.item.type
      if (kind === "reasoning" || kind === "function_call" || kind === "message") items.push(event.item)
    }
    if (event.type === "response.completed") {
      finishReason = "stop"
      usage = readUsage(event.response.usage) ?? usage
    }
  }
  return { extra: items.length ? { responsesItems: items } : undefined, usage, finishReason }
}

async function streamAnthropic(options: Parameters<typeof streamProvider>[0], signal: AbortSignal) {
  const auth = keyAndFetch(options.provider, options.requestId)
  const { default: AnthropicClient } = await import("@anthropic-ai/sdk")
  const client = new AnthropicClient({ apiKey: auth.apiKey, baseURL: providerBase(options.provider.baseUrl), fetch: auth.fetch, dangerouslyAllowBrowser: true, maxRetries: 0 })
  const budget = options.thinking === "off" ? 0 : BUDGET[options.thinking]
  const maxTokens = options.maxOutputTokens ? Math.max(options.maxOutputTokens, budget + 1) : budget + ANSWER_TOKENS
  const stream = client.messages.stream({
    model: options.modelId,
    max_tokens: maxTokens,
    system: options.messages.find((message) => message.role === "system")?.content,
    messages: anthropicMessages(options.messages),
    thinking: options.thinking === "off" ? { type: "disabled" } : { type: "enabled", budget_tokens: budget },
    tools: AI_TOOLS.map((tool) => ({
      name: tool.function.name,
      description: tool.function.description,
      input_schema: { ...tool.function.parameters, type: "object" as const },
    })),
  }, { signal })
  let signature = ""
  let redactedThinking = ""
  let usage: ContextUsage | undefined
  let finishReason: FinishReason | null = null
  for await (const event of stream) {
    if (signal.aborted) break
    if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
      options.onDelta({ toolCall: { index: event.index, id: event.content_block.id, name: event.content_block.name, argumentsDelta: "" } })
    }
    if (event.type === "content_block_start" && event.content_block.type === "redacted_thinking") redactedThinking = event.content_block.data
    if (event.type === "message_start") usage = readUsage(event.message.usage) ?? usage
    if (event.type === "message_delta") {
      const next = readUsage(event.usage)
      const cached = event.usage.cache_read_input_tokens
      usage = next ?? (usage && typeof cached === "number" ? { ...usage, cached } : usage)
      finishReason = normalizeFinishReason(event.delta.stop_reason) ?? finishReason
    }
    if (event.type === "content_block_delta" && event.delta.type === "text_delta") options.onDelta({ content: event.delta.text })
    if (event.type === "content_block_delta" && event.delta.type === "thinking_delta") options.onDelta({ reasoning: event.delta.thinking })
    if (event.type === "content_block_delta" && event.delta.type === "signature_delta") signature += event.delta.signature
    if (event.type === "content_block_delta" && event.delta.type === "input_json_delta") {
      options.onDelta({ toolCall: { index: event.index, id: "", name: "", argumentsDelta: event.delta.partial_json } })
    }
  }
  return {
    extra: { signature: signature || undefined, redactedThinking: redactedThinking || undefined },
    usage,
    finishReason,
  }
}

async function streamGemini(options: Parameters<typeof streamProvider>[0], signal: AbortSignal) {
  const auth = keyAndFetch(options.provider, options.requestId)
  const { GoogleGenAI, ThinkingLevel } = await import("@google/genai")
  const ai = new GoogleGenAI({
    apiKey: auth.apiKey,
    httpOptions: { baseUrl: options.provider.baseUrl, fetch: auth.fetch, retryOptions: { attempts: 1 } },
  })
  const level = options.thinking === "low" ? ThinkingLevel.LOW : options.thinking === "medium" ? ThinkingLevel.MEDIUM : ThinkingLevel.HIGH
  const stream = await ai.models.generateContentStream({
    model: options.modelId,
    contents: geminiContents(options.messages),
    config: {
      systemInstruction: options.messages.find((message) => message.role === "system")?.content,
      abortSignal: signal,
      thinkingConfig: options.thinking === "off" ? undefined : { thinkingLevel: level },
      ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
      tools: [{
        functionDeclarations: AI_TOOLS.map((tool) => ({
          name: tool.function.name,
          description: tool.function.description,
          parametersJsonSchema: tool.function.parameters,
        })),
      }],
    },
  })
  const parts: Array<Record<string, unknown>> = []
  let usage: ContextUsage | undefined
  let finishReason: FinishReason | null = null
  let index = 0
  for await (const chunk of stream) {
    if (signal.aborted) break
    const candidate = chunk.candidates?.[0]
    for (const part of candidate?.content?.parts || []) {
      if (part.functionCall?.name) {
        const id = part.functionCall.id || `call_${index}`
        const saved: Record<string, unknown> = {
          functionCall: { id, name: part.functionCall.name, args: part.functionCall.args || {} },
        }
        if (part.thoughtSignature) saved.thoughtSignature = part.thoughtSignature
        parts.push(saved)
        options.onDelta({
          toolCall: {
            index,
            id,
            name: part.functionCall.name,
            argumentsDelta: JSON.stringify(part.functionCall.args || {}),
          },
        })
        index += 1
        continue
      }
      if (!part.text && !part.thought && !part.thoughtSignature) continue
      const saved: Record<string, unknown> = {}
      if (part.text) saved.text = part.text
      if (part.thought) saved.thought = true
      if (part.thoughtSignature) saved.thoughtSignature = part.thoughtSignature
      parts.push(saved)
      if (part.thought && part.text) options.onDelta({ reasoning: part.text })
      else if (part.text) options.onDelta({ content: part.text })
    }
    if (chunk.usageMetadata?.promptTokenCount != null) {
      usage = { input: chunk.usageMetadata.promptTokenCount, cached: chunk.usageMetadata.cachedContentTokenCount ?? 0 }
    }
    finishReason = normalizeFinishReason(candidate?.finishReason) ?? finishReason
  }
  return { extra: parts.length ? { geminiParts: parts } : undefined, usage, finishReason }
}
