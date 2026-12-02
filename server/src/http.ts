import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdir, readdir, stat } from 'node:fs/promises'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { chat } from './chat.ts'
import { getChatSettings, putChatSettings } from './chatSettings.ts'
import { undoChatChanges } from './chatUndo.ts'
import { clearAttachments, getAttachment, readAttachment, saveAttachments } from './chatAttachments.ts'
import { exportPlugin } from './exporter.ts'
import { createMcpServer } from './mcp.ts'
import { workflowToMermaid } from './mermaid.ts'
import { getScenarios, testWorkflow } from './scenarios.ts'
import * as projects from './projects.ts'
import { badRequest, dataDir, expandHome, homeDir, HttpError, inside, notFound } from './store.ts'
import { BUILD, VERSION } from './version.ts'

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const MAX_BODY = 40_000_000
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
}

type Handler = (request: IncomingMessage, params: string[], body: () => Promise<any>, response: ServerResponse) => unknown | Promise<unknown>
type Route = [method: string, pattern: RegExp, handler: Handler]

function send(response: ServerResponse, status: number, body: unknown, type = 'application/json; charset=utf-8', headers: Record<string, string> = {}): void {
  const payload = typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body)
  response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...headers })
  response.end(payload)
}

class Raw {
  constructor(public body: string | Uint8Array, public type: string, public headers: Record<string, string> = {}) {}
}

function readBody(request: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) { reject(badRequest('Request body is too large')); request.destroy() }
      else chunks.push(chunk)
    })
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (!text) return resolve(undefined)
      try { resolve(JSON.parse(text)) } catch { reject(badRequest('Invalid JSON body')) }
    })
    request.on('error', reject)
  })
}

/**
 * Accept only requests from this machine's own pages and tools. A non-local Host blocks DNS
 * rebinding; Origin and Sec-Fetch-Site block other websites (including sandboxed frames, which
 * send `Origin: null`) from driving the API through the user's browser.
 */
function isLocalRequest(request: IncomingMessage): boolean {
  const hostname = (value: string) => { try { return new URL(`http://${value}`).hostname } catch { return '' } }
  if (!LOCAL_HOSTS.has(hostname(request.headers.host ?? ''))) return false
  const origin = request.headers.origin
  if (origin !== undefined) {
    try { if (!LOCAL_HOSTS.has(new URL(origin).hostname)) return false } catch { return false }
  }
  const site = request.headers['sec-fetch-site']
  return site === undefined || site === 'same-origin' || site === 'none'
}

/** Writes must be JSON, which browsers cannot send cross-site without a CORS preflight. */
function isJsonWrite(request: IncomingMessage): boolean {
  if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') return true
  if (request.headers['content-length'] === '0' || (request.headers['content-length'] === undefined && !request.headers['transfer-encoding'])) return true
  return (request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() === 'application/json'
}

/** List folders on the server's filesystem without opening a desktop window. */
async function folderPicker(request: IncomingMessage) {
  const requested = new URL(request.url ?? '/', 'http://localhost').searchParams.get('path')
  const windows = process.platform === 'win32'
  if (windows && requested === '') {
    const drives = Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', letter => letter + ':' + sep)
    const entries = await Promise.all(drives.map(async path => {
      const drive = await stat(path).catch(() => null)
      return drive?.isDirectory() ? { name: path, path } : null
    }))
    return { path: null, parent: null, windows, folders: entries.filter(entry => entry !== null) }
  }

  const path = resolve(expandHome(requested || homeDir()))
  const entries = await readdir(path, { withFileTypes: true }).catch(() => {
    throw badRequest('Could not list this folder. Check the path and permissions.')
  })
  const folders = await Promise.all(entries.map(async entry => {
    const child = join(path, entry.name)
    const directory = entry.isDirectory() || (entry.isSymbolicLink() && (await stat(child).catch(() => null))?.isDirectory())
    return directory ? { name: entry.name, path: child } : null
  }))
  const parent = dirname(path)
  return {
    path, parent: parent === path ? null : parent, windows,
    folders: folders.filter(folder => folder !== null).sort((a, b) => a.name.localeCompare(b.name)),
  }
}

async function createFolder(input: { parent?: unknown; name?: unknown } | undefined) {
  const { parent, name } = input ?? {}
  if (typeof parent !== 'string' || !isAbsolute(parent) || parent.includes('\0')) {
    throw badRequest('Choose a parent folder first.')
  }
  const folderName = typeof name === 'string' ? name.trim() : ''
  if (!folderName || folderName === '.' || folderName === '..' || /[/\\\x00-\x1f]/.test(folderName)) {
    throw badRequest('Enter a single folder name without slashes or control characters.')
  }
  if (process.platform === 'win32' && (
    /[<>:"|?*]|\.$/.test(folderName) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(\.|$)/i.test(folderName)
  )) {
    throw badRequest('That folder name is not allowed on Windows.')
  }
  const path = join(parent, folderName)
  try {
    await mkdir(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new HttpError(409, 'A file or folder with that name already exists.')
    throw badRequest('Could not create the folder. Check the name and parent folder permissions.')
  }
  return { path }
}

const id = String.raw`([^/]+)`
const routes: Route[] = [
  ['GET', /^\/api\/health$/, () => ({ status: 'ok', app: 'visage', version: VERSION, build: BUILD, data_dir: dataDir() })],
  ['GET', /^\/api\/chat\/settings$/, getChatSettings],
  ['PUT', /^\/api\/chat\/settings$/, async (_, __, body) => putChatSettings(await body())],
  ['POST', new RegExp(`^/api/chat/attachments/${id}$`), async (_, [conversation], body) => saveAttachments(conversation, await body())],
  ['DELETE', new RegExp(`^/api/chat/attachments/${id}$`), (_, [conversation]) => clearAttachments(conversation)],
  ['GET', new RegExp(`^/api/chat/attachments/${id}/${id}$`), (_, [conversation, attachmentId]) => {
    const record = getAttachment(conversation, attachmentId)
    if (!record) throw notFound('This attachment is no longer available.')
    const name = encodeURIComponent(record.name).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16)}`)
    return new Raw(readAttachment(conversation, attachmentId), 'application/octet-stream', {
      'Content-Disposition': `attachment; filename*=UTF-8''${name}`,
      'X-Content-Type-Options': 'nosniff',
    })
  }],
  ['POST', /^\/api\/chat$/, async (_, __, body, response) => {
    const disconnected = new AbortController()
    response.once('close', () => disconnected.abort())
    return chat(await body(), disconnected.signal)
  }],
  ['GET', /^\/api\/projects$/, () => projects.listProjects()],
  ['POST', new RegExp(`^/api/projects/${id}/chat/undo/${id}$`), (_, [pid, undoId]) => undoChatChanges(pid, undoId)],
  ['POST', /^\/api\/projects$/, async (_, __, body) => projects.createProject(await body() ?? {})],
  ['PUT', new RegExp(`^/api/projects/${id}$`), async (_, [pid], body) => projects.renameProject(pid, (await body())?.name)],
  ['DELETE', new RegExp(`^/api/projects/${id}$`), (_, [pid]) => projects.deleteProject(pid)],
  ['GET', /^\/api\/folder-picker$/, folderPicker],
  ['POST', /^\/api\/folder-picker$/, async (_, __, body) => createFolder(await body())],
  ['GET', new RegExp(`^/api/projects/${id}/workflow$`), (_, [pid]) => projects.getWorkflow(pid)],
  ['PUT', new RegExp(`^/api/projects/${id}/workflow$`), async (_, [pid], body) => projects.putWorkflow(pid, (await body())?.source ?? '')],
  ['GET', new RegExp(`^/api/projects/${id}/validate$`), (_, [pid]) => projects.validateProject(pid)],
  ['GET', new RegExp(`^/api/projects/${id}/scenarios$`), (_, [pid]) => getScenarios(pid)],
  ['POST', new RegExp(`^/api/projects/${id}/test$`), async (_, [pid], body) => testWorkflow(pid, (await body())?.source)],
  ['POST', new RegExp(`^/api/projects/${id}/export$`), async (_, [pid], body) => exportPlugin(pid, (await body())?.output_dir)],
  ['GET', new RegExp(`^/api/projects/${id}/export\\.zip$`), (_, [pid]) => {
    const result = exportPlugin(pid)
    return new Raw(readFileSync(result.zip!), 'application/zip', { 'Content-Disposition': `attachment; filename="${basename(result.zip!)}"` })
  }],
  ['GET', new RegExp(`^/api/projects/${id}/diagram\\.mmd$`), (_, [pid]) =>
    new Raw(workflowToMermaid(projects.getWorkflow(pid).workflow), 'text/vnd.mermaid; charset=utf-8', { 'Content-Disposition': `attachment; filename="${pid}.mmd"` })],
  ['GET', new RegExp(`^/api/projects/${id}/files$`), (_, [pid]) => projects.listFiles(pid)],
  ['GET', new RegExp(`^/api/projects/${id}/files/(.+)$`), (_, [pid, path]) => new Raw(projects.readFile(pid, path), 'text/plain; charset=utf-8')],
  ['DELETE', new RegExp(`^/api/projects/${id}/files/(.+)$`), (_, [pid, path]) => projects.deleteFile(pid, path)],
  ['PUT', new RegExp(`^/api/projects/${id}/files/(.+)$`), async (_, [pid, path], body) => {
    const { content, encoding } = await body() ?? {}
    if (typeof content !== 'string') throw badRequest('content must be a string')
    return projects.writeFile(pid, path, content, encoding === 'base64' ? 'base64' : 'utf-8')
  }],
]

async function handleMcp(request: IncomingMessage, response: ServerResponse, editorUrl: () => Promise<string | null>): Promise<void> {
  // Stateless Streamable HTTP: one server and transport per request.
  const server = createMcpServer({ editorUrl })
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
  response.on('close', () => { void transport.close(); void server.close() })
  await server.connect(transport)
  await transport.handleRequest(request, response, request.method === 'POST' ? await readBody(request) : undefined)
}

function serveUi(uiDir: string | null, pathname: string, response: ServerResponse): void {
  if (!uiDir) return send(response, 404, 'Visual editor not built. Run `npm run build` in server/.', 'text/plain; charset=utf-8')
  let file = join(uiDir, 'index.html')
  try {
    const candidate = inside(uiDir, decodeURIComponent(pathname.slice(1)))
    if (pathname !== '/' && existsSync(candidate) && statSync(candidate).isFile()) file = candidate
  } catch { /* fall back to index.html */ }
  const cache = file.includes(`${sep}assets${sep}`) ? 'public, max-age=31536000, immutable' : 'no-store'
  response.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Cache-Control': cache })
  response.end(readFileSync(file))
}

export function createHttpServer(options: { uiDir: string | null; editorUrl: () => Promise<string | null> }): Server {
  return createServer(async (request, response) => {
    try {
      if (!isLocalRequest(request)) return send(response, 403, { detail: 'Visage only accepts local requests' })
      if (!isJsonWrite(request)) return send(response, 415, { detail: 'Send JSON with Content-Type: application/json' })
      const url = new URL(request.url ?? '/', 'http://localhost')
      if (url.pathname === '/mcp') return await handleMcp(request, response, options.editorUrl)
      if (!url.pathname.startsWith('/api/')) {
        if (request.method !== 'GET' && request.method !== 'HEAD') return send(response, 405, { detail: 'Method not allowed' })
        return serveUi(options.uiDir, url.pathname, response)
      }
      for (const [method, pattern, handler] of routes) {
        const match = pattern.exec(url.pathname)
        if (!match) continue
        if (method !== request.method) continue
        const params = match.slice(1).map(part => {
          try { return decodeURIComponent(part) } catch { throw badRequest('Invalid URL encoding') }
        })
        const result = await handler(request, params, () => readBody(request), response)
        if (result instanceof Raw) return send(response, 200, result.body, result.type, result.headers)
        return send(response, 200, result)
      }
      throw notFound('Not Found')
    } catch (error) {
      if (response.headersSent) return void response.end()
      const status = error instanceof HttpError ? error.status : (error as NodeJS.ErrnoException).code === 'ENOENT' ? 404 : 500
      if (status === 500) console.error(error)
      send(response, status, { detail: (error as Error).message })
    }
  })
}
