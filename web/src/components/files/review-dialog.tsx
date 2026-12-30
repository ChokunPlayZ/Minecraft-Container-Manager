import { Loader2, Save } from 'lucide-react';
import { Button } from '../ui/button';
import { FileChanges } from './file-changes';
import { FileDialog } from './file-dialog';

export function ReviewDialog({ path, before, after, isNew, busy, error, onCancel, onSave }: {
  path: string;
  before: string;
  after: string;
  isNew: boolean;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onSave: () => void;
}) {
  return (
    <FileDialog
      wide
      title={isNew ? 'Create file' : 'Review changes'}
      description={<><span className="break-all font-mono">{path}</span>{!isNew && <p className="mt-1">The current version stays in this file’s history.</p>}</>}
      busy={busy}
      onClose={onCancel}
      footer={<>
        <Button variant="outline" disabled={busy} onClick={onCancel}>Keep editing</Button>
        <Button disabled={busy} onClick={onSave}>{busy ? <Loader2 className="animate-spin" /> : <Save />}{busy ? 'Saving…' : 'Save file'}</Button>
      </>}
    >
      {error && <p role="alert" className="border-b px-4 py-3 text-sm text-destructive">{error}</p>}
      {isNew && after === '' ? <p className="p-4 text-sm text-muted-foreground">An empty file will be created.</p> : <FileChanges before={before} after={after} />}
    </FileDialog>
  );
}
