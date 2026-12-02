import { z } from 'zod'
import { createCliProvider } from './chatCli.ts'
import { chatSettingsSchema, getChatApiKey, isCliProvider } from './chatSettings.ts'
import { badRequest, HttpError } from './store.ts'

type Settings = z.infer<typeof chatSettingsSchema>
export type ChatMedia = { name: string; kind: 'image' | 'pdf'; mediaType: string; data: string }
export type ChatMessage = { role: 'user' | 'assistant'; content: string; media?: ChatMedia[] }
export type ChatTool = { name: string; description?: string; inputSchema: Record<string, unknown> }
export type ToolCall = { id: string; name: string; input: unknown }
type ToolResult = { text: string; isError?: boolean }

const endpoints = {
  openai: ['https://api.openai.com/v1/responses', 'OPENAI_API_KEY', 'OpenAI'],
  claude: ['https://api.anthropic.com/v1/messages', 'ANTHROPIC_API_KEY', 'Claude'],
  deepseek: ['https://api.deepseek.com/chat/completions', 'DEEPSEEK_API_KEY', 'DeepSeek'],
  lm_studio: ['', 'LM_STUDIO_API_KEY', 'LM Studio'],
} as const

export function acceptsMedia(settings: Settings, kind: ChatMedia['kind']): boolean {
  if (isCliProvider(settings.provider)) return false
  if (kind === 'pdf') return settings.provider === 'openai' || settings.provider === 'claude'
  return settings.provider !== 'deepseek' || /^(deepseek-flash|deepseek-v4-flash-vision-exp)$/.test(settings.model)
}

function encodeMessage(provider: Settings['provider'], { role, content, media }: ChatMessage) {
  if (!media?.length) return { role, content }
  const parts: object[] = [{ type: provider === 'openai' ? 'input_text' : 'text', text: content }]
  for (const item of media) {
    const dataUrl = `data:${item.mediaType};base64,${item.data}`
    if (provider === 'openai') {
      parts.push(item.kind === 'pdf' ? { type: 'input_file', filename: item.name, file_data: dataUrl }
        : { type: 'input_image', image_url: dataUrl, detail: 'auto' })
    } else if (provider === 'claude') {
      const source = { type: 'base64', media_type: item.mediaType, data: item.data }
      parts.push(item.kind === 'pdf' ? { type: 'document', title: item.name, source } : { type: 'image', source })
    } else {
      parts.push({ type: 'image_url', image_url: { url: dataUrl } })
    }
  }
  return { role, content: parts }
}

function parseArguments(input: unknown): unknown {
  if (typeof input !== 'string') return input
  try { return JSON.parse(input) } catch { return null }
}

type CompletionMessage = {
  content?: string | null
  refusal?: string
  reasoning_content?: string | null
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[]
}
type ClaudeBlock = { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: unknown }
type ResponseItem =
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'message'; content: ({ type: 'output_text'; text: string } | { type: 'refusal'; refusal: string })[] }
  | { type: 'reasoning' }

async function providerError(response: Response, apiKey?: string): Promise<string> {
  if (response.status === 401 || response.status === 403) return 'Check the API key and project permissions.'
  if (response.status === 429) return 'Check the rate limit or account quota.'
  const body = await response.json().catch(() => null) as { error?: { message?: unknown } } | null
  if (typeof body?.error?.message !== 'string') return 'Check the model ID and its tool support.'
  const message = apiKey ? body.error.message.replaceAll(apiKey, '[redacted]') : body.error.message
  return message.replace(/\bsk-[\w*-]+/gi, '[redacted]').replace(/\s+/g, ' ').trim().slice(0, 500)
}

export function createChatProvider(settings: Settings, system: string, history: ChatMessage[], signal: AbortSignal) {
  const { provider, model, localPort } = settings
  if (isCliProvider(provider)) return createCliProvider(provider, model, system, history, signal)
  const [endpoint, env, label] = endpoints[provider]
  const apiKey = getChatApiKey(provider) || process.env[env]
  if (provider !== 'lm_studio' && !apiKey) throw badRequest(`Enter a ${label} API key in Chat Settings or set ${env}.`)
  const claude = provider === 'claude'
  const openai = provider === 'openai'
  const messages: object[] = history.map(message => encodeMessage(provider, message))
  if (!claude && !openai) messages.unshift({ role: 'system', content: system })
  const url = provider === 'lm_studio' ? `http://127.0.0.1:${localPort}/v1/chat/completions` : endpoint
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (claude) { headers['x-api-key'] = apiKey!; headers['anthropic-version'] = '2023-06-01' }
  else if (apiKey) headers.Authorization = `Bearer ${apiKey}`

  return async (tools: ChatTool[], runTool: (call: ToolCall) => Promise<ToolResult>) => {
    const functions = tools.map(({ name, description, inputSchema }) => ({ name, description, parameters: inputSchema }))
    const body = openai ? {
      model, instructions: system, input: messages, store: false,
      include: ['reasoning.encrypted_content'],
      tools: functions.map(tool => ({ type: 'function', ...tool, strict: false })),
    } : claude ? {
      model, messages, system, max_tokens: 8192,
      tools: tools.map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema })),
    } : {
      model, messages,
      tools: functions.map(tool => ({ type: 'function', function: tool })),
      ...(provider === 'deepseek' ? { thinking: { type: 'disabled' } } : {}),
    }
    let response
    try {
      response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal })
    } catch {
      if (signal.aborted) throw new HttpError(504, 'The chat request stopped or timed out.')
      throw new HttpError(502, provider === 'lm_studio' ? `Could not reach LM Studio on port ${localPort}. Start its local server and check the port.` : `Could not reach ${label}.`)
    }
    if (!response.ok) {
      const help = await providerError(response, apiKey)
      throw new HttpError(502, `${label} returned HTTP ${response.status}. ${help}`)
    }

    if (openai) {
      const result = await response.json() as { output?: ResponseItem[]; status?: string; incomplete_details?: { reason?: string } }
      if (!Array.isArray(result.output) || result.status === 'failed' || result.status === 'incomplete') {
        const reason = result.incomplete_details?.reason
        throw new HttpError(502, `OpenAI returned an incomplete response${reason ? ` (${reason})` : ''}.`)
      }
      const calls = result.output.filter(item => item.type === 'function_call')
      if (!calls.length) {
        const text = result.output.flatMap(item => item.type === 'message'
          ? item.content.map(content => content.type === 'output_text' ? content.text : content.refusal) : []).join('\n')
        return { done: true, text }
      }
      messages.push(...result.output)
      for (const call of calls) {
        const output = await runTool({ id: call.call_id, name: call.name, input: parseArguments(call.arguments) })
        messages.push({ type: 'function_call_output', call_id: call.call_id, output: output.text })
      }
      return { done: false }
    }

    if (claude) {
      const result = await response.json() as { content?: ClaudeBlock[]; stop_reason?: string }
      if (!Array.isArray(result.content) || result.stop_reason === 'max_tokens') throw new HttpError(502, 'Claude returned an incomplete response.')
      const calls = result.content.filter(block => block.type === 'tool_use')
      if (!calls.length) return { done: true, text: result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n') }
      messages.push({ role: 'assistant', content: result.content })
      const outputs = []
      for (const call of calls) {
        const result = await runTool(call)
        outputs.push({ type: 'tool_result', tool_use_id: call.id, content: result.text, is_error: !!result.isError })
      }
      messages.push({ role: 'user', content: outputs })
      return { done: false }
    }

    const result = await response.json() as { choices?: { message: CompletionMessage; finish_reason?: string }[] }
    const choice = result.choices?.[0]
    const message = choice?.message
    if (!message || choice.finish_reason === 'length') throw new HttpError(502, `${label} returned an incomplete response.`)
    if (!message.tool_calls?.length) return { done: true, text: message.content || message.refusal || '' }
    messages.push({ role: 'assistant', content: message.content ?? null, tool_calls: message.tool_calls,
      ...(provider === 'deepseek' && message.reasoning_content ? { reasoning_content: message.reasoning_content } : {}) })
    for (const call of message.tool_calls) {
      const output = await runTool({ id: call.id, name: call.function.name, input: parseArguments(call.function.arguments) })
      messages.push({ role: 'tool', tool_call_id: call.id, content: output.text })
    }
    return { done: false }
  }
}
