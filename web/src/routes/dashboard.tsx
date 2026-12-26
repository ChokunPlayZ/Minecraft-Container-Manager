import { usePermissions } from '../lib/auth';
import { createFileRoute, Link } from '@tanstack/react-router';
import { Box, Clock, RefreshCw, Search, Server as ServerIcon, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '../api/client';
import type { Server } from '../api/types';
import { formatUptimeFromStartedAt } from '../lib/uptime';
import { AppShell } from '../components/app-shell';
import { CopyServerDialog } from '../components/copy-server-dialog';
import { CreateServerDialog } from '../components/create-server-dialog';
import { ImportServerDialog } from '../components/import-server-dialog';
import { HostCapacity } from '../components/host-capacity';
import { RequireAuth } from '../components/require-auth';
import { ServerInstallProgress } from '../components/server-install-progress';
import { StatusBadge } from '../components/status-badge';
import { UpdateAvailableBadge } from '../components/update-available-badge';
import { useUpdateChecker } from '../lib/use-update-checker';
import { ServerQuickActions } from '../components/server-quick-actions';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Skeleton } from '../components/ui/skeleton';

export const Route = createFileRoute('/dashboard')({ component: DashboardRoute });
type FleetFilter = 'all' | 'running' | 'stopped' | 'attention';

export function DashboardRoute() {
  const can = usePermissions();
  const { status: updateStatus } = useUpdateChecker();
  const [servers, setServers] = useState<Server[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Kept apart from loadError so that a background refresh cannot wipe it.
  const [actionError, setActionError] = useState<string | null>(null);
  const [imported, setImported] = useState<Server | null>(null);
  const [copyTargetServer, setCopyTargetServer] = useState<Server | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<FleetFilter>('all');
  const [refreshing, setRefreshing] = useState(false);
  const load = useCallback(async () => {
    setRefreshing(true);
    try { setServers(await api.listServers()); setLoadError(null); }
    catch (err) { setLoadError(err instanceof ApiError ? err.detail : 'Could not load servers. Try refreshing.'); }
    finally { setRefreshing(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const hasActiveServers = servers?.some((s) => ['installing', 'building', 'starting', 'stopping'].includes(s.state));
  useEffect(() => {
    if (!hasActiveServers) return;
    const timer = setInterval(() => void load(), 2500);
    return () => clearInterval(timer);
  }, [hasActiveServers, load]);

  const running = servers?.filter((s) => s.state === 'running').length ?? 0;
  const attention = servers?.filter((s) => s.state === 'error' || s.needs_rebuild).length ?? 0;
  const allocatedRam = servers?.reduce((sum, s) => sum + s.ram_mb, 0) ?? 0;
  const visible = useMemo(() => (servers ?? []).filter((s) => {
    const matchesSearch = `${s.name} ${s.server_type} ${s.version} ${s.host_port}`.toLowerCase().includes(query.toLowerCase().trim());
    return matchesSearch && (filter === 'all' || (filter === 'attention' ? s.state === 'error' || s.needs_rebuild : s.state === filter));
  }), [servers, query, filter]);

  return (
    <RequireAuth><AppShell>
      <div className="page-heading">
        <div><h1 className="page-title">Servers</h1><p className="page-description">Manage your Minecraft server instances.</p></div>
        {can('servers.create') && <div className="flex flex-wrap gap-2"><ImportServerDialog onImported={(server) => { setImported(server); void load(); }} /><CreateServerDialog onCreated={() => void load()} onCreateStart={() => setActionError(null)} onError={setActionError} /></div>}
      </div>
      {imported && <p role="status" className="mb-6 rounded-lg border bg-card p-4 text-sm"><Link to="/servers/$id" params={{ id: imported.id }} className="font-medium text-primary underline underline-offset-4">{imported.name}</Link> imported successfully and is stopped. Review its settings before starting.</p>}
      {actionError && <div role="alert" className="mb-6 flex items-start justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive"><p className="min-w-0 break-words">{actionError}</p><Button variant="ghost" size="icon" aria-label="Dismiss error" className="shrink-0" onClick={() => setActionError(null)}><X className="h-4 w-4" /></Button></div>}
      {loadError && <div role="alert" className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive"><p>{loadError}</p><Button variant="outline" size="sm" onClick={() => void load()} disabled={refreshing}>Try again</Button></div>}
      {servers !== null && <dl className="fleet-summary" aria-label="Fleet summary">
        <div className="flex items-center gap-2"><ServerIcon className="h-4 w-4" /><dt className="sr-only">Total servers</dt><dd><strong>{servers.length}</strong> {servers.length === 1 ? 'server' : 'servers'}</dd></div>
        <div className="flex items-center gap-2"><span className="h-1.5 w-1.5 rounded-full bg-primary" /><dt className="sr-only">Running</dt><dd><strong>{running}</strong> running</dd></div>
        <div><dt className="sr-only">Allocated memory</dt><dd><strong>{(allocatedRam / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 })} GB</strong> allocated RAM</dd></div>
        {attention > 0 && <div><dt className="sr-only">Needs attention</dt><dd className="text-amber-800 dark:text-amber-300"><strong>{attention}</strong> need attention</dd></div>}
      </dl>}
      {can('system.read') && <HostCapacity />}
      <div className="overflow-hidden rounded-lg border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b p-4 sm:px-6 sm:py-5">
          <div className="relative w-full sm:max-w-xs"><Search className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-muted-foreground" /><Input aria-label="Search servers" placeholder="Search servers…" value={query} onChange={(e) => setQuery(e.target.value)} className="pl-9 pr-9" />{query && <button type="button" aria-label="Clear server search" className="absolute right-1 top-1 flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted" onClick={() => setQuery('')}><X className="h-4 w-4" /></button>}</div>
          <div className="flex w-full items-center justify-between gap-2 sm:w-auto">
            <div className="flex flex-wrap gap-1" aria-label="Filter servers">{([{ id: 'all', label: 'All' }, { id: 'running', label: 'Running' }, { id: 'stopped', label: 'Stopped' }, { id: 'attention', label: 'Attention' }] as const).map((item) => <button type="button" key={item.id} aria-pressed={filter === item.id} onClick={() => setFilter(item.id)} className={`rounded-md px-3 py-2 text-xs font-medium transition-colors ${filter === item.id ? 'bg-accent text-accent-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground'}`}>{item.label}</button>)}</div>
            <Button variant="ghost" size="icon" aria-label="Refresh servers" onClick={() => void load()} disabled={refreshing}><RefreshCw className={refreshing ? 'animate-spin' : ''} /></Button>
          </div>
        </div>
        {servers === null ? <div className="space-y-4 p-6" aria-label="Loading servers"><Skeleton className="h-16 w-full" /><Skeleton className="h-16 w-full" /><Skeleton className="h-16 w-full" /></div> : servers.length === 0 ?
          <div className="empty-state"><Box /><h2 className="section-heading">No servers yet</h2><p>{can('servers.create') ? 'Create a server or import an exported server to get started.' : 'An administrator can assign servers to your account in Users.'}</p><div className="mt-6">{can('servers.create') && <CreateServerDialog onCreated={() => void load()} onCreateStart={() => setActionError(null)} onError={setActionError} />}</div></div> : visible.length === 0 ?
          <div className="empty-state"><Search /><h2 className="section-heading">No matching servers</h2><p>Try another name, version, or server state.</p><Button variant="outline" className="mt-5" onClick={() => { setQuery(''); setFilter('all'); }}>Reset filters</Button></div> : <>
          <div className="fleet-row fleet-heading" aria-hidden="true"><span>Server</span><span>Status</span><span>Memory</span><span>Host port</span><span className="fleet-actions-heading text-right">Actions</span></div>
          <ul aria-label="Servers">{visible.map((server) => <ServerQuickActions key={server.id} server={server} onCopy={() => setCopyTargetServer(server)} onUpdated={(updated) => setServers((current) => current?.map((item) => item.id === updated.id ? updated : item) ?? null)}>{(actions) => <li className="fleet-row group">
            <div className="flex min-w-0 items-center gap-4"><div className="hidden h-11 w-11 shrink-0 items-center justify-center rounded-lg border bg-secondary/40 sm:flex"><Box className="h-5 w-5 text-primary" strokeWidth={1.6} /></div><div className="min-w-0"><Link to="/servers/$id" params={{ id: server.id }} className="block truncate text-sm font-semibold hover:text-primary hover:underline">{server.name}</Link><p className="mt-1.5 truncate text-xs text-muted-foreground"><span className="capitalize">{server.server_type}</span> <span className="mx-1.5 opacity-50">/</span> {server.version}{server.build ? ` · Build ${server.build}` : ''}</p><div className="mt-2 empty:hidden"><UpdateAvailableBadge result={updateStatus?.servers[server.id]} /></div>{server.state === 'running' && (server.started_at || server.uptime_seconds != null) && <p data-testid="dashboard-server-uptime" className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground"><Clock className="h-3 w-3" />{formatUptimeFromStartedAt(server.started_at, server.uptime_seconds)} uptime</p>}{server.needs_rebuild && <p data-testid="dashboard-rebuild-badge" className="mt-2 text-xs text-amber-800 dark:text-amber-300">Rebuild required</p>}{['installing', 'building'].includes(server.state) && <div className="mt-3"><ServerInstallProgress serverId={server.id} state={server.state} compact /></div>}</div></div>
            <div><StatusBadge state={server.state} /></div>
            <div className="fleet-secondary"><p className="text-sm font-medium tabular-nums">{(server.ram_mb / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 })} GB</p><p className="mt-1 text-xs text-muted-foreground">Allocated</p></div>
            <div className="fleet-secondary text-sm tabular-nums">{server.host_port > 0 ? server.host_port : <span className="text-xs text-muted-foreground">Behind proxy</span>}</div>
            {actions}
          </li>}</ServerQuickActions>)}</ul>
        </>}
        {servers !== null && servers.length > 0 && <div aria-live="polite" className="border-t px-6 py-3.5 text-xs text-muted-foreground">{visible.length} of {servers.length} {servers.length === 1 ? 'server' : 'servers'}</div>}
      </div>
      {copyTargetServer && <CopyServerDialog server={copyTargetServer} open onClose={() => setCopyTargetServer(null)} onCopied={() => void load()} />}
    </AppShell></RequireAuth>
  );
}
