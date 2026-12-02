import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { badRequest, dataDir, defaultProjectsDir, findProject, HttpError, inside, notFound, readJson, updateProjects, withLock, workflowPath, writeJson, writeText, type Project } from './store.ts'

type FileVersion = { content: string; hash: string; mode: number } | null
type Change = { path: string; before: FileVersion; after: string | null }
type Backup = { project: Project; changes: Change[]; createdProject: boolean }
const journal = new AsyncLocalStorage<ChatChangeJournal>()
const maxBackupBytes = 50_000_000
const backupPath = (id: string) => join(dataDir(), 'chat-undo', `${id}.json`)
const pathKey = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path

function fileVersion(path: string, limit = maxBackupBytes): FileVersion {
  try {
    const info = lstatSync(path)
    if (!info.isFile()) throw badRequest('Only regular project files can be backed up or restored.')
    if (info.size > limit) throw badRequest('This file exceeds the chat undo size limit.')
    const bytes = readFileSync(path)
    return { content: bytes.toString('base64'), hash: createHash('sha256').update(bytes).digest('hex'), mode: info.mode & 0o777 }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function applyVersion(path: string, version: FileVersion) {
  if (version) writeText(path, Buffer.from(version.content, 'base64'), version.mode)
  else {
    try { unlinkSync(path) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
}

export class ChatChangeJournal {
  private project?: Project
  private changes = new Map<string, Change>()
  private bytes = 0
  createdProject = false

  run<T>(action: () => T): T { return journal.run(this, action) }

  recordProjectCreation(id: string) {
    const project = findProject(id)
    if (!project) throw notFound('The new project could not be found.')
    this.project = project
    this.createdProject = true
    for (const name of ['project.json', 'workflow.yaml']) {
      this.changes.set(name, { path: name, before: null, after: fileVersion(join(project.root_path, name))?.hash ?? null })
    }
  }

  record<T>(id: string, path: string, action: () => T): T {
    const project = this.project ?? findProject(id)
    if (!project || project.id !== id) throw notFound('The chat project is no longer open.')
    this.project = project
    const name = relative(project.root_path, path)
    inside(project.root_path, name)
    const key = pathKey(name)
    const previous = this.changes.get(key)
    const current = fileVersion(path, previous ? maxBackupBytes : maxBackupBytes - this.bytes)
    if (previous && (current?.hash ?? null) !== previous.after) throw new HttpError(409, `The file changed during this chat: ${name}.`)
    if (!previous && this.changes.size >= 100) throw badRequest('This request reached the limit of 100 files with undo. Split the change into smaller requests.')
    try {
      return action()
    } finally {
      const after = fileVersion(path)?.hash ?? null
      const before = previous ? previous.before : current
      if ((before?.hash ?? null) !== after) {
        if (!previous && before) this.bytes += Buffer.byteLength(before.content, 'base64')
        this.changes.set(key, { path: name, before, after })
      } else if (previous) {
        if (before) this.bytes -= Buffer.byteLength(before.content, 'base64')
        this.changes.delete(key)
      }
    }
  }

  get changed() { return this.changes.size > 0 }

  save(): string | undefined {
    if (!this.changed || !this.project) return undefined
    const id = randomUUID()
    const backup: Backup = { project: this.project, changes: [...this.changes.values()], createdProject: this.createdProject }
    writeJson(backupPath(id), backup, 0o600)
    return id
  }
}

export function recordChatFile<T>(projectId: string, path: string, action: () => T): T {
  const active = journal.getStore()
  return active ? active.record(projectId, path, action) : action()
}

function archiveCreatedProject(project: Project, backup: Backup, id: string) {
  const root = inside(defaultProjectsDir(), project.id)
  if (pathKey(root) !== pathKey(project.root_path)) throw new HttpError(409, 'The project location changed after this chat response.')
  const allowedFiles = new Set(backup.changes.filter(change => change.after !== null).map(change => pathKey(inside(root, change.path))))
  const lock = pathKey(join(root, 'workflow.yaml.lock'))
  const check = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name)
      const key = pathKey(path)
      if (key === lock) continue
      if (entry.isDirectory() && [...allowedFiles].some(file => file.startsWith(key + sep))) check(path)
      else if (!entry.isFile() || !allowedFiles.has(key)) {
        throw new HttpError(409, `Cannot undo project creation because ${relative(root, path)} was added or changed.`)
      }
    }
  }
  check(root)
  const archived = inside(dataDir(), join('chat-undo', `${id}-project`))
  let moved = false
  try {
    updateProjects(projects => {
      renameSync(root, archived)
      moved = true
      return { projects: projects.filter(item => item.id !== project.id), result: undefined }
    })
  } catch (error) {
    if (moved) renameSync(archived, root)
    throw error
  }
  // The lock moved along with the project directory.
  try { unlinkSync(join(archived, 'workflow.yaml.lock')) } catch { /* archive remains available */ }
}

export function undoChatChanges(projectId: string, id: string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw badRequest('Invalid undo ID.')
  const project = findProject(projectId)
  if (!project) throw notFound('The project no longer exists.')
  const file = backupPath(id)
  return withLock(workflowPath(projectId), () => {
    const backup = readJson<Backup | null>(file, null)
    if (!backup || backup.project.id !== projectId || backup.project.root_path !== project.root_path || backup.project.created_at !== project.created_at) {
      throw notFound('These changes were already undone or the backup is no longer available.')
    }
    const entries = backup.changes.map(change => {
      const path = inside(project.root_path, change.path)
      const current = fileVersion(path)
      if ((current?.hash ?? null) !== change.after) throw new HttpError(409, `Cannot undo because ${change.path} was edited after this chat response.`)
      return { path, before: change.before, current }
    })
    if (backup.createdProject) {
      archiveCreatedProject(project, backup, id)
      try { unlinkSync(file) } catch { /* archive and catalog already reflect the undo */ }
      return { projectId, restoredFiles: entries.length, projectRemoved: true }
    }
    const applied = []
    try {
      for (const entry of entries) {
        applyVersion(entry.path, entry.before)
        applied.push(entry)
      }
      unlinkSync(file)
    } catch (error) {
      for (const entry of applied.reverse()) applyVersion(entry.path, entry.current)
      throw error
    }
    return { projectId, restoredFiles: entries.length, projectRemoved: false }
  })
}
