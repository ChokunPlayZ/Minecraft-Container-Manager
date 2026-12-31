import { useCallback, useEffect, useState } from 'react';
import { File, Folder, Loader2, RotateCcw, Trash2 } from 'lucide-react';
import { api, ApiError } from '../../api/client';
import type { FileConflictPolicy, TrashEntry } from '../../api/types';
import { formatBytes } from '../../lib/formatters';
import { Button } from '../ui/button';
import { useModal } from '../ui/modal';
import { FileDialog } from './file-dialog';

const WORLD_FOLDERS = [
  { path: '.mcm-world-trash', label: 'Deleted worlds' },
  { path: '.mcm-world-backups', label: 'Chunk backups' },
];

export function RecoveryDialog({ serverId, canWrite, canDelete, rootFolders, onOpenFolder, replacementError, onRestored, onClose }: {
  serverId: string;
  canWrite: boolean;
  canDelete: boolean;
  rootFolders: string[];
  onOpenFolder: (path: string) => void;
  replacementError: (paths: string[]) => string | null;
  onRestored: (path: string) => void;
  onClose: () => void;
}) {
  const { confirm, dialog } = useModal();
  const [entries, setEntries] = useState<TrashEntry[] | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const worldFolders = WORLD_FOLDERS.filter(({ path }) => rootFolders.includes(path));

  const load = useCallback(async () => {
    try {
      setEntries((await api.listTrash(serverId)).entries);
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : 'Could not load deleted items');
    }
  }, [serverId]);
  useEffect(() => { void load(); }, [load]);

  async function act(action: () => Promise<void>, fallback: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : fallback);
    } finally {
      setBusy(false);
    }
  }

  const restore = (entry: TrashEntry, policy?: FileConflictPolicy) => act(async () => {
    const blocked = policy === 'replace' ? replacementError([entry.path]) : null;
    if (blocked) {
      setError(blocked);
      return;
    }
    const [result] = (await api.restoreTrash(serverId, [entry.id], policy)).results;
    setConflict(result.status === 'conflict' ? entry.id : null);
    if (result.status === 'failed') setError(`${entry.path}: ${result.message}`);
    if (result.status !== 'done') return;
    setNotice(`Restored ${result.target}.`);
    onRestored(result.target ?? entry.path);
  }, 'Could not restore this item');

  async function purge(entry: TrashEntry) {
    if (!(await confirm(`Permanently delete "${entry.path}"? This cannot be undone.`, { title: 'Delete permanently', confirmLabel: 'Delete permanently', destructive: true }))) return;
    await act(async () => { await api.purgeTrash(serverId, entry.id); }, 'Could not delete this item');
  }

  return <>
    <FileDialog
      title="Recovery"
      description="Deleted files and folders stay here until you remove them. They take up disk space and are not part of backups."
      busy={busy}
      onClose={onClose}
      footer={<Button variant="outline" disabled={busy} onClick={onClose}>Close</Button>}
    >
      {error && <p role="alert" className="border-b px-4 py-3 text-sm text-destructive sm:px-6">{error}</p>}
      <p role="status" className={notice ? 'border-b px-4 py-3 text-sm sm:px-6' : 'sr-only'}>{notice}</p>
      {!entries && !error && <p className="flex items-center gap-2 p-6 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />Loading deleted items…</p>}
      {entries?.length === 0 && <p className="p-6 text-sm text-muted-foreground">Nothing has been deleted.</p>}
      <ul className="divide-y">
        {entries?.map((entry) => (
          <li key={entry.id} className="px-4 py-3 text-sm sm:px-6">
            <div className="flex items-center gap-3">
              {entry.is_directory ? <Folder className="h-4 w-4 shrink-0 text-amber-600" /> : <File className="h-4 w-4 shrink-0 text-muted-foreground" />}
              <div className="min-w-0 flex-1">
                <p className="break-all font-medium">{entry.path}</p>
                <p className="text-xs text-muted-foreground">Deleted {new Date(entry.deleted_at).toLocaleString()} · {formatBytes(entry.size_bytes)}</p>
              </div>
              <Button variant="outline" size="sm" disabled={!canWrite || busy} aria-label={`Restore ${entry.path}`} onClick={() => void restore(entry)}><RotateCcw />Restore</Button>
              <Button variant="ghost" size="icon" disabled={!canDelete || busy} aria-label={`Permanently delete ${entry.path}`} title="Delete permanently" onClick={() => void purge(entry)}><Trash2 /></Button>
            </div>
            {conflict === entry.id && (
              <div role="alert" className="mt-3 rounded-md border border-amber-500/40 bg-amber-500/10 p-3">
                <p>Something else is at this location now.</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void restore(entry, 'keep_both')}>Keep both</Button>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void restore(entry, 'replace')}>Replace and move the other to trash</Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConflict(null)}>Cancel</Button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
      {worldFolders.length > 0 && (
        <div className="border-t px-4 py-4 text-sm sm:px-6">
          <h3 className="font-medium">World recovery folders</h3>
          <p className="mt-1 text-xs text-muted-foreground">The Worlds tab keeps its own copies on the server. Stop the server, open a folder, then use Copy to or Move to.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {worldFolders.map(({ path, label }) => <Button key={path} variant="outline" size="sm" disabled={busy} onClick={() => onOpenFolder(path)}><Folder />{label}</Button>)}
          </div>
        </div>
      )}
    </FileDialog>
    {dialog}
  </>;
}
