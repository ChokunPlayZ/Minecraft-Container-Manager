import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, Copy, RefreshCw } from 'lucide-react';
import { api, ApiError } from '../api/client';
import type { BackupDestination, Drive } from '../api/types';
import { DriveUsageList } from './drive-usage';
import { Button } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Skeleton } from './ui/skeleton';

function suggestedFolder(drive: Drive) {
  return `${drive.path.replace(/\/$/, '')}/mcm-backups`;
}

function FixCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  const code = useRef<HTMLElement>(null);

  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
    } catch {
      // Browsers block the clipboard on plain HTTP; select the text instead.
      if (code.current) window.getSelection()?.selectAllChildren(code.current);
    }
  }

  return <div className="space-y-1.5">
    <p className="text-sm">Run this command on the server, then save again:</p>
    <div className="flex items-start gap-2 rounded-md border border-border bg-muted p-2">
      <code ref={code} className="min-w-0 flex-1 select-all whitespace-pre-wrap break-all py-1.5 pl-1 text-xs">{command}</code>
      <Button type="button" variant="outline" size="sm" onClick={() => void copy()}>{copied ? <Check /> : <Copy />}{copied ? 'Copied' : 'Copy'}</Button>
    </div>
  </div>;
}

export function BackupDestinationSettings() {
  const [destination, setDestination] = useState<BackupDestination | null>(null);
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [command, setCommand] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    setBusy(true); setError(null); setCommand(null);
    try {
      const result = await api.getBackupDestination();
      // Refreshing drive usage must not discard a folder being entered.
      setPath((current) => current || result.path);
      setDestination(result);
    } catch (err) { setError(err instanceof ApiError ? err.detail : 'Could not load storage settings. Try again.'); }
    finally { setBusy(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function save(next: string) {
    setBusy(true); setError(null); setCommand(null); setMessage(null);
    try {
      const result = await api.saveBackupDestination(next);
      setDestination(result); setPath(result.path);
      setMessage(`New local backups will be saved to ${result.path}.`);
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : 'Could not save the backup destination. Try again.');
      setCommand(err instanceof ApiError ? err.command ?? null : null);
    }
    finally { setBusy(false); }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!busy && path.trim()) void save(path.trim());
  }

  const sameDrive = destination?.drives.some((drive) => drive.holds_data && drive.holds_backups);
  // Saving again is how a replaced or re-created drive is accepted.
  const canSave = path.trim() !== '' && (path.trim() !== destination?.path || Boolean(destination?.error));

  return <div className="space-y-6">
    <Card>
      <CardHeader><CardTitle>Backup destination</CardTitle><CardDescription>Choose where local backups for all servers are saved. Use a different drive from your server data so a failed drive does not take both.</CardDescription></CardHeader>
      <CardContent className="space-y-5">
        {destination?.error && <p role="alert" className="text-sm text-destructive">Local backups are failing: {destination.error}</p>}
        {destination && <form className="space-y-4" onSubmit={submit}>
          <div className="space-y-1.5">
            <Label htmlFor="backup-destination">Backup folder</Label>
            <Input ref={input} id="backup-destination" className="font-mono text-sm" spellCheck={false} autoComplete="off" aria-describedby="backup-destination-help" value={path} disabled={busy} onChange={(event) => { setPath(event.target.value); setMessage(null); setError(null); setCommand(null); }} />
            <p id="backup-destination-help" className="text-xs leading-5 text-muted-foreground">Enter an absolute path on a mounted drive that the panel can write to. The last folder is created if needed. Existing backups stay where they are and can still be restored.</p>
          </div>
          <div className="flex flex-wrap gap-3">
            <Button type="submit" disabled={busy || !canSave}>Save destination</Button>
            {destination.custom && <Button type="button" variant="outline" disabled={busy} onClick={() => void save('')}>Use default folder</Button>}
          </div>
        </form>}
        {error && <div role="alert" className="flex flex-wrap items-center justify-between gap-3 text-sm text-destructive"><p>{error}</p>{!destination && <Button variant="outline" size="sm" disabled={busy} onClick={() => void load()}>Try again</Button>}</div>}
        {command && <FixCommand key={command} command={command} />}
        {message && <p role="status" className="text-sm text-primary">{message}</p>}
        {sameDrive && <p className="text-sm text-amber-800 dark:text-amber-300">Local backups and server data are on the same drive.</p>}
        {!destination && busy && <Skeleton className="h-24 w-full" aria-label="Loading storage settings" />}
      </CardContent>
    </Card>
    {destination && <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-3">
        <div className="space-y-1.5"><CardTitle>Drives</CardTitle><CardDescription>Space on every drive the panel can see. If the panel runs in a container, mount a drive into it for it to appear here.</CardDescription></div>
        <Button variant="ghost" size="icon" aria-label="Refresh drives" disabled={busy} onClick={() => void load()}><RefreshCw className={busy ? 'animate-spin' : ''} /></Button>
      </CardHeader>
      <CardContent>
        {destination.drives_error ? <p role="alert" className="text-sm text-destructive">{destination.drives_error}</p>
          : destination.drives.length === 0 ? <p className="text-sm text-muted-foreground">No drives were found.</p>
          : <DriveUsageList drives={destination.drives} action={(drive) => !drive.boot && <Button variant="outline" size="sm" aria-label={`Use ${drive.path} for backups`} disabled={busy || drive.read_only || Boolean(drive.error) || drive.holds_backups}
              onClick={() => { setPath(suggestedFolder(drive)); setMessage(null); setError(null); setCommand(null); input.current?.focus(); }}>{drive.holds_backups ? 'In use' : 'Use for backups'}</Button>} />}
      </CardContent>
    </Card>}
  </div>;
}
