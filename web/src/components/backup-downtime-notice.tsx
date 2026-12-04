import { TriangleAlert } from 'lucide-react';
import { cn } from '../lib/utils';

export function BackupDowntimeNotice({ className }: { className?: string }) {
  return (
    <p role="status" className={cn('flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-900 dark:text-amber-200', className)}>
      <TriangleAlert aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
      <span>If this server is running, the backup will stop it and disconnect players. The server will start again after the archive is created.</span>
    </p>
  );
}
