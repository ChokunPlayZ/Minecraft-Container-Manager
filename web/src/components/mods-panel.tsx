import { normalizeModChannel } from '../api/mod-channels';
import { ModChannelBadge, ModChannelFilter } from './mod-channel-filter';
import { usePermissions } from '../lib/auth';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  ArrowUpCircle,
  CheckCircle2,
  Compass,
  Download,
  DownloadCloud,
  FolderOpen,
  Loader2,
  Package,
  Plus,
  Power,
  RefreshCw,
  Search,
  Trash2,
  UploadCloud,
  X,
  Sparkles,
  AlertCircle,
} from 'lucide-react';
import { api, ApiError } from '../api/client';
import type { InstalledModpack, Mod, Server } from '../api/types';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Input } from './ui/input';
import { ProgressBar } from './ui/progress';
import { useModal } from './ui/modal';
import { CatalogBrowser } from './catalog-browser';
import { ModpacksPanel } from './modpacks-panel';
import { VersionUpdateHelper } from './version-update-helper';

import { extractModId } from '../api/modrinth';
import { fetchInstalledModIcons, MOD_PROVIDER_LABELS } from '../api/mod-icons';
import { resolveInstalledModMetadata } from '../api/mod-details';
import type { ModUpdateInfo } from '../api/mod-updates';
import { ModJarPickerDialog } from './mod-jar-picker-dialog';
import { InstalledModDetailsDialog } from './installed-mod-details-dialog';
import { downloadModList } from '../lib/modlist-export';

function InstalledModIcon({ name, src }: { name: string; src?: string }) {
  const [failedSrc, setFailedSrc] = useState<string>();

  return (
    <div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-secondary/40">
      {src && src !== failedSrc ? (
        <img
          src={src}
          alt={`${name} icon`}
          loading="lazy"
          className="h-full w-full object-contain"
          onError={() => setFailedSrc(src)}
        />
      ) : (
        <Package aria-hidden="true" className="h-5 w-5 text-muted-foreground" />
      )}
    </div>
  );
}

export function ModsPanel({ server, onServerChanged }: { server: Server; onServerChanged?: () => void | Promise<void> }) {
  const can = usePermissions();
  const [activeTab, setActiveTab] = useState<'installed' | 'modpacks' | 'updates' | 'version-helper' | 'browse'>('installed');
  const [items, setItems] = useState<Mod[]>([]);
  const [modIcons, setModIcons] = useState<Record<string, string>>({});
  const [type, setType] = useState<'mods' | 'plugins'>('mods');
  const [installedModpack, setInstalledModpack] = useState<InstalledModpack | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [uploadStats, setUploadStats] = useState<{ fileName: string; loaded: number; total: number } | null>(null);
  const [installedSearch, setInstalledSearch] = useState('');
  const [installedChannel, setInstalledChannel] = useState('all');
  const [updates, setUpdates] = useState<Record<string, ModUpdateInfo>>({});
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [lastChecked, setLastChecked] = useState<Date | null>(null);
  const [pickerMod, setPickerMod] = useState<{ mod: Mod; updateInfo?: ModUpdateInfo } | null>(null);
  const [detailsModName, setDetailsModName] = useState<string | null>(null);
  const { confirm, dialog } = useModal();
  const uploadInput = useRef<HTMLInputElement>(null);

  const catalogItems = useMemo(
    () => items.map((mod) => resolveInstalledModMetadata(mod, updates[mod.name])),
    [items, updates],
  );

  const unsupported = server.server_type === 'vanilla';

  const itemsRef = useRef<Mod[]>([]);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);
  const checkingRef = useRef(false);

  const checkForUpdates = useCallback(
    async (installedList?: Mod[], force = false) => {
      const list = installedList ?? itemsRef.current;
      if (unsupported || list.length === 0) {
        setUpdates({});
        return;
      }
      if (checkingRef.current) {
        return;
      }
      checkingRef.current = true;
      setCheckingUpdates(true);
      try {
        // Query server-side updates endpoint (cached, rate-limited, and paced on the server)
        const serverRes = await api.checkModUpdates(server.id, force);
        const mappedUpdates: Record<string, ModUpdateInfo> = {};
        if (
          serverRes?.updates &&
          typeof serverRes.updates === 'object' &&
          !Array.isArray(serverRes.updates)
        ) {
          for (const [key, u] of Object.entries(serverRes.updates)) {
            mappedUpdates[key] = {
              modName: u.mod_name,
              modFile: u.mod_file,
              provider: u.provider,
              projectId: u.project_id,
              projectSlug: u.project_slug,
              title: u.title,
              currentVersion: u.current_version,
              latestVersion: u.latest_version,
              latestJar: u.latest_jar,
              latestDownloadUrl: u.latest_download_url,
              latestReleaseType: u.latest_release_type,
              latestReleaseDate: u.latest_release_date,
              changelog: u.changelog,
            };
          }
        }
        setUpdates(mappedUpdates);
        if (serverRes?.last_checked) {
          setLastChecked(new Date(serverRes.last_checked));
        } else {
          setLastChecked(null);
        }
      } catch {
        // Server-side update check error (handled gracefully without client-side spamming)
      } finally {
        checkingRef.current = false;
        setCheckingUpdates(false);
      }
    },
    [server.id, unsupported],
  );

  const load = useCallback(
    async (andCheckUpdates = false) => {
      // Check installed modpack
      api
        .getInstalledModpack(server.id)
        .then((res) => setInstalledModpack(res.installed ? res.modpack : null))
        .catch(() => setInstalledModpack(null));

      if (unsupported) {
        setItems([]);
        setError(null);
        return [];
      }
      try {
        const res = await api.mods(server.id);
        const loadedItems = res.items ?? [];
        setItems(loadedItems);
        setType(res.type);
        setError(null);
        if (andCheckUpdates) {
          void checkForUpdates(loadedItems);
        }
        return loadedItems;
      } catch (err) {
        setError(err instanceof ApiError ? err.detail : 'Failed to load mods');
      }
    },
    [server.id, unsupported, checkForUpdates],
  );

  useEffect(() => {
    void load(true);
  }, [load]);

  useEffect(() => {
    let cancelled = false;
    void fetchInstalledModIcons(catalogItems).then((icons) => {
      if (!cancelled) setModIcons(icons);
    });

    return () => { cancelled = true; };
  }, [catalogItems]);

  async function upload(file: File) {
    setError(null);

    const baseId = extractModId(file.name).replace(/_/g, '-');
    const existingOld = items.find((m) => {
      if (m.file.toLowerCase() === file.name.toLowerCase()) return false;
      const mId = extractModId(m.file).replace(/_/g, '-');
      return mId === baseId && mId.length > 0;
    });

    let deleteOldName: string | undefined;
    if (existingOld) {
      const shouldDelete = await confirm(
        `An older version (${existingOld.file}) is installed on your server. Would you like to delete the old jar file to prevent conflicts?`,
        {
          title: 'Older Jar Version Detected',
          confirmLabel: 'Delete Old Jar & Upload',
          cancelLabel: 'Keep Both',
        },
      );
      if (shouldDelete) {
        deleteOldName = existingOld.name;
      }
    }

    setUploadProgress(0);
    setUploadStats({ fileName: file.name, loaded: 0, total: file.size });
    try {
      await api.uploadMod(
        server.id,
        file,
        (loaded, total) => {
          setUploadProgress(total > 0 ? Math.round((loaded / total) * 100) : 0);
          setUploadStats({ fileName: file.name, loaded, total });
        },
        deleteOldName,
      );
      setUploadProgress(null);
      setUploadStats(null);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : 'Upload failed');
      setUploadProgress(null);
      setUploadStats(null);
    }
  }

  async function toggle(mod: Mod) {
    setError(null);
    try {
      await api.setModEnabled(server.id, mod.name, !mod.enabled);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : 'Update failed');
    }
  }

  async function remove(mod: Mod) {
    if (
      !(await confirm(`Delete ${mod.file}? This cannot be undone.`, {
        title: 'Delete artifact',
        confirmLabel: 'Delete',
        destructive: true,
      }))
    ) {
      return;
    }
    setError(null);
    try {
      await api.deleteMod(server.id, mod.name);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : 'Delete failed');
    }
  }

  const label = type === 'mods' ? 'Mods' : 'Plugins';
  const updateCount = Object.keys(updates).length;

  function handleExportModList() {
    setError(null);
    try {
      downloadModList(server, { type, items: catalogItems });
    } catch {
      setError(`Failed to export the ${type === 'mods' ? 'mod' : 'plugin'} list. Please try again.`);
    }
  }

  const [updatingBatch, setUpdatingBatch] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{
    current: number;
    total: number;
    message: string;
    percent: number;
  } | null>(null);
  const [batchResultBanner, setBatchResultBanner] = useState<{
    type: 'success' | 'warning' | 'error';
    message: string;
  } | null>(null);

  async function handleBatchUpdateMods() {
    if (updateCount === 0) return;

    const confirmed = await confirm(
      `Update all ${updateCount} outdated ${label.toLowerCase()} to their latest compatible versions for Minecraft ${server.version || ''}? Old jars will be replaced cleanly with the newest releases.`,
      {
        title: `One-Click Update ${updateCount} ${label}`,
        confirmLabel: `Update All ${updateCount}`,
      },
    );
    if (!confirmed) return;

    setUpdatingBatch(true);
    setBatchResultBanner(null);
    setBatchProgress({
      current: 0,
      total: updateCount,
      message: 'Preparing updates...',
      percent: 0,
    });

    // Subscribe to SSE task events
    const unsub = api.subscribeTaskEvents(server.id, (task) => {
      if (task.operation === 'mod_update_batch') {
        setBatchProgress({
          current: Number(task.current || 0),
          total: Number(task.total || updateCount),
          message: task.message || `Updating ${label.toLowerCase()} (${task.current}/${task.total})...`,
          percent: task.percent != null ? task.percent : 0,
        });
      }
    });

    try {
      const res = await api.batchUpdateMods(server.id);
      setBatchProgress({
        current: res.total,
        total: res.total,
        message: `Updated ${res.updated} of ${res.total} ${label.toLowerCase()}!`,
        percent: 100,
      });
      await new Promise((r) => setTimeout(r, 400));
      if (res.failed > 0) {
        setBatchResultBanner({
          type: 'warning',
          message: `Updated ${res.updated} ${label.toLowerCase()}, but ${res.failed} failed. You can update individual items below.`,
        });
      } else {
        setBatchResultBanner({
          type: 'success',
          message: `Successfully updated all ${res.updated} ${label.toLowerCase()} to their latest versions!`,
        });
      }
      void load(true);
    } catch (err) {
      setBatchResultBanner({
        type: 'error',
        message: err instanceof ApiError ? err.detail : `Failed to update ${label.toLowerCase()}.`,
      });
    } finally {
      unsub();
      setUpdatingBatch(false);
      setBatchProgress(null);
    }
  }

  if (unsupported && activeTab !== 'modpacks') {
    return (
      <div className="space-y-4">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between border-b border-border/80 pb-2.5">
          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              type="button"
              onClick={() => setActiveTab('installed')}
              className="inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-sm font-semibold text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
            >
              <FolderOpen className="h-4 w-4" />
              Installed Mods
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('modpacks')}
              className="inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-sm font-semibold bg-primary text-primary-foreground "
            >
              <Package className="h-4 w-4" />
              Modpacks
            </button>
          </div>
        </div>

        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base">Vanilla Server Detected</CardTitle>
            <CardDescription>Mods &amp; plugins are disabled on vanilla.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Vanilla servers do not support individual mod jars or plugins. To run mods or modpacks, please create a modded or modpack server from the server creation menu.
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  const installedChannels = catalogItems.map((mod) => normalizeModChannel(mod.release_type));
  const filteredItems = catalogItems.filter(
    (mod) => (installedChannel === 'all' || normalizeModChannel(mod.release_type) === installedChannel)
      && (mod.name.toLowerCase().includes(installedSearch.toLowerCase()) || mod.file.toLowerCase().includes(installedSearch.toLowerCase())),
  );

  const detailsMod = catalogItems.find((mod) => mod.name === detailsModName);
  const detailsDialog = detailsMod && (
    <InstalledModDetailsDialog
      key={`${server.id}:${detailsMod.name}`}
      mod={detailsMod}
      type={type}
      onClose={() => setDetailsModName(null)}
    />
  );

  const exportButton = (
    <Button
      size="sm"
      variant="outline"
      onClick={handleExportModList}
      disabled={items.length === 0}
      className="gap-1.5 text-xs"
      title={`Download the full installed ${type} list as a text file`}
    >
      <Download aria-hidden="true" className="h-3.5 w-3.5" />
      {type === 'mods' ? 'Export modlist' : 'Export plugin list'}
    </Button>
  );

  if (!can('mods.manage', server.id)) return <div className="space-y-4">
    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div><h2 className="text-lg font-semibold">Installed mods & plugins</h2><p className="mt-1 text-sm text-muted-foreground">You have read-only access to installed content.</p></div>
      {exportButton}
    </div>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {installedModpack && <p className="text-sm">Modpack: {installedModpack.name} · {installedModpack.version}</p>}
    {items.length > 0 && <ModChannelFilter value={installedChannel} channels={installedChannels} onChange={setInstalledChannel} />}
    <Input aria-label="Search installed mods" placeholder="Search installed content…" value={installedSearch} onChange={(event) => setInstalledSearch(event.target.value)} />
    <ul className="divide-y rounded-lg border bg-card">
      {filteredItems.map((item) => {
        const provider = item.provider || updates[item.name]?.provider;
        return (
          <li key={item.name} className="flex items-center gap-3 p-4 text-sm">
            <InstalledModIcon name={item.name} src={modIcons[item.name]} />
            <div className="min-w-0 space-y-1">
              <button
                type="button"
                onClick={() => setDetailsModName(item.name)}
                aria-label={`View details for ${item.name}`}
                aria-haspopup="dialog"
                className="break-words rounded-sm text-left font-medium hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {item.name}
              </button>
              {provider && <Badge variant="outline" className="text-[11px]">{MOD_PROVIDER_LABELS[provider]}</Badge>}
              <ModChannelBadge channel={item.release_type} />
            </div>
          </li>
        );
      })}
    </ul>
    {items.length === 0 && <p className="text-sm text-muted-foreground">No installed mods or plugins.</p>}
    {detailsDialog}
  </div>;

  return (
    <>
      {dialog}
      {detailsDialog}

      <div className="space-y-4">
        {/* Sub-navigation Tabs */}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between border-b border-border/80 pb-2.5">
          <div className="flex items-center gap-1.5 flex-wrap">
            <button aria-pressed={activeTab === 'installed'}
              type="button"
              onClick={() => setActiveTab('installed')}
              className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-sm font-semibold transition-colors ${
                activeTab === 'installed'
                  ? 'bg-accent text-accent-foreground'
                  : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground'
              }`}
            >
              <FolderOpen className="h-4 w-4" />
              Installed {label}
              <Badge
                variant={activeTab === 'installed' ? 'secondary' : 'outline'}
                className="ml-1 px-1.5 py-0 text-xs"
              >
                {items.length}
              </Badge>
            </button>

            <button aria-pressed={activeTab === 'modpacks'}
              type="button"
              onClick={() => setActiveTab('modpacks')}
              className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-sm font-semibold transition-colors ${
                activeTab === 'modpacks'
                  ? 'bg-accent text-accent-foreground'
                  : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground'
              }`}
            >
              <Package className="h-4 w-4" />
              Modpacks
              {installedModpack && (
                <Badge
                  variant="secondary"
                  className="ml-1 bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 px-1.5 py-0 text-xs font-semibold"
                >
                  Active
                </Badge>
              )}
            </button>

            <button aria-pressed={activeTab === 'updates'}
              type="button"
              onClick={() => setActiveTab('updates')}
              className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-sm font-semibold transition-colors ${
                activeTab === 'updates'
                  ? 'bg-accent text-accent-foreground'
                  : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground'
              }`}
            >
              <ArrowUpCircle className="h-4 w-4" />
              Mod Update Tool
              {updateCount > 0 ? (
                <Badge
                  variant="secondary"
                  className="ml-1 bg-amber-500/20 text-amber-700 dark:text-amber-300 border border-amber-500/30 px-1.5 py-0 text-xs font-semibold "
                >
                  {updateCount}
                </Badge>
              ) : checkingUpdates ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground ml-1" />
              ) : null}
            </button>

            <button aria-pressed={activeTab === 'version-helper'}
              type="button"
              onClick={() => setActiveTab('version-helper')}
              className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-sm font-semibold transition-colors ${
                activeTab === 'version-helper'
                  ? 'bg-accent text-accent-foreground'
                  : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground'
              }`}
            >
              <Sparkles className="h-4 w-4 text-amber-500 dark:text-amber-400" />
              Version Update Helper
            </button>

            <button aria-pressed={activeTab === 'browse'}
              type="button"
              onClick={() => setActiveTab('browse')}
              className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-sm font-semibold transition-colors ${
                activeTab === 'browse'
                  ? 'bg-accent text-accent-foreground'
                  : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground'
              }`}
            >
              <Compass className="h-4 w-4" />
              Browse catalogs
              <span className="flex h-2 w-2 rounded-full bg-emerald-500 " />
            </button>
          </div>

          <div className="flex items-center gap-2 self-end sm:self-auto">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void checkForUpdates(undefined, true)}
              disabled={checkingUpdates || items.length === 0}
              className="h-8 gap-1.5 text-xs border-amber-500/30 hover:bg-amber-500/10 text-foreground"
              title="Check online catalogs for newer mod releases"
            >
              <ArrowUpCircle
                className={`h-3.5 w-3.5 ${
                  checkingUpdates ? 'animate-spin text-primary' : 'text-amber-600 dark:text-amber-400'
                }`}
              />
              {checkingUpdates ? 'Checking...' : 'Check Updates'}
            </Button>

            <Button
              variant="outline"
              size="sm"
              onClick={() => void load(true)}
              className="h-8 gap-1.5 text-xs"
              title="Refresh installed items"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </Button>
          </div>
        </div>

        {/* Tab 1: Installed Mods / Plugins */}
        {activeTab === 'installed' && (
          <Card>
            <CardHeader className="pb-3">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <CardTitle className="text-base">Installed {label}</CardTitle>
                  <CardDescription>
                    Click a name for details. Enable, disable, delete, or upload custom {label.toLowerCase()}.
                  </CardDescription>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {exportButton}
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setActiveTab('browse')}
                    className="gap-1.5 text-xs border-primary/30 text-primary hover:bg-primary/5"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Browse Catalogs
                  </Button>
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-4">
              {/* Batch progress indicator */}
              {updatingBatch && batchProgress && (
                <div className="rounded-xl border border-primary/20 bg-primary/5 p-3 animate-fadeIn">
                  <ProgressBar
                    label={
                      <div className="flex items-center gap-1.5">
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
                        <span>{batchProgress.message}</span>
                      </div>
                    }
                    subtext={`Updating compatible ${label.toLowerCase()} (${batchProgress.current}/${batchProgress.total})`}
                    value={batchProgress.percent}
                    variant={batchProgress.percent === 100 ? 'emerald' : 'default'}
                    size="sm"
                  />
                </div>
              )}

              {/* Batch update result banner */}
              {batchResultBanner && (
                <div
                  className={`flex items-center justify-between gap-2 p-3 rounded-xl border text-xs animate-fadeIn ${
                    batchResultBanner.type === 'success'
                      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'
                      : batchResultBanner.type === 'warning'
                        ? 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300'
                        : 'border-destructive/40 bg-destructive/10 text-destructive'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {batchResultBanner.type === 'success' ? (
                      <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    ) : (
                      <AlertCircle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0" />
                    )}
                    <span className="truncate">{batchResultBanner.message}</span>
                  </div>
                  <Button
                    aria-label="Dismiss update result"
                    size="sm"
                    variant="ghost"
                    onClick={() => setBatchResultBanner(null)}
                    className="h-6 w-6 p-0 hover:bg-transparent text-muted-foreground hover:text-foreground shrink-0"
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>
              )}

              {/* Quick action banner if updates are available */}
              {updateCount > 0 && (
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-foreground animate-fadeIn">
                  <div className="flex items-center gap-2 min-w-0">
                    <ArrowUpCircle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0" />
                    <span>
                      <strong>{updateCount} {updateCount === 1 ? 'update is' : 'updates are'} available</strong> for your installed {label.toLowerCase()}.
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <Button
                      size="sm"
                      onClick={() => void handleBatchUpdateMods()}
                      disabled={updatingBatch || checkingUpdates}
                      className="h-7 text-xs bg-primary hover:bg-primary/90 text-primary-foreground font-semibold gap-1.5 "
                    >
                      {updatingBatch ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <DownloadCloud className="h-3 w-3" />
                      )}
                      Update All ({updateCount})
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setActiveTab('updates')}
                      className="h-7 text-xs border-amber-500/40 text-foreground hover:bg-amber-500/20"
                    >
                      View Details
                    </Button>
                  </div>
                </div>
              )}

              {/* Upload Dropzone / File Picker */}
              <div className="flex flex-col sm:flex-row sm:items-center gap-3 rounded-lg border border-dashed border-border/80 bg-secondary/15 p-3.5">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                  <UploadCloud className="h-5 w-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium text-foreground">Upload a JAR</p>
                  <p className="text-xs text-muted-foreground">
                    Choose a .jar file to upload to the {type} folder.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => uploadInput.current?.click()}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-secondary px-3 py-1.5 text-xs font-medium text-secondary-foreground hover:bg-secondary/80 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                >
                  Choose file
                </button>
                <input
                  ref={uploadInput}
                  type="file"
                  accept=".jar"
                  className="sr-only"
                  tabIndex={-1}
                  aria-label="Upload a JAR"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void upload(f);
                    // Allow choosing the same file again after an error.
                    e.target.value = '';
                  }}
                />
              </div>

              {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

              {uploadProgress !== null && (
                <div className="rounded-xl border border-primary/20 bg-primary/5 p-3.5 animate-fadeIn">
                  <ProgressBar
                    value={uploadProgress}
                    label={
                      <span className="flex items-center gap-2 truncate font-medium">
                        <UploadCloud className="h-4 w-4 text-primary  shrink-0" />
                        <span className="truncate">Uploading {uploadStats?.fileName || 'file'}...</span>
                      </span>
                    }
                    subtext={
                      uploadStats && uploadStats.total > 0
                        ? `${(uploadStats.loaded / (1024 * 1024)).toFixed(1)} MB / ${(uploadStats.total / (1024 * 1024)).toFixed(1)} MB`
                        : undefined
                    }
                    size="md"
                  />
                </div>
              )}

              {items.length > 0 && <ModChannelFilter value={installedChannel} channels={installedChannels} onChange={setInstalledChannel} />}
              {/* Search filter for installed items */}
              {items.length > 3 && (
                <div className="relative">
                  <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    placeholder={`Filter installed ${label.toLowerCase()}...`}
                    value={installedSearch}
                    onChange={(e) => setInstalledSearch(e.target.value)}
                    className="h-8 pl-8 pr-7 text-xs"
                  />
                  {installedSearch && (
                    <button
                      aria-label="Clear installed mod search"
                      type="button"
                      onClick={() => setInstalledSearch('')}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              )}

              {/* Items List */}
              <div className="space-y-2">
                {items.length === 0 ? (
                  <div className="rounded-lg border border-dashed py-8 text-center">
                    <p className="text-sm text-muted-foreground">No {label.toLowerCase()} installed yet.</p>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setActiveTab('browse')}
                      className="mt-3 gap-1.5 text-xs"
                    >
                      <Compass className="h-3.5 w-3.5" />
                      Browse Online Catalogs
                    </Button>
                  </div>
                ) : filteredItems.length === 0 ? (
                  <p className="py-4 text-center text-xs text-muted-foreground">
                    No {label.toLowerCase()} match these filters.
                  </p>
                ) : (
                  filteredItems.map((m) => {
                    const updateInfo = updates[m.name];
                    const provider = m.provider || updateInfo?.provider;
                    return (
                      <div
                        key={m.name}
                        className={`flex items-center justify-between gap-2 rounded-lg border p-3 text-sm transition-colors ${
                          updateInfo
                            ? 'border-amber-500/40 bg-amber-500/5 hover:bg-amber-500/10'
                            : 'bg-card/60 hover:bg-secondary/20'
                        }`}
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-3">
                          <InstalledModIcon name={m.name} src={modIcons[m.name]} />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <button
                                type="button"
                                onClick={() => setDetailsModName(m.name)}
                                aria-label={`View details for ${m.name}`}
                                aria-haspopup="dialog"
                                className="truncate rounded-sm text-left font-medium text-foreground hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                {m.name}
                              </button>
                              {provider && (
                                <Badge variant="outline" className="text-[11px] px-1.5 py-0 font-medium shrink-0 text-muted-foreground">
                                  {MOD_PROVIDER_LABELS[provider]}
                                </Badge>
                              )}
                              <ModChannelBadge channel={m.release_type} />
                              {updateInfo && (
                                <Badge
                                  variant="outline"
                                  className="border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[11px] px-1.5 py-0 font-medium shrink-0 flex items-center gap-1"
                                >
                                  <ArrowUpCircle className="h-2.5 w-2.5" />
                                  Update Available: {updateInfo.latestVersion}
                                </Badge>
                              )}
                            </div>
                            <p className="truncate text-xs text-muted-foreground">
                              {m.file} ·{' '}
                              <span
                                className={
                                  m.enabled
                                    ? 'font-medium text-emerald-600 dark:text-emerald-400'
                                    : 'text-muted-foreground'
                                }
                              >
                                {m.enabled ? 'enabled' : 'disabled'}
                              </span>
                              {m.version && ` · v${m.version}`}
                            </p>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-8 gap-1 text-xs"
                            onClick={() => setPickerMod({ mod: m, updateInfo })}
                          >
                            {updateInfo && <ArrowUpCircle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />}
                            {updateInfo ? 'Update' : 'Versions'}
                          </Button>
                          <Button
                            variant="outline"
                            size="icon"
                            className="h-8 w-8"
                            aria-label={m.enabled ? 'Disable' : 'Enable'}
                            title={m.enabled ? 'Disable' : 'Enable'}
                            onClick={() => void toggle(m)}
                          >
                            <Power
                              className={`h-4 w-4 ${
                                m.enabled
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : 'text-muted-foreground'
                              }`}
                            />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 text-muted-foreground hover:text-destructive"
                            aria-label="Delete"
                            title="Delete"
                            onClick={() => void remove(m)}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </CardContent>
          </Card>
        )}

        {/* Tab 2: Modpacks Hub */}
        {activeTab === 'modpacks' && (
          <ModpacksPanel
            server={server}
            onViewInstalledMods={() => setActiveTab('installed')}
            onModpackChanged={() => void load(true)}
          />
        )}

        {/* Tab 3: Mod Update Tool */}
        {activeTab === 'updates' && (
          <Card>
            <CardHeader className="pb-3">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <div className="flex items-center gap-2">
                    <CardTitle className="text-base">
                      Mod Update Tool
                    </CardTitle>
                    {updateCount > 0 && (
                      <Badge className="bg-amber-500/20 text-amber-700 dark:text-amber-300 border-amber-500/30 text-xs px-2 py-0.5">
                        {updateCount} {updateCount === 1 ? 'update' : 'updates'} available
                      </Badge>
                    )}
                  </div>
                  <CardDescription>
                    Compare installed jar versions against online catalogs and pick a new jar to update.
                  </CardDescription>
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                  {updateCount > 0 && (
                    <Button
                      size="sm"
                      onClick={() => void handleBatchUpdateMods()}
                      disabled={updatingBatch || checkingUpdates}
                      className="gap-1.5 text-xs bg-primary hover:bg-primary/90 text-primary-foreground font-semibold "
                    >
                      {updatingBatch ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <DownloadCloud className="h-3.5 w-3.5" />
                      )}
                      <span>Update All ({updateCount})</span>
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void checkForUpdates(undefined, true)}
                    disabled={checkingUpdates || items.length === 0 || updatingBatch}
                    className="gap-1.5 text-xs border-amber-500/30 text-foreground hover:bg-amber-500/10"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${checkingUpdates ? 'animate-spin' : ''}`} />
                    {checkingUpdates ? 'Scanning catalogs...' : 'Re-check Updates'}
                  </Button>
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-4">
              {/* Batch update in-progress banner */}
              {updatingBatch && batchProgress && (
                <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-4 space-y-2 animate-fadeIn">
                  <ProgressBar
                    label={
                      <span className="flex items-center gap-2 font-semibold text-foreground text-sm">
                        <Loader2 className="h-4 w-4 animate-spin text-emerald-600 dark:text-emerald-400 shrink-0" />
                        <span>{batchProgress.message}</span>
                      </span>
                    }
                    subtext={`Updating compatible mod jars (${batchProgress.current}/${batchProgress.total})`}
                    value={batchProgress.percent}
                    size="md"
                  />
                </div>
              )}

              {/* Batch result feedback banner */}
              {batchResultBanner && (
                <div
                  className={`flex items-center justify-between gap-2.5 rounded-xl border p-3.5 text-xs animate-fadeIn ${
                    batchResultBanner.type === 'success'
                      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-900 dark:text-emerald-200'
                      : batchResultBanner.type === 'warning'
                      ? 'border-amber-500/40 bg-amber-500/10 text-amber-900 dark:text-amber-200'
                      : 'border-destructive/40 bg-destructive/10 text-destructive'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {batchResultBanner.type === 'success' ? (
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <AlertCircle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                    )}
                    <span className="truncate">{batchResultBanner.message}</span>
                  </div>
                  <button aria-label="Dismiss"
                    type="button"
                    onClick={() => setBatchResultBanner(null)}
                    className="p-1 text-muted-foreground hover:text-foreground shrink-0 cursor-pointer"
                    title="Dismiss"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {checkingUpdates && (
                <div className="flex items-center gap-3 rounded-lg border border-primary/20 bg-primary/5 p-4 text-xs text-foreground">
                  <Loader2 className="h-5 w-5 animate-spin text-primary shrink-0" />
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold">Checking for updates...</p>
                    <p className="text-muted-foreground">Scanning Modrinth, Hangar, SpigotMC, and CurseForge for newer builds.</p>
                  </div>
                </div>
              )}

              {/* Updates Available List */}
              {updateCount > 0 ? (
                <div className="space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs text-muted-foreground">
                    <span className="font-semibold text-foreground">Available Updates ({updateCount})</span>
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        onClick={() => void handleBatchUpdateMods()}
                        disabled={updatingBatch || checkingUpdates}
                        className="h-7 gap-1.5 text-xs bg-primary hover:bg-primary/90 text-primary-foreground font-semibold "
                      >
                        <DownloadCloud className="h-3 w-3" />
                        One-Click Update All ({updateCount})
                      </Button>
                      <span className="hidden sm:inline">or pick specific jars below</span>
                    </div>
                  </div>

                  <div className="space-y-2.5">
                    {items
                      .filter((m) => Boolean(updates[m.name]))
                      .map((m) => {
                        const u = updates[m.name];
                        return (
                          <div
                            key={m.name}
                            className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 rounded-xl border border-amber-500/40 bg-card p-4  transition-colors hover:border-amber-500/60 "
                          >
                            <div className="min-w-0 space-y-1.5 flex-1">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="font-bold text-foreground text-sm">{u.title || m.name}</span>
                                <Badge variant="outline" className="border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300 text-[11px] px-1.5 py-0 font-mono uppercase">
                                  {u.provider}
                                </Badge>
                                <ModChannelBadge channel={u.latestReleaseType} />
                              </div>

                              <div className="flex items-center gap-2 text-xs flex-wrap rounded-lg bg-secondary/30 px-3 py-1.5 border border-border/60">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <span className="text-muted-foreground font-medium shrink-0">Installed:</span>
                                  <span className="font-mono text-destructive dark:text-red-400 font-semibold truncate max-w-[200px]" title={m.file}>
                                    {m.file}
                                  </span>
                                </div>
                                <ArrowRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <span className="text-muted-foreground font-medium shrink-0">New jar:</span>
                                  <span className="font-mono text-emerald-600 dark:text-emerald-400 font-semibold truncate max-w-[240px]" title={u.latestJar}>
                                    {u.latestJar}
                                  </span>
                                  <Badge variant="outline" className="border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 text-[11px] px-1 py-0 shrink-0">
                                    {u.latestVersion}
                                  </Badge>
                                </div>
                              </div>
                            </div>

                            <div className="flex items-center gap-2 shrink-0 sm:self-center">
                              <Button
                                size="sm"
                                onClick={() => setPickerMod({ mod: m, updateInfo: u })}
                                className="h-8 gap-1.5 text-xs bg-primary hover:bg-primary/90 text-primary-foreground font-semibold "
                              >
                                <ArrowUpCircle className="h-3.5 w-3.5" />
                                Update &amp; Pick Jar
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                  </div>
                </div>
              ) : !checkingUpdates ? (
                <div className="rounded-xl border border-dashed border-emerald-500/30 bg-emerald-500/5 py-12 px-4 text-center">
                  <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 mb-3">
                    <CheckCircle2 className="h-6 w-6" />
                  </div>
                  <p className="text-base font-semibold text-foreground">All mods are up to date</p>
                  <p className="mt-1 text-xs text-muted-foreground max-w-sm mx-auto">
                    No updates were detected for your {items.length} installed {label.toLowerCase()} on {server.server_type} {server.version ? `(MC ${server.version})` : ''}.
                  </p>
                  {lastChecked && (
                    <p className="mt-2 text-[11px] text-muted-foreground font-mono">
                      Last checked: {lastChecked.toLocaleTimeString()}
                    </p>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void checkForUpdates(undefined, true)}
                    className="mt-4 gap-1.5 text-xs"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Check Again
                  </Button>
                </div>
              ) : null}

              {/* Up to Date Section when some updates are available */}
              {updateCount > 0 && items.length > updateCount && (
                <div className="pt-4 border-t border-border/60">
                  <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">
                    Up to Date ({items.length - updateCount})
                  </p>
                  <div className="space-y-1.5">
                    {items
                      .filter((m) => !updates[m.name])
                      .map((m) => (
                        <div
                          key={m.name}
                          className="flex items-center justify-between gap-2 rounded-lg border bg-secondary/20 px-3 py-2 text-xs"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                            <span className="font-medium text-foreground truncate">{m.name}</span>
                            <span className="font-mono text-muted-foreground truncate text-[11px]">{m.file}</span>
                          </div>
                          <Badge variant="outline" className="border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 text-[11px] px-1.5 py-0 shrink-0">
                            Current
                          </Badge>
                        </div>
                      ))}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        )}

        {/* Tab 3: Version Update Helper */}
        {activeTab === 'version-helper' && (
          <VersionUpdateHelper
            server={server}
            installedMods={items}
            onRefreshInstalled={() => load(true)}
            onServerChanged={onServerChanged}
          />
        )}

        {/* Tab 3: Mod & Plugin Catalogs */}
        {activeTab === 'browse' && (
          <CatalogBrowser
            server={server}
            installedMods={items}
            updates={updates}
            onOpenPicker={(mod, updateInfo) => setPickerMod({ mod, updateInfo })}
            onModInstalled={() => {
              void load(true);
            }}
            onModDeleted={() => {
              void load(true);
            }}
          />
        )}
      </div>

      {pickerMod && (
        <ModJarPickerDialog
          isOpen={true}
          server={server}
          mod={pickerMod.mod}
          updateInfo={pickerMod.updateInfo}
          onClose={() => setPickerMod(null)}
          onUpdated={() => {
            setPickerMod(null);
            void load(true);
          }}
        />
      )}
    </>
  );
}
