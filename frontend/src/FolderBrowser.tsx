import { useEffect, useState } from 'react'
import { Folder, FolderPlus } from 'lucide-react'
import { api, post } from './api'

type FolderListing = {
  path: string | null
  parent: string | null
  windows: boolean
  folders: { name: string; path: string }[]
}

export function FolderBrowser({ initialPath, onChoose }: { initialPath: string; onChoose: (path: string) => void }) {
  const [request, setRequest] = useState<{ path: string | null }>({ path: initialPath || null })
  const [listing, setListing] = useState<FolderListing>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [folderName, setFolderName] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    let active = true
    const timer = window.setTimeout(() => controller.abort(), 8000)
    const query = request.path === null ? '' : `?${new URLSearchParams({ path: request.path })}`
    api<FolderListing>(`/folder-picker${query}`, { signal: controller.signal }).then(result => {
      if (active) setListing(result)
    }).catch((reason: Error) => {
      if (active) setError(controller.signal.aborted ? 'This folder took too long to open. Try another folder.' : reason.message)
    }).finally(() => {
      window.clearTimeout(timer)
      if (active) setLoading(false)
    })
    return () => { active = false; controller.abort(); window.clearTimeout(timer) }
  }, [request])

  const browse = (path: string | null) => {
    setFolderName(null)
    setError('')
    setLoading(true)
    setRequest({ path })
  }
  const currentPath = listing?.path
  const createFolder = async () => {
    if (!currentPath || !folderName?.trim() || loading || creating) return
    setCreating(true)
    setError('')
    try {
      const result = await post<{ path: string }>('/folder-picker', { parent: currentPath, name: folderName })
      browse(result.path)
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setCreating(false)
    }
  }

  return <section className="folder-browser" aria-label="Browse folders">
    <div className="folder-browser-actions">
      <button type="button" className="button" disabled={creating} onClick={() => browse(null)}>Home</button>
      {listing?.windows && <button type="button" className="button" disabled={creating} onClick={() => browse('')}>Drives</button>}
      <button type="button" className="button" disabled={!listing?.parent || loading || creating} onClick={() => browse(listing?.parent ?? null)}>Up</button>
      <button type="button" className="button" disabled={!currentPath || loading || folderName !== null} onClick={() => { setError(''); setFolderName('') }}><FolderPlus size={15} aria-hidden="true" />Create folder</button>
      <button type="button" className="button" disabled={!currentPath || loading || folderName !== null} onClick={() => { if (currentPath) onChoose(currentPath) }}>Use this folder</button>
    </div>
    {listing && <p className="folder-browser-path">{currentPath ?? 'Drives'}</p>}
    {folderName !== null && <div className="project-folder-row folder-browser-create">
      <input autoFocus aria-label="New folder name" placeholder="New folder name" value={folderName} disabled={creating} onChange={event => setFolderName(event.target.value)} onKeyDown={event => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
          event.preventDefault()
          void createFolder()
        }
      }} />
      <button type="button" className="button" disabled={!folderName.trim() || creating} onClick={createFolder}>{creating ? 'Creating…' : 'Create'}</button>
      <button type="button" className="button" disabled={creating} onClick={() => { setError(''); setFolderName(null) }}>Cancel</button>
    </div>}
    {error && <p role="alert">{error}</p>}
    {loading ? <p role="status">Loading folders…</p> : listing && <ul className="folder-browser-list">
      {listing.folders.map(folder => <li key={folder.path}>
        <button type="button" disabled={creating} onClick={() => browse(folder.path)}><Folder size={15} aria-hidden="true" />{folder.name}</button>
      </li>)}
      {listing.folders.length === 0 && <li>No folders here.</li>}
    </ul>}
  </section>
}
