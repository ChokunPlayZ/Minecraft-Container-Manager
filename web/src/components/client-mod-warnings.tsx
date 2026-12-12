import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Loader2, MonitorX } from 'lucide-react';
import { api, ApiError } from '../api/client';
import { findServerUnsupportedHashes } from '../api/modrinth';
import type { Mod, ModDiagnosis, ModSuspect, Server } from '../api/types';
import { Button } from './ui/button';

const SUSPECT_LABELS: Record<ModSuspect['kind'], string> = {
  client_code: 'Loads client-only code',
  dependency: 'Missing or wrong dependency',
  added_since_last_start: 'Added since the last successful start',
};

interface Props {
  server: Server;
  mods: Mod[];
  canManage: boolean;
  onChanged: () => Promise<void> | void;
}

/**
 * Warns about mods that crashed the last start and about enabled mods that only
 * work on the client, with buttons to disable them.
 */
export function ClientModWarnings({ server, mods, canManage, onChanged }: Props) {
  const [diagnosis, setDiagnosis] = useState<ModDiagnosis | null>(null);
  const [modrinthClientOnly, setModrinthClientOnly] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const enabled = useMemo(() => mods.filter((m) => m.enabled), [mods]);
  const hashKey = enabled.map((m) => m.sha1 ?? '').join(',');

  useEffect(() => {
    api.diagnoseMods(server.id).then(setDiagnosis).catch(() => setDiagnosis(null));
  }, [server.id, mods]);

  useEffect(() => {
    const controller = new AbortController();
    const hashes = hashKey.split(',').filter(Boolean);
    findServerUnsupportedHashes(hashes, controller.signal)
      .then(setModrinthClientOnly)
      .catch(() => setModrinthClientOnly(new Set()));
    return () => controller.abort();
  }, [hashKey]);

  const enabledFiles = new Set(enabled.map((m) => m.file));
  const suspects = (diagnosis?.failed ? diagnosis.suspects : []).filter((s) => enabledFiles.has(s.file));
  const clientOnly = enabled
    .filter((m) => m.is_client_only || (m.sha1 && modrinthClientOnly.has(m.sha1)))
    .filter((m) => !suspects.some((s) => s.file === m.file))
    .map((m) => ({ mod: m, reason: m.client_only_reason || 'Modrinth: not supported on servers' }));

  const failed = !!diagnosis?.failed;
  if (!failed && clientOnly.length === 0) return null;

  // The mod endpoints take the display name, as the toggle in the mods list does.
  const nameByFile = new Map(enabled.map((m) => [m.file, m.name]));

  async function disable(files: string[]) {
    setBusy(true);
    setError(null);
    try {
      for (const file of files) {
        await api.setModEnabled(server.id, nameByFile.get(file) ?? file, false);
      }
      await onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : 'Could not disable mods');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      {failed && (
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
              <div>
                <p className="font-medium text-destructive">The last start failed while loading mods</p>
                <p className="text-muted-foreground">
                  {suspects.length > 0
                    ? 'Disabling these mods is the most likely fix.'
                    : "The cause couldn't be identified. Check crash-reports/ and logs/latest.log in Files."}
                </p>
              </div>
            </div>
            {canManage && suspects.length > 0 && (
              <Button size="sm" variant="destructive" disabled={busy} onClick={() => disable(suspects.map((s) => s.file))}>
                {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Disable {suspects.length === 1 ? 'mod' : `all ${suspects.length}`}
              </Button>
            )}
          </div>
          {suspects.length > 0 && (
            <ul className="mt-3 space-y-1">
              {suspects.map((s) => (
                <li key={s.file} className="flex flex-wrap gap-x-2">
                  <span className="font-mono text-xs">{s.file}</span>
                  <span className="text-xs text-muted-foreground">
                    {SUSPECT_LABELS[s.kind]}: {s.detail}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {!!diagnosis?.failed_mods?.length && (
            <p className="mt-3 text-xs text-muted-foreground">
              {suspects.length > 0
                ? `Also reported as failing, but only as a side effect: ${diagnosis.failed_mods.join(', ')}. Keep these enabled.`
                : `Reported as failing: ${diagnosis.failed_mods.join(', ')}.`}
            </p>
          )}
        </div>
      )}
      {clientOnly.length > 0 && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex gap-2">
              <MonitorX className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <div>
                <p className="font-medium">
                  {clientOnly.length} client-only {clientOnly.length === 1 ? 'mod does' : 'mods do'} nothing on a server
                </p>
                <p className="text-muted-foreground">Players can keep them in their own game. Some can stop the server from starting.</p>
              </div>
            </div>
            {canManage && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => disable(clientOnly.map((c) => c.mod.file))}>
                {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Disable all
              </Button>
            )}
          </div>
          <ul className="mt-3 space-y-1">
            {clientOnly.map(({ mod, reason }) => (
              <li key={mod.file} className="flex flex-wrap gap-x-2">
                <span className="font-mono text-xs">{mod.file}</span>
                <span className="text-xs text-muted-foreground">{reason}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>
  );
}
