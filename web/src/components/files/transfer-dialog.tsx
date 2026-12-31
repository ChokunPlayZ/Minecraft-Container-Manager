import { useEffect, useState } from 'react';
import { ArrowUp, Folder, Loader2 } from 'lucide-react';
import { api, ApiError } from '../../api/client';
import type { FileConflictPolicy, FileEntry, FileOutcome } from '../../api/types';
import { baseName, isWithin, joinPath, parentPath } from '../../lib/files';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { FileDialog } from './file-dialog';

/** Picks a folder to copy or move items into, and settles name collisions. */
export function TransferDialog({ serverId, operation, paths, initialFolder, replacementError, onResults, onClose }: {
  serverId: string;
  operation: 'copy' | 'move';
  paths: string[];
  initialFolder: string;
  replacementError: (targets: string[]) => string | null;
  /** Called after every attempt, because items can succeed one by one. */
  onResults: (results: FileOutcome[]) => void;
  onClose: () => void;
}) {
  const [folder, setFolder] = useState(initialFolder);
  const [listing, setListing] = useState<{ path: string; folders: FileEntry[] } | null>(null);
  const [remaining, setRemaining] = useState(paths);
  const [name, setName] = useState(paths.length === 1 ? baseName(paths[0]) : '');
  const [conflicts, setConflicts] = useState<FileOutcome[]>([]);
  const [failures, setFailures] = useState<FileOutcome[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const verb = operation === 'copy' ? 'Copy' : 'Move';
  const single = paths.length === 1;
  const loading = listing?.path !== folder;

  useEffect(() => {
    let current = true;
    api.listFiles(serverId, folder).then(
      (result) => { if (current) setListing({ path: folder, folders: (result.entries ?? []).filter((entry) => entry.is_directory) }); },
      (err) => {
        if (!current) return;
        setListing({ path: folder, folders: [] });
        setError(err instanceof ApiError ? err.detail : 'Could not load this folder');
      },
    );
    return () => { current = false; };
  }, [serverId, folder]);

  function openFolder(path: string) {
    setError(null);
    setFailures([]);
    setFolder(path);
  }

  async function submit(items: string[], policy: FileConflictPolicy) {
    const blocked = policy === 'replace'
      ? replacementError(conflicts.flatMap((result) => result.target ? [result.target] : []))
      : null;
    if (blocked) {
      setError(blocked);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { results } = await api.transferFiles(serverId, operation, {
        paths: items,
        dest: folder,
        ...(single && name.trim() !== baseName(paths[0]) && { name: name.trim() }),
        on_conflict: policy,
      });
      const unsettled = results.filter((result) => result.status === 'conflict');
      const failed = results.filter((result) => result.status === 'failed');
      const nextFailures = [...failures.filter((result) => !items.includes(result.path)), ...failed];
      const completed = new Set(results.filter((result) => result.status === 'done').map((result) => result.path));
      const nextRemaining = remaining.filter((path) => !completed.has(path));
      setConflicts(unsettled);
      setFailures(nextFailures);
      setRemaining(nextRemaining);
      onResults(results);
      if (nextRemaining.length === 0) onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : `${verb} failed`);
    } finally {
      setBusy(false);
    }
  }

  const conflictPaths = conflicts.map((result) => result.path);
  function skipConflicts() {
    const nextRemaining = remaining.filter((path) => !conflictPaths.includes(path));
    setRemaining(nextRemaining);
    setConflicts([]);
    setError(null);
    if (nextRemaining.length === 0) onClose();
  }
  // A folder cannot be moved or copied into itself.
  const inside = remaining.some((path) => isWithin(folder, path));
  return (
    <FileDialog
      title={`${verb} ${single ? `"${baseName(paths[0])}"` : `${paths.length} items`}`}
      description={conflicts.length ? undefined : `Choose a folder to ${operation} to.`}
      busy={busy}
      onClose={onClose}
      footer={conflicts.length ? <>
        <Button variant="ghost" disabled={busy} onClick={skipConflicts}>Skip</Button>
        <Button variant="outline" disabled={busy} onClick={() => void submit(conflictPaths, 'replace')}>Replace</Button>
        <Button disabled={busy} onClick={() => void submit(conflictPaths, 'keep_both')}>{busy && <Loader2 className="animate-spin" />}Keep both</Button>
      </> : <>
        <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
        <Button disabled={busy || loading || inside || (single && !name.trim())} onClick={() => void submit(remaining, 'fail')}>
          {busy && <Loader2 className="animate-spin" />}{verb} here
        </Button>
      </>}
    >
      {error && <p role="alert" className="border-b px-4 py-3 text-sm text-destructive sm:px-6">{error}</p>}
      {failures.length > 0 && (
        <div role="alert" className="border-b px-4 py-3 text-sm text-destructive sm:px-6">
          {failures.map((result) => <p key={result.path} className="break-words">{result.path}: {result.message}</p>)}
        </div>
      )}
      {conflicts.length > 0 ? (
        <div role="alert" className="space-y-2 p-4 text-sm sm:px-6">
          <p className="font-medium">{conflicts.length === 1 ? 'This name is' : 'These names are'} already in use:</p>
          <ul className="max-h-60 list-disc space-y-1 overflow-y-auto pl-5">{conflicts.map((result) => <li key={result.path} className="break-all">{result.target}</li>)}</ul>
          <p className="text-muted-foreground">Replacing moves the existing item to the trash.</p>
        </div>
      ) : (
        <div className="space-y-4 p-4 sm:px-6">
          <div className="flex items-center gap-2">
            <Button variant="outline" size="icon" aria-label="Go to parent folder" disabled={busy || folder === ''} onClick={() => openFolder(parentPath(folder))}><ArrowUp /></Button>
            <p aria-live="polite" className="min-w-0 break-all font-mono text-sm">/{folder}</p>
          </div>
          <div className="h-56 overflow-y-auto rounded-md border">
            {loading ? <p className="flex items-center gap-2 p-4 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />Loading folders…</p>
              : listing.folders.length === 0 ? <p className="p-4 text-sm text-muted-foreground">No folders inside this one.</p>
                : listing.folders.map((entry) => (
                  <button key={entry.name} type="button" disabled={busy} onClick={() => openFolder(joinPath(folder, entry.name))} className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                    <Folder className="h-4 w-4 shrink-0 text-amber-600" /><span className="truncate">{entry.name}</span>
                  </button>
                ))}
          </div>
          {inside && <p className="text-sm text-muted-foreground">A folder can’t go inside itself. Choose another folder.</p>}
          {single && <div className="space-y-2"><Label htmlFor="transfer-name">Name</Label><Input id="transfer-name" value={name} disabled={busy} onChange={(event) => setName(event.target.value)} /></div>}
        </div>
      )}
    </FileDialog>
  );
}
