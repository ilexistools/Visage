import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { ArrowUp, ChevronDown, ChevronUp, History, Paperclip, Settings, SquarePen, Trash2, Undo2, X } from 'lucide-react'
import { api, del, put } from './api'

const providers = {
  openai: 'OpenAI (API)', claude: 'Claude (Anthropic API)', deepseek: 'DeepSeek', lm_studio: 'LM Studio (local)',
  codex_cli: 'Codex / ChatGPT (CLI)', claude_code: 'Claude Code (CLI)',
}
type Provider = keyof typeof providers
const usesCli = (provider: Provider) => provider === 'codex_cli' || provider === 'claude_code'
type Preferences = { provider: Provider; models: Partial<Record<Provider, string>>; localPort: number }
type SavedSettings = Preferences & { saved: boolean; savedKeys: Provider[] }
type ChatUndo = { id: string; createdProject?: boolean; undone?: boolean }
export type ChatAttachment = { id: string; name: string; size: number }
type ChatMessage = { role: 'user' | 'assistant'; content: string; undo?: ChatUndo; attachments?: ChatAttachment[] }
type ChatInput = { role: ChatMessage['role']; content: string; attachmentIds?: string[] }
export type ChatSettings = { provider: Provider; model: string; localPort: number }
export type ChatResult = { reply?: string; error?: string; projectId?: string; changed: boolean; undoId?: string; createdProject?: boolean; undoError?: string }
export type ChatRequest = {
  settings: ChatSettings; messages: ChatInput[]; conversationId: string; files: File[];
  onUploaded: (attachments: ChatAttachment[]) => void;
}

const defaults: Preferences = { provider: 'openai', models: {}, localPort: 1234 }
const preferenceKey = 'visage-chat-settings'
const historyKey = 'visage-chat-history-v1'
type Conversation = { id: string; projectId: string; messages: ChatMessage[]; updatedAt: number }
type ChatHistory = { conversations: Conversation[]; active: Record<string, string | null> }
type ClearTarget = Conversation | 'all' | null
const emptyHistory: ChatHistory = { conversations: [], active: {} }
const emptyMessages: ChatMessage[] = []
const conversationTitle = (item: Conversation) => {
  const first = item.messages.find(message => message.role === 'user')
  return first?.content.replace(/\s+/g, ' ').slice(0, 90) || first?.attachments?.[0]?.name || 'Conversation'
}

function readHistory(): ChatHistory {
  try {
    const saved = JSON.parse(localStorage.getItem(historyKey) || 'null') as ChatHistory | null
    if (saved && Array.isArray(saved.conversations) && saved.active && typeof saved.active === 'object') return saved
  } catch { /* storage unavailable */ }
  return emptyHistory
}

function upsertConversation(history: ChatHistory, conversation: Conversation): ChatHistory {
  const previous = history.conversations.find(item => item.id === conversation.id)
  const active = { ...history.active, [conversation.projectId]: conversation.id }
  if (previous && previous.projectId !== conversation.projectId) active[previous.projectId] = null
  return { conversations: [conversation, ...history.conversations.filter(item => item.id !== conversation.id)], active }
}

const markdownTags = ['p', 'br', 'strong', 'em', 's', 'blockquote', 'ul', 'ol', 'li', 'pre', 'code', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td']
function readPreferences(): Preferences {
  try {
    const stored = JSON.parse(localStorage.getItem(preferenceKey) || 'null') as Preferences | null
    if (stored && Object.hasOwn(providers, stored.provider) && stored.models && Number.isInteger(stored.localPort)) return stored
  } catch { /* storage unavailable */ }
  return defaults
}

export function WorkflowChat({ projectId, busy, disabled, onSend, onUndo }: {
  projectId: string
  busy: boolean
  disabled: boolean
  onSend: (request: ChatRequest) => Promise<ChatResult>
  onUndo: (id: string) => Promise<{ projectRemoved: boolean }>
}) {
  const [preferences, setPreferences] = useState(readPreferences)
  const [savedKeys, setSavedKeys] = useState<Provider[]>([])
  const [loadingSettings, setLoadingSettings] = useState(true)
  const [savingSettings, setSavingSettings] = useState(false)
  const [settingsError, setSettingsError] = useState('')
  const [history, setHistory] = useState(readHistory)
  const [storageError, setStorageError] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [confirmClear, setConfirmClear] = useState<ClearTarget>(null)
  const [draft, setDraft] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [composeError, setComposeError] = useState('')
  const [clearing, setClearing] = useState(false)
  const [undoing, setUndoing] = useState<string | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [collapsed, setCollapsed] = useState(false)
  const [settings, setSettings] = useState<Preferences | null>(null)
  const [keyDraft, setKeyDraft] = useState('')
  const [removeKey, setRemoveKey] = useState(false)
  const log = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const historyFromAnotherTab = useRef<ChatHistory | null>(null)
  const projectConversations = history.conversations.filter(item => item.projectId === projectId)
  const conversation = projectConversations.find(item => item.id === history.active[projectId])
  const messages = conversation?.messages ?? emptyMessages
  const error = conversation ? errors[conversation.id] : undefined
  const model = preferences.models[preferences.provider]?.trim() ?? ''
  const setError = (id: string, message: string) => setErrors(old => ({ ...old, [id]: message }))

  useEffect(() => { if (log.current) log.current.scrollTop = log.current.scrollHeight }, [messages, busy, collapsed, historyOpen])
  useEffect(() => { setDraft(''); setFiles([]); setComposeError(''); setHistoryOpen(false); setConfirmClear(null) }, [projectId])
  useEffect(() => {
    const request = new AbortController()
    api<SavedSettings>('/chat/settings', { signal: request.signal }).then(result => {
      if (!request.signal.aborted && result.saved) {
        setPreferences(result)
        setSavedKeys(result.savedKeys)
      }
    }).catch(reason => {
      if (!request.signal.aborted) setSettingsError((reason as Error).message)
    }).finally(() => { if (!request.signal.aborted) setLoadingSettings(false) })
    return () => request.abort()
  }, [])
  useEffect(() => {
    if (history === historyFromAnotherTab.current) return
    try { localStorage.setItem(historyKey, JSON.stringify(history)); setStorageError(false) }
    catch { setStorageError(true) }
  }, [history])
  useEffect(() => {
    const syncHistory = (event: StorageEvent) => {
      if (event.storageArea !== localStorage || (event.key !== historyKey && event.key !== null)) return
      const saved = readHistory()
      historyFromAnotherTab.current = saved
      setHistory(saved)
    }
    window.addEventListener('storage', syncHistory)
    return () => window.removeEventListener('storage', syncHistory)
  }, [])

  const switchConversation = (id: string | null) => {
    setHistory(old => ({ ...old, active: { ...old.active, [projectId]: id } }))
    setDraft('')
    setFiles([])
    setComposeError('')
    setHistoryOpen(false)
    setConfirmClear(null)
    setCollapsed(false)
    requestAnimationFrame(() => composer.current?.focus())
  }

  const clearConversations = async () => {
    if (!confirmClear || busy || clearing) return
    const selected = confirmClear === 'all' ? history.conversations : [confirmClear]
    setClearing(true)
    setComposeError('')
    const results = await Promise.allSettled(selected.map(async item => {
      if (item.messages.some(message => message.attachments?.length)) await del(`/chat/attachments/${item.id}`)
      return item.id
    }))
    const removed = new Set(results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []))
    setHistory(old => ({
      conversations: old.conversations.filter(item => !removed.has(item.id)),
      active: Object.fromEntries(Object.entries(old.active).map(([id, active]) => [id, active && removed.has(active) ? null : active])),
    }))
    if (conversation && removed.has(conversation.id)) { setDraft(''); setFiles([]) }
    if (removed.size < selected.length) setComposeError('Some conversations could not be deleted. Try again.')
    setClearing(false)
    setConfirmClear(null)
    if (!historyOpen) requestAnimationFrame(() => composer.current?.focus())
  }

  const addFiles = (incoming: File[]) => {
    if (busy || clearing || confirmClear || !incoming.length) return
    const next = [...files, ...incoming]
    if (next.length > 4 || next.some(file => file.size > 8_000_000) || next.reduce((total, file) => total + file.size, 0) > 16_000_000) {
      setComposeError('Attach up to four files, 8 MB each and 16 MB total.')
      return
    }
    setComposeError('')
    setFiles(next)
  }

  const openSettings = () => {
    setKeyDraft('')
    setRemoveKey(false)
    setSettings(preferences)
  }

  const saveSettings = async () => {
    if (!settings || savingSettings) return
    setSavingSettings(true)
    setSettingsError('')
    try {
      const { provider, models, localPort } = settings
      const saved = await put<SavedSettings>('/chat/settings', {
        provider, model: models[provider], localPort, previousModels: readPreferences().models,
        apiKey: usesCli(provider) ? undefined : removeKey ? null : keyDraft.trim() || undefined,
      })
      setPreferences(saved)
      setSavedKeys(saved.savedKeys)
      setKeyDraft('')
      setSettings(null)
      if (conversation) setError(conversation.id, '')
    } catch (reason) {
      setSettingsError((reason as Error).message)
    } finally {
      setSavingSettings(false)
    }
  }

  const send = async () => {
    const content = draft.trim()
    if ((!content && !files.length) || busy || disabled || loadingSettings || confirmClear || clearing) return
    if (!model && !usesCli(preferences.provider)) { openSettings(); return }
    let pending: Conversation = {
      id: conversation?.id ?? crypto.randomUUID(), projectId,
      messages: [...messages, { role: 'user', content }], updatedAt: Date.now(),
    }
    let submitted = false
    setComposeError('')
    setError(pending.id, '')
    try {
      const recent = pending.messages.slice(-31)
      while (recent[0]?.role === 'assistant') recent.shift()
      const result = await onSend({
        settings: { provider: preferences.provider, model, localPort: preferences.localPort }, conversationId: pending.id, files,
        messages: recent.map(({ role, content, undo, attachments }) => ({
          role, content: undo?.undone ? `${content.slice(0, 15920)}\n[The user undid the changes from this message.]` : content.slice(0, 16000),
          attachmentIds: attachments?.map(file => file.id),
        })),
        onUploaded: attachments => {
          if (attachments.length) pending = { ...pending, messages: [...messages, { role: 'user', content, attachments }] }
          submitted = true
          const snapshot = pending
          setHistory(old => upsertConversation(old, snapshot))
          setDraft('')
          setFiles([])
        },
      })
      const reply = result.reply ?? (result.undoId ? 'Some changes were applied before the chat stopped.' : undefined)
      const undo = result.undoId ? { id: result.undoId, createdProject: result.createdProject } : undefined
      const completed: Conversation = {
        ...pending, projectId: result.projectId ?? projectId, updatedAt: Date.now(),
        messages: reply ? [...pending.messages, { role: 'assistant', content: reply, undo }] : pending.messages,
      }
      setHistory(old => old.conversations.some(item => item.id === pending.id) ? upsertConversation(old, completed) : old)
      if (result.error || result.undoError) setError(pending.id, [result.error, result.undoError].filter(Boolean).join(' '))
    } catch (reason) {
      if (submitted) setError(pending.id, (reason as Error).message)
      else setComposeError((reason as Error).message)
    }
  }

  const undoChanges = async (undo: ChatUndo) => {
    if (!conversation || busy || disabled || undoing || undo.undone) return
    if (undo.createdProject && !window.confirm('Undo creation of this project and remove it from the Explorer?')) return
    setError(conversation.id, '')
    setUndoing(undo.id)
    try {
      const result = await onUndo(undo.id)
      setHistory(old => {
        const current = old.conversations.find(item => item.id === conversation.id)
        if (!current) return old
        return upsertConversation(old, {
          ...current, projectId: result.projectRemoved ? '' : current.projectId,
          messages: current.messages.map(message => message.undo?.id === undo.id ? { ...message, undo: { ...undo, undone: true } } : message),
        })
      })
    } catch (reason) {
      setError(conversation.id, (reason as Error).message)
    } finally {
      setUndoing(null)
    }
  }

  return <section className={`workflow-chat${collapsed ? ' chat-collapsed' : ''}`} aria-label="Workflow chat">
    <header className="workflow-chat-header">
      <button type="button" className="chat-toggle" aria-expanded={!collapsed} onClick={() => setCollapsed(value => !value)}>
        {collapsed ? <ChevronUp size={14} /> : <ChevronDown size={14} />}<strong>Chat</strong>
      </button>
      <button type="button" className="icon-plain" aria-label="New conversation" title="New conversation" disabled={busy || clearing} onClick={() => switchConversation(null)}><SquarePen size={15} /></button>
      <button type="button" className="icon-plain" aria-label="Conversation history" title="Conversation history" aria-expanded={!collapsed && historyOpen} disabled={busy || clearing} onClick={() => { setHistoryOpen(collapsed || !historyOpen); setCollapsed(false); setConfirmClear(null) }}><History size={15} /></button>
      <button type="button" className="icon-plain" aria-label="Clear chat" title="Clear chat" disabled={busy || clearing || !conversation} onClick={() => { if (conversation) setConfirmClear(conversation); setHistoryOpen(false); setCollapsed(false) }}><Trash2 size={15} /></button>
      <button type="button" className="icon-plain" aria-label="Chat settings" title="Chat settings" disabled={busy || loadingSettings} onClick={openSettings}><Settings size={15} /></button>
    </header>
    {!collapsed && <>
      {historyOpen ? <div className="workflow-chat-history" aria-label="Saved conversations">
        <strong>Conversation history</strong>
        <button type="button" className="chat-history-clear-all" disabled={busy || clearing || !history.conversations.length} onClick={() => setConfirmClear('all')}>Clear all conversations</button>
        {projectConversations.length ? <ul>{projectConversations.map(item => {
          const title = conversationTitle(item)
          return <li key={item.id}>
            <button type="button" className="chat-history-open" aria-current={item.id === conversation?.id ? 'true' : undefined} title={title} disabled={busy || clearing} onClick={() => switchConversation(item.id)}>
            <span>{title}</span><time dateTime={new Date(item.updatedAt).toISOString()}>{new Date(item.updatedAt).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}</time>
            </button>
            <button type="button" className="icon-plain chat-history-delete" title="Delete conversation" aria-label={`Delete conversation: ${title}`} disabled={busy || clearing} onClick={() => setConfirmClear(item)}><Trash2 size={14} aria-hidden="true" /></button>
          </li>
        })}</ul> : <p className="workflow-chat-empty">No saved conversations for this project.</p>}
      </div> : <div className="workflow-chat-log" role="log" aria-label="Conversation" ref={log}>
        {!messages.length && <p className="workflow-chat-empty">{projectId ? 'Ask about this workflow or describe a change.' : 'Describe the workflow you want to create.'}</p>}
        {messages.map(({ role, content, undo, attachments }, index) => <div className={`chat-message ${role}`} key={index}>
          <span className="chat-message-author">{role === 'user' ? 'You' : 'Visage'}</span>
          {!!attachments?.length && <div className="chat-attachments">{attachments.map(file => <a className="chat-attachment" key={file.id} title={file.name} download={file.name} href={`/api/chat/attachments/${conversation?.id}/${file.id}`}><Paperclip size={12} aria-hidden="true" /><span>{file.name}</span></a>)}</div>}
          {role === 'user' ? <div className="chat-user-content">{content}</div>
            : <div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(marked.parse(content, { async: false }), { ALLOWED_TAGS: markdownTags, ALLOWED_ATTR: ['href', 'title'], ALLOW_DATA_ATTR: false }) }} />}
          {undo && (undo.undone ? <span className="chat-undo-status">Changes undone</span> : <button type="button" className="chat-undo-button" disabled={!projectId || busy || disabled || !!undoing || !!confirmClear} onClick={() => { void undoChanges(undo) }}>
            <Undo2 size={13} aria-hidden="true" />{undoing === undo.id ? 'Undoing…' : 'Undo changes'}
          </button>)}
        </div>)}
        {busy && !undoing && <p className="chat-status" role="status">
          <span className="chat-activity" aria-hidden="true"><span /><span /><span /></span>
          <span>Working on the workflow…</span>
        </p>}
      </div>}
      {confirmClear && <div className="chat-clear-confirm" role="group" aria-label="Confirm clear chat">
        <p>{confirmClear === 'all' ? 'Delete all saved conversations for every project in this browser?' : `Delete “${conversationTitle(confirmClear)}”?`}</p>
        <button type="button" disabled={clearing} onClick={() => setConfirmClear(null)}>Cancel</button>
        <button type="button" disabled={clearing} className="chat-confirm-delete" onClick={() => { void clearConversations() }}>{clearing ? 'Deleting…' : confirmClear === 'all' ? 'Delete all' : 'Delete conversation'}</button>
      </div>}
      {storageError && <p className="chat-error" role="status">The browser could not save your conversation history.</p>}
      {error && <p className="chat-error" role="alert">{error}</p>}
      {composeError && <p className="chat-error" role="alert">{composeError}</p>}
      {!historyOpen && <form className="workflow-chat-compose" onSubmit={event => { event.preventDefault(); void send() }} onDragOver={event => {
        if (event.dataTransfer.types.includes('Files')) event.preventDefault()
      }} onDrop={event => {
        if (event.dataTransfer.files.length) { event.preventDefault(); addFiles(Array.from(event.dataTransfer.files)) }
      }}>
        {!!files.length && <div className="chat-attachments chat-attachments-draft">{files.map((file, index) => <div className="chat-attachment" key={index} title={file.name}>
          <span>{file.name}</span><button type="button" className="chat-attachment-remove" aria-label={`Remove ${file.name}`} disabled={busy} onClick={() => { setFiles(old => old.filter((_, i) => i !== index)); setComposeError('') }}><X size={12} /></button>
        </div>)}</div>}
        <input ref={picker} type="file" multiple hidden onChange={event => { addFiles(Array.from(event.target.files ?? [])); event.target.value = '' }} />
        <button type="button" className="chat-attach" aria-label="Attach files" title="Attach files (up to 4, 8 MB each)" disabled={busy || clearing || !!confirmClear || files.length >= 4} onClick={() => picker.current?.click()}><Paperclip size={15} /></button>
        <textarea ref={composer} aria-label="Message" placeholder="Message Visage" rows={2} maxLength={16000} value={draft} disabled={busy || clearing || !!confirmClear} onChange={event => setDraft(event.target.value)} onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send() }
        }} />
        <button type="submit" aria-label="Send message" title="Send message" disabled={(!draft.trim() && !files.length) || busy || disabled || !!confirmClear || loadingSettings || clearing}><ArrowUp size={15} /></button>
      </form>}
    </>}
    {settings && createPortal(<div className="modal-backdrop" onMouseDown={event => { if (!savingSettings && event.target === event.currentTarget) setSettings(null) }} onKeyDown={event => { if (!savingSettings && event.key === 'Escape') setSettings(null) }}>
      <form className="modal chat-settings" role="dialog" aria-modal="true" aria-labelledby="chat-settings-title" onSubmit={event => {
        event.preventDefault()
        void saveSettings()
      }}>
        <h2 id="chat-settings-title">Chat settings</h2>
        <label>Provider<select autoFocus disabled={savingSettings} value={settings.provider} onChange={event => {
          const provider = event.target.value as Provider
          setSettings({ ...settings, provider }); setKeyDraft(''); setRemoveKey(false)
        }}>{Object.entries(providers).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
        <label>Model ID<input required={!usesCli(settings.provider)} placeholder={usesCli(settings.provider) ? 'CLI default' : undefined} disabled={savingSettings} maxLength={200} value={settings.models[settings.provider] ?? ''} onChange={event => setSettings({ ...settings, models: { ...settings.models, [settings.provider]: event.target.value } })} /></label>
        {settings.provider === 'lm_studio' && <label>Local server port<input type="number" required disabled={savingSettings} min={1} max={65535} value={settings.localPort || ''} onChange={event => setSettings({ ...settings, localPort: Number(event.target.value) })} /></label>}
        {!usesCli(settings.provider) && <label>API key<input type="password" autoComplete="off" disabled={removeKey || savingSettings} placeholder={savedKeys.includes(settings.provider) ? 'Saved — enter a value to replace' : undefined} maxLength={4096} value={keyDraft} onChange={event => setKeyDraft(event.target.value)} /></label>}
        {savedKeys.includes(settings.provider) && <label className="chat-remove-key"><input type="checkbox" checked={removeKey} disabled={savingSettings} onChange={event => setRemoveKey(event.target.checked)} />Remove saved key</label>}
        <p className="chat-settings-hint">{usesCli(settings.provider) ? <>Install the CLI on this computer and sign in with <code>{settings.provider === 'codex_cli' ? 'codex login' : 'claude auth login'}</code>. Visage uses that CLI session.</>
          : settings.provider === 'lm_studio' ? 'Start the local LM Studio server and use a model with tool support. Enter a key if the server requires one.' : 'The selected provider receives the messages and project content used by the chat. The key is saved on this computer.'}</p>
        {settingsError && <p className="chat-settings-error" role="alert">{settingsError}</p>}
        <div className="modal-actions"><button type="button" disabled={savingSettings} onClick={() => setSettings(null)}>Cancel</button><button type="submit" className="create" disabled={savingSettings || (!usesCli(settings.provider) && !settings.models[settings.provider]?.trim())}>{savingSettings ? 'Saving…' : 'Save'}</button></div>
      </form>
    </div>, document.body)}
  </section>
}
