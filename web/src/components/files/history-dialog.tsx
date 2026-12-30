import { useEffect, useState } from 'react';
import { Loader2, RotateCcw } from 'lucide-react';
import { api, ApiError } from '../../api/client';
import type { FileContent, FileVersion } from '../../api/types';
import { formatBytes } from '../../lib/formatters';
import { Button } from '../ui/button';
import { FileChanges } from './file-changes';
import { FileDialog } from './file-dialog';

const savedAt = (version: FileVersion) => new Date(version.saved_at).toLocaleString();

/** Lists a file's saved versions and compares one with the text being edited. */
export function HistoryDialog({ serverId, path, draft, unsaved, canRestore, onRestore, onClose }: {
  serverId: string;
  path: string;
  draft: string;
  unsaved: boolean;
  canRestore: boolean;
  onRestore: (content: string) => void;
  onClose: () => void;
}) {
  const [versions, setVersions] = useState<FileVersion[] | null>(null);
  const [compared, setCompared] = useState<{ version: FileVersion; file: FileContent } | null>(null);
  const [loading, setLoading] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    api.listFileVersions(serverId, path).then(
      (result) => { if (current) setVersions(result.versions); },
      (err) => { if (current) setError(err instanceof ApiError ? err.detail : 'Could not load the file history'); },
    );
    return () => { current = false; };
  }, [serverId, path]);

  async function compare(version: FileVersion) {
    setLoading(version.id);
    setError(null);
    try {
      setCompared({ version, file: await api.readFileVersion(serverId, path, version.id) });
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : 'Could not load this version');
    } finally {
      setLoading(null);
    }
  }

  return (
    <FileDialog
      wide={compared !== null}
      title={compared ? 'Compare version' : 'Version history'}
      description={<><span className="break-all font-mono">{path}</span>{compared && <p className="mt-1">
        What restoring the version from {savedAt(compared.version)} would change.{unsaved && ' It replaces your unsaved edits.'}
      </p>}</>}
      onClose={onClose}
      footer={compared ? <>
        <Button variant="outline" onClick={() => setCompared(null)}>Back to history</Button>
        {canRestore && <Button disabled={compared.file.content === draft} onClick={() => onRestore(compared.file.content)}><RotateCcw />Restore version</Button>}
      </> : <Button variant="outline" onClick={onClose}>Close</Button>}
    >
      {error && <p role="alert" className="border-b px-4 py-3 text-sm text-destructive sm:px-6">{error}</p>}
      {compared ? <FileChanges before={draft} after={compared.file.content} /> : <>
        {!versions && !error && <p role="status" className="flex items-center gap-2 p-6 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />Loading history…</p>}
        {versions?.length === 0 && <p className="p-6 text-sm text-muted-foreground">No saved versions yet. Each save made in MCM is kept here, along with the version it replaced.</p>}
        <ul className="divide-y">
          {versions?.map((version) => (
            <li key={version.id} className="flex items-center justify-between gap-3 px-4 py-3 text-sm sm:px-6">
              <div className="min-w-0">
                <p className="font-medium">{savedAt(version)}{version.current && <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-xs font-normal">On the server now</span>}</p>
                <p className="text-xs text-muted-foreground">{formatBytes(version.size_bytes)}</p>
              </div>
              <Button variant="outline" size="sm" disabled={loading !== null} aria-label={`Compare version from ${savedAt(version)}`} onClick={() => void compare(version)}>
                {loading === version.id && <Loader2 className="animate-spin" />}Compare
              </Button>
            </li>
          ))}
        </ul>
      </>}
    </FileDialog>
  );
}
