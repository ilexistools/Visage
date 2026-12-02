import { join } from 'node:path'
import { z } from 'zod'
import { badRequest, dataDir, readJson, withLock, writeJson } from './store.ts'

const provider = z.enum(['openai', 'claude', 'deepseek', 'lm_studio', 'codex_cli', 'claude_code'])
type Provider = z.infer<typeof provider>
export const isCliProvider = (id: Provider): id is 'codex_cli' | 'claude_code' => id === 'codex_cli' || id === 'claude_code'
const model = z.string().trim().max(200)
const apiKey = z.string().trim().min(1).max(4096).regex(/^[\x21-\x7e]+$/)
const localPort = z.number().int().min(1).max(65535).default(1234)
const models = z.partialRecord(provider, model)
const chatFields = z.object({ provider, model: model.default(''), localPort })
const validModel = ({ provider, model }: { provider: Provider; model: string }) => isCliProvider(provider) ? !model || /^[a-z0-9][\w./:-]*$/i.test(model) : !!model
export const chatSettingsSchema = chatFields.refine(validModel)
const update = chatFields.extend({ apiKey: apiKey.nullable().optional(), previousModels: models.optional() }).refine(validModel)
const stored = z.object({ provider, models, localPort, keys: z.partialRecord(provider, apiKey) })
type Stored = z.infer<typeof stored>

const settingsPath = () => join(dataDir(), 'chat-settings.json')
const readSettings = () => stored.nullable().parse(readJson<unknown>(settingsPath(), null))

function publicSettings(settings: Stored | null) {
  return {
    provider: settings?.provider ?? 'openai', models: settings?.models ?? {}, localPort: settings?.localPort ?? 1234,
    saved: settings !== null,
    savedKeys: provider.options.filter(id => !isCliProvider(id) && !!settings?.keys[id]),
  }
}

export const getChatSettings = () => publicSettings(readSettings())
export const getChatApiKey = (id: Provider) => readSettings()?.keys[id]

export function putChatSettings(input: unknown) {
  const parsed = update.safeParse(input)
  if (!parsed.success) throw badRequest('Enter a valid model ID, server port and API key.')
  const { provider, model, localPort, apiKey, previousModels } = parsed.data
  return withLock(settingsPath(), () => {
    const previous = readSettings()
    const keys = { ...previous?.keys }
    if (apiKey === null || isCliProvider(provider)) delete keys[provider]
    else if (apiKey !== undefined) keys[provider] = apiKey
    const next: Stored = { provider, models: { ...(previous?.models ?? previousModels), [provider]: model }, localPort, keys }
    writeJson(settingsPath(), next, 0o600)
    return publicSettings(next)
  })
}
