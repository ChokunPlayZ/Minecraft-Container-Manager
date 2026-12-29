import type { ReactNode } from 'react';
import type { Drive } from '../api/types';
import { formatBytes } from '../lib/formatters';

export function UsageMeter({ value, label }: { value: number | null; label: string }) {
  if (value === null) return <div className="mt-3 h-1 rounded-full bg-muted" />;
  const percent = Math.min(100, Math.max(0, value));
  return <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
    className="mt-3 h-1 overflow-hidden rounded-full bg-muted">
    <div className={`h-full rounded-full transition-[width] duration-300 ${percent > 90 ? 'bg-destructive' : 'bg-primary'}`} style={{ width: `${percent}%` }} />
  </div>;
}

export function DriveUsageList({ drives, action, compact = false }: { drives: Drive[]; compact?: boolean; action?: (drive: Drive) => ReactNode }) {
  return <ul aria-label="Drives" className="divide-y rounded-lg border bg-card">
    {drives.map((drive) => {
      const uses = [drive.boot && 'Boot', drive.holds_data && 'Server data', drive.holds_backups && 'Local backups', drive.read_only && 'Read-only'].filter(Boolean);
      return <li key={drive.path} className={`flex flex-wrap items-center gap-x-6 gap-y-3 ${compact ? 'px-3 py-2' : 'px-4 py-3.5 sm:px-5'}`}>
        <div className={`min-w-0 flex-1 basis-64 ${compact ? 'grid gap-y-1 [&>div]:mt-0' : ''}`}>
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <p className="min-w-0 text-sm font-medium"><code className="break-all">{drive.path}</code>{uses.length > 0 && <span className="ml-2 text-xs font-medium text-primary">{uses.join(' · ')}</span>}</p>
            {!drive.error && <p className="text-sm tabular-nums"><strong className="font-semibold">{formatBytes(drive.available_bytes)}</strong> <span className="text-xs text-muted-foreground">free</span></p>}
          </div>
          {!drive.error && <UsageMeter value={drive.total_bytes > 0 ? drive.used_bytes / drive.total_bytes * 100 : null} label={`${drive.path} usage`} />}
          <div className="mt-2 flex flex-wrap justify-between gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span className="break-all">{drive.device} · {drive.fs_type}</span>
            {drive.error ? <span className="text-destructive">{drive.error}</span> : <span className="tabular-nums">{formatBytes(drive.used_bytes)} / {formatBytes(drive.total_bytes)} used</span>}
          </div>
        </div>
        {action?.(drive)}
      </li>;
    })}
  </ul>;
}
