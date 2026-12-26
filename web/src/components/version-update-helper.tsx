import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  Sparkles,
  CheckCircle2,
  AlertTriangle,
  AlertCircle,
  ArrowRight,
  DownloadCloud,
  ShieldCheck,
  Copy,
  Check,
  ExternalLink,
  RefreshCw,
  Search,
  Server as ServerIcon,
  Loader2,
  RotateCw,
} from 'lucide-react';
import { api, ApiError } from '../api/client';
import { sortServerBuilds, sortServerVersions } from '../lib/server-releases';
import { usePermissions } from '../lib/auth';
import type {
  Server,
  Mod,
  VersionMeta,
  VersionUpdateReport,
  ModTargetCompatibility,
  ModUpdateInfo,
} from '../api/types';
import { Button } from './ui/button';
import { Badge } from './ui/badge';
import { Select } from './ui/select';
import { Input } from './ui/input';
import { ProgressBar } from './ui/progress';
import { useModal } from './ui/modal';
import { BackupDowntimeNotice } from './backup-downtime-notice';
import { ModJarPickerDialog } from './mod-jar-picker-dialog';

interface VersionUpdateHelperProps {
  server: Server;
  installedMods: Mod[];
  /** Resolves to the reloaded mod list, or nothing when it could not be loaded. */
  onRefreshInstalled?: () => void | Promise<Mod[] | void>;
  /** Reloads the server record after an install, which can change it even when it fails. */
  onServerChanged?: () => void | Promise<void>;
  onNavigateToSettings?: () => void;
}

// A report only describes the server, versions and jars it was checked against.
function reportScopeFor(server: Server, currentVersion: string | undefined, targetVersion: string, mods: Mod[]) {
  const artifacts = JSON.stringify(mods.map((m) => [m.file, m.sha1, m.enabled]).sort());
  return JSON.stringify([server.id, server.server_type, currentVersion, targetVersion, artifacts]);
}

export function VersionUpdateHelper({
  server,
  installedMods,
  onRefreshInstalled,
  onServerChanged,
  onNavigateToSettings,
}: VersionUpdateHelperProps) {
  const { confirm, dialog } = useModal();
  const can = usePermissions();
  const canBackup = can('backups.create', server.id);
  const canManageMods = can('mods.manage', server.id);
  const canRebuild = can('servers.rebuild', server.id);

  // The parent's server record can lag behind an upgrade made here.
  const [upgraded, setUpgraded] = useState<{ serverId: string; from: string | undefined; to: string } | null>(null);
  const currentVersion = upgraded?.serverId === server.id && upgraded.from === server.version ? upgraded.to : server.version;
  const listedServerRef = useRef(server.id);

  // Versions and Target
  const [availableVersions, setAvailableVersions] = useState<VersionMeta[]>([]);
  const [loadingVersions, setLoadingVersions] = useState(false);
  const [targetVersion, setTargetVersion] = useState<string>('');
  const [customVersion, setCustomVersion] = useState('');
  const [isCustom, setIsCustom] = useState(false);

  // Scan & Report state
  const [scanning, setScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState(0);
  const [scanStage, setScanStage] = useState('');
  const [scanResult, setReport] = useState<{ report: VersionUpdateReport; scope: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timersRef = useRef<ReturnType<typeof setTimeout>[]>([]);

  // Clear timers on unmount
  useEffect(() => {
    return () => {
      timersRef.current.forEach((t) => clearTimeout(t));
    };
  }, []);

  // Filters & search
  const [filterStatus, setFilterStatus] = useState<
    'all' | 'update_available' | 'already_compatible' | 'not_available' | 'untracked'
  >('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Mod Jar Picker dialog for individual manual selection
  const [pickerMod, setPickerMod] = useState<{ mod: Mod; updateInfo?: ModUpdateInfo } | null>(null);

  // Actions state
  const [updatingBatch, setUpdatingBatch] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{
    current: number;
    total: number;
    message: string;
    percent: number;
  } | null>(null);
  const [creatingBackup, setCreatingBackup] = useState(false);
  const [backupSuccess, setBackupSuccess] = useState<string | null>(null);
  const [copiedReport, setCopiedReport] = useState(false);
  const [upgradingServerJar, setUpgradingServerJar] = useState(false);
  const [serverUpgradeSuccess, setServerUpgradeSuccess] = useState<string | null>(null);
  const [upgradingAll, setUpgradingAll] = useState(false);
  const [oneClickStage, setOneClickStage] = useState('');

  // Load available server jar versions on mount
  useEffect(() => {
    let cancelled = false;
    const sameServer = listedServerRef.current === server.id;
    listedServerRef.current = server.id;
    setLoadingVersions(true);
    api
      .jarVersions(server.server_type)
      .then((versions) => {
        if (cancelled) return;
        const sorted = sortServerVersions(versions);
        setAvailableVersions(sorted);
        // Keep the chosen target when the server's own version changes.
        setTargetVersion((chosen) =>
          sameServer && sorted.some((v) => v.name === chosen) ? chosen : sorted[0]?.name ?? server.version ?? '',
        );
      })
      .catch(() => {
        // Jar versions fetch failed; fallback to current version
        if (server.version) {
          setTargetVersion(server.version);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingVersions(false);
      });

    return () => {
      cancelled = true;
    };
  }, [server.id, server.server_type, server.version]);

  const effectiveTargetVersion = isCustom ? customVersion.trim() : targetVersion.trim();

  const reportScope = reportScopeFor(server, currentVersion, effectiveTargetVersion, installedMods);
  const report =
    scanResult?.scope === reportScope &&
    scanResult.report.target_version === effectiveTargetVersion &&
    scanResult.report.server_type === server.server_type &&
    scanResult.report.current_version === currentVersion
      ? scanResult.report
      : null;
  useEffect(()=>{setPickerMod(null);},[reportScope]);

  async function installServerVersion(version: string, build: string) {
    try {
      await api.installServer(server.id, { version, build });
    } finally {
      // The backend saves the new version before the download that can still fail.
      void onServerChanged?.();
    }
  }

  // Re-check after this component changed mods or software. The report is stored
  // against the reloaded mod list so it stays visible once that list arrives.
  async function refreshReport(version: string, serverVersion: string | undefined) {
    const mods = (await onRefreshInstalled?.()) || installedMods;
    try {
      const fresh = await api.checkVersionUpgradeCompatibility(server.id, version, true);
      setReport({ report: fresh, scope: reportScopeFor(server, serverVersion, version, mods) });
    } catch {
      // The completed update still stands; the report returns on the next check.
    }
  }

  // Scan compatibility for effective target version
  const scanCompatibility = useCallback(
    async (force = false, reloadMods = false) => {
      const v = effectiveTargetVersion;
      if (!v) return;

      timersRef.current.forEach((t) => clearTimeout(t));
      timersRef.current = [];

      setScanning(true);
      setScanProgress(15);
      setScanStage(`Connecting to mod repositories for Minecraft ${v}...`);
      setError(null);
      setBackupSuccess(null);
      setServerUpgradeSuccess(null);

      const t1 = setTimeout(() => {
        setScanProgress(45);
        setScanStage('Analyzing file hashes & target version constraints...');
      }, 300);

      const t2 = setTimeout(() => {
        setScanProgress(75);
        setScanStage('Checking Modrinth, CurseForge & catalog indexes...');
      }, 700);

      const t3 = setTimeout(() => {
        setScanProgress(90);
        setScanStage('Compiling compatibility report...');
      }, 1100);

      timersRef.current = [t1, t2, t3];

      try {
        const mods = (reloadMods && (await onRefreshInstalled?.())) || installedMods;
        const res = await api.checkVersionUpgradeCompatibility(server.id, v, force);
        timersRef.current.forEach((t) => clearTimeout(t));
        timersRef.current = [];
        setScanProgress(100);
        setScanStage('Compatibility check complete!');
        await new Promise((resolve) => setTimeout(resolve, 150));
        setReport({ report: res, scope: reportScopeFor(server, currentVersion, v, mods) });
      } catch (err) {
        timersRef.current.forEach((t) => clearTimeout(t));
        timersRef.current = [];
        setError(err instanceof ApiError ? err.detail : 'Failed to check version compatibility.');
      } finally {
        setScanning(false);
      }
    },
    [effectiveTargetVersion, server, currentVersion, installedMods, onRefreshInstalled],
  );

  // Create pre-upgrade server backup
  async function handleCreateBackup() {
    setCreatingBackup(true);
    setError(null);
    setBackupSuccess(null);
    try {
      const backupName = `Pre-Upgrade-${effectiveTargetVersion || 'update'}-${new Date().toISOString().slice(0, 10)}`;
      await api.createBackup(server.id, backupName);
      setBackupSuccess(`Backup "${backupName}" created successfully!`);
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : 'Failed to create backup.');
    } finally {
      setCreatingBackup(false);
    }
  }

  // Batch update all compatible mods with real-time SSE progress
  async function handleBatchUpdate() {
    if (!report || report.update_count === 0) return;

    const confirmed = await confirm(
      `Download and apply target version jars for all ${report.update_count} compatible mods for Minecraft ${effectiveTargetVersion}? Old jars will be cleanly replaced with compatible builds.`,
      {
        title: `Update ${report.update_count} mods for MC ${effectiveTargetVersion}`,
        confirmLabel: `Update ${report.update_count} Mods`,
      },
    );
    if (!confirmed) return;

    setUpdatingBatch(true);
    setError(null);
    setBackupSuccess(null);
    setBatchProgress({
      current: 0,
      total: report.update_count,
      message: 'Preparing mod downloads...',
      percent: 0,
    });

    // Stream real-time progress via SSE
    const unsub = api.subscribeTaskEvents(server.id, (task) => {
      if (task.operation === 'mod_upgrade_batch') {
        setBatchProgress({
          current: Number(task.current || 0),
          total: Number(task.total || report.update_count),
          message: task.message || `Updating mods (${task.current}/${task.total})...`,
          percent: task.percent != null ? task.percent : 0,
        });
      }
    });

    try {
      const res = await api.applyVersionUpgradeMods(server.id, effectiveTargetVersion);
      setBatchProgress({
        current: res.total,
        total: res.total,
        message: `Updated ${res.updated} of ${res.total} mods!`,
        percent: 100,
      });
      await new Promise((resolve) => setTimeout(resolve, 400));

      // Silently refresh the report without triggering the jarring full-screen scan
      await refreshReport(effectiveTargetVersion, currentVersion);

      if (res.failed > 0) {
        setError(
          `Updated ${res.updated} mods, but ${res.failed} failed. Check individual mods below.`,
        );
      } else {
        setBackupSuccess(
          `Successfully updated all ${res.updated} compatible mods for Minecraft ${effectiveTargetVersion}!`,
        );
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : 'Batch update failed.');
    } finally {
      unsub();
      setUpdatingBatch(false);
      setBatchProgress(null);
    }
  }

  // One-Click Full Upgrade: Backup -> Update Mods -> Upgrade Server Jar
  async function handleOneClickUpgrade() {
    const v = effectiveTargetVersion;
    if (!v || !report || !report.ready_to_update) return;

    const modUpdateMsg =
      report.update_count > 0
        ? `\n2. Download and apply ${report.update_count} compatible mod updates`
        : '';
    const step3Num = report.update_count > 0 ? '3' : '2';
    const backupDowntime = server.backup_requires_stop
      ? '\n\nIf the server is running, the backup will stop it and disconnect players. It will start again after the archive is created.'
      : '';

    const confirmed = await confirm(
      `Upgrade "${server.name}" to Minecraft ${v}?\n\nThis will:\n1. Create a full pre-upgrade server backup${modUpdateMsg}\n${step3Num}. Upgrade server software to ${server.server_type} ${v}${backupDowntime}`,
      {
        title: `Upgrade to Minecraft ${v}`,
        confirmLabel: `Upgrade server & mods`,
        destructive: true,
      },
    );
    if (!confirmed) return;

    setUpgradingAll(true);
    setError(null);
    setBackupSuccess(null);
    setServerUpgradeSuccess(null);

    try {
      // Step 1: Pre-upgrade backup
      setOneClickStage(`1/3: Creating pre-upgrade server backup...`);
      const backupName = `Pre-Upgrade-${v}-${new Date().toISOString().slice(0, 10)}`;
      await api.createBackup(server.id, backupName);
      setBackupSuccess(`Pre-upgrade backup "${backupName}" created.`);

      // Step 2: Apply compatible mods if any updates exist
      if (report.update_count > 0) {
        setOneClickStage(
          `2/3: Applying ${report.update_count} compatible mod updates for MC ${v}...`,
        );
        const res = await api.applyVersionUpgradeMods(server.id, v);
        if (res.failed > 0) {
          throw new Error(`Updated ${res.updated} mods, but ${res.failed} failed. Server software was left at its current version. Restore the pre-upgrade backup to undo applied mod changes, then scan again.`);
        }
      }

      // Step 3: Upgrade server jar to target version
      setOneClickStage(`3/3: Upgrading ${server.server_type} server software to MC ${v}...`);
      const builds = await api.jarBuilds(server.server_type, v);
      const latestBuild = sortServerBuilds(builds)[0]?.build ?? '';
      await installServerVersion(v, latestBuild);
      setUpgraded({ serverId: server.id, from: server.version, to: v });

      setServerUpgradeSuccess(
        `Server and mods successfully upgraded to ${server.server_type} ${v}${
          latestBuild ? ` (build ${latestBuild})` : ''
        }! Restart the server to run the new version.`,
      );
      await refreshReport(v, v);
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : err instanceof Error ? err.message : 'Upgrade failed.');
    } finally {
      setUpgradingAll(false);
      setOneClickStage('');
    }
  }

  // Update a single mod
  async function handleUpdateSingleMod(item: ModTargetCompatibility) {
    if (!item.download_url || !item.compatible_jar) return;

    const confirmed = await confirm(
      `Upgrade ${item.title || item.mod_name} to ${item.compatible_version} (${item.compatible_jar})? The previous file (${item.mod_file}) will be removed.`,
      {
        title: `Update ${item.title || item.mod_name}`,
        confirmLabel: 'Update',
      },
    );
    if (!confirmed) return;

    setError(null);
    try {
      await api.updateModVersion(
        server.id,
        item.mod_file,
        item.download_url,
        item.compatible_jar,
        {
          deleteOld: true,
          projectId: item.project_id,
          projectSlug: item.project_slug,
          provider: item.provider,
          releaseType: item.release_type,
          versionId: item.catalog_version_id,
          hashes: item.hashes,
        },
      );
      await scanCompatibility(true, true);
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : `Failed to update ${item.title}.`);
    }
  }

  // Upgrade Server Jar directly to target version
  async function handleUpgradeServerJar() {
    const v = effectiveTargetVersion;
    if (!v) return;

    const confirmed = await confirm(
      `Upgrade this ${server.server_type} server to Minecraft ${v}? This will download the latest server jar build for ${v} and configure the container.`,
      {
        title: `Upgrade server software to MC ${v}`,
        confirmLabel: `Upgrade Server to ${v}`,
        destructive: true,
      },
    );
    if (!confirmed) return;

    setUpgradingServerJar(true);
    setError(null);
    setServerUpgradeSuccess(null);

    try {
      // Find latest build for target version
      const builds = await api.jarBuilds(server.server_type, v);
      const latestBuild = sortServerBuilds(builds)[0]?.build ?? '';
      await installServerVersion(v, latestBuild);
      setUpgraded({ serverId: server.id, from: server.version, to: v });
      setServerUpgradeSuccess(
        `Server jar upgraded to ${server.server_type} ${v}${latestBuild ? ` (build ${latestBuild})` : ''}! Restart the server to run the new version.`,
      );
      await refreshReport(v, v);
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : 'Failed to upgrade server jar.');
    } finally {
      setUpgradingServerJar(false);
    }
  }

  // Copy Markdown compatibility report to clipboard
  function handleCopyReport() {
    if (!report) return;

    const v = effectiveTargetVersion;
    const dateStr = new Date(report.last_checked).toLocaleDateString();

    const readyList = Object.values(report.mods).filter(
      (m) => m.status === 'already_compatible' || m.status === 'update_available',
    );
    const missingList = Object.values(report.mods).filter((m) => m.status === 'not_available');
    const untrackedList = Object.values(report.mods).filter((m) => m.status === 'untracked');

    const lines = [
      `# Minecraft ${v} Upgrade Report — ${server.name}`,
      `*Generated on ${dateStr} via Minecraft Container Manager*`,
      '',
      `**Overall Readiness**: ${report.compatible_count}/${report.total_mods} mods ready (${Math.round(
        (report.compatible_count / (report.total_mods || 1)) * 100,
      )}%)`,
      `**Current Server**: ${server.server_type} ${currentVersion || 'Unknown'}`,
      `**Target Version**: Minecraft ${v}`,
      '',
      `### 🟢 Ready for ${v} (${readyList.length})`,
      ...readyList.map(
        (m) =>
          `- **${m.title || m.mod_name}**: ${
            m.status === 'update_available'
              ? `Update available -> \`${m.compatible_version}\` (\`${m.compatible_jar}\`)`
              : `Already compatible (\`${m.current_version || m.mod_file}\`)`
          }`,
      ),
      '',
    ];

    if (missingList.length > 0) {
      lines.push(
        `### 🔴 Incompatible / Missing for ${v} (${missingList.length})`,
        ...missingList.map(
          (m) =>
            `- **${m.title || m.mod_name}** (\`${m.mod_file}\`): No ${v} release published yet by author`,
        ),
        '',
      );
    }

    if (untrackedList.length > 0) {
      lines.push(
        `### ⚪ Untracked / Custom Mods (${untrackedList.length})`,
        ...untrackedList.map((m) => `- **${m.title || m.mod_name}** (\`${m.mod_file}\`)`),
        '',
      );
    }

    void navigator.clipboard.writeText(lines.join('\n'));
    setCopiedReport(true);
    setTimeout(() => setCopiedReport(false), 3000);
  }

  // Filter and search mods
  const filteredMods = useMemo(() => {
    if (!report?.mods) return [];
    let list = Object.values(report.mods);

    if (filterStatus !== 'all') {
      list = list.filter((m) => m.status === filterStatus);
    }

    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      list = list.filter(
        (m) =>
          m.mod_name.toLowerCase().includes(q) ||
          m.title.toLowerCase().includes(q) ||
          m.mod_file.toLowerCase().includes(q) ||
          (m.compatible_jar && m.compatible_jar.toLowerCase().includes(q)),
      );
    }

    // Sort order: update_available, not_available, untracked, already_compatible
    const rank: Record<string, number> = {
      update_available: 1,
      not_available: 2,
      untracked: 3,
      already_compatible: 4,
    };
    return list.sort((a, b) => {
      const rA = rank[a.status] || 99;
      const rB = rank[b.status] || 99;
      if (rA !== rB) return rA - rB;
      return (a.title || a.mod_name).localeCompare(b.title || b.mod_name);
    });
  }, [report, filterStatus, searchQuery]);

  const readinessPercent = useMemo(() => {
    if (!report || report.total_mods === 0) return 100;
    return Math.round((report.compatible_count / report.total_mods) * 100);
  }, [report]);

  const upgradeNeeds = [
    !canBackup && 'create backups',
    !!report?.update_count && !canManageMods && 'manage mods',
    !canRebuild && 'rebuild servers',
  ].filter(Boolean);

  return (
    <>
      {dialog}

      <div className="space-y-6">
        {/* Helper Banner / Controls Card */}
        <div className="rounded-2xl border border-primary/20 bg-card p-5  transition-colors sm:p-6">
          <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
            <div className="space-y-1.5 min-w-0 flex-1">
              <div className="flex items-center gap-2.5 flex-wrap">
                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary/10 text-primary ">
                  <Sparkles className="h-4 w-4" />
                </span>
                <h2 className="text-xl font-bold tracking-tight text-foreground">
                  Version Update Helper
                </h2>
              </div>
              <p className="text-sm text-muted-foreground max-w-2xl">
                Check mod and plugin compatibility with a target Minecraft version.
              </p>
            </div>

            {/* Target Version Selector Pill */}
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 bg-secondary/40 p-2.5 rounded-xl border border-border/70 shrink-0">
              {/* Current Version */}
              <div className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-background/80 border border-border/50 text-xs  shrink-0">
                <span className="text-muted-foreground font-medium">Current:</span>
                <Badge variant="outline" className="font-mono text-xs px-1.5 py-0">
                  {server.server_type} {currentVersion || 'unknown'}
                </Badge>
              </div>

              <ArrowRight className="hidden sm:block h-4 w-4 text-muted-foreground shrink-0" />

              {/* Target Version Dropdown */}
              <div className="flex items-center gap-2 min-w-[200px]">
                {isCustom ? (
                  <Input
                    placeholder="e.g. 1.21.1"
                    value={customVersion}
                    onChange={(e) => setCustomVersion(e.target.value)}
                    className="h-9 text-xs font-mono"
                  />
                ) : (
                  <Select
                    id="target-version-select"
                    aria-label="Target Minecraft version"
                    value={targetVersion}
                    onValueChange={(selectedValue) => {
                      if (selectedValue === '__custom__') {
                        setIsCustom(true);
                      } else {
                        setTargetVersion(selectedValue);
                      }
                    }}
                    disabled={loadingVersions || availableVersions.length === 0}
                    className="h-9 text-xs font-mono"
                  >
                    {availableVersions.map((v) => (
                      <option key={v.name} value={v.name}>
                        MC {v.name} {v.name === currentVersion ? '(Current)' : ''}
                      </option>
                    ))}
                    <option value="__custom__">Custom Version...</option>
                  </Select>
                )}

                {isCustom && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setIsCustom(false)}
                    className="h-9 px-2 text-xs"
                    title="Switch back to list"
                  >
                    Cancel
                  </Button>
                )}
              </div>

              {/* Scan / Refresh Button */}
              <Button
                size="sm"
                onClick={() => void scanCompatibility(true)}
                disabled={scanning || !effectiveTargetVersion}
                className="gap-1.5 text-xs font-semibold  shrink-0"
              >
                {scanning ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                <span>
                  {scanning
                    ? 'Checking...'
                    : report && report.target_version === effectiveTargetVersion
                    ? 'Re-Check'
                    : 'Check Compatibility'}
                </span>
              </Button>
            </div>
          </div>
        </div>

        {/* Feedback alerts */}
        {error && (
          <div className="flex items-center gap-2.5 rounded-xl border border-destructive/40 bg-destructive/10 p-3.5 text-sm text-destructive animate-fadeIn">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {backupSuccess && (
          <div className="flex items-center gap-2.5 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3.5 text-sm text-emerald-800 dark:text-emerald-300 animate-fadeIn">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{backupSuccess}</span>
          </div>
        )}

        {serverUpgradeSuccess && (
          <div className="flex items-center gap-2.5 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3.5 text-sm text-emerald-800 dark:text-emerald-300 animate-fadeIn">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{serverUpgradeSuccess}</span>
          </div>
        )}

        {/* In-progress batch update banner */}
        {updatingBatch && batchProgress && (
          <div className="rounded-xl border border-primary/30 bg-primary/5 p-4 space-y-2 animate-fadeIn">
            <ProgressBar
              label={
                <span className="flex items-center gap-2 font-semibold text-foreground text-sm">
                  <Loader2 className="h-4 w-4 animate-spin text-primary shrink-0" />
                  <span>{batchProgress.message}</span>
                </span>
              }
              subtext={`Updating compatible mod jars (${batchProgress.current}/${batchProgress.total})`}
              value={batchProgress.percent}
              size="md"
            />
          </div>
        )}

        {/* In-progress 1-click full upgrade banner */}
        {upgradingAll && (
          <div className="rounded-xl border border-primary/30 bg-primary/5 p-4 space-y-2 animate-fadeIn">
            <ProgressBar
              label={
                <span className="flex items-center gap-2 font-semibold text-foreground text-sm">
                  <Loader2 className="h-4 w-4 animate-spin text-primary shrink-0" />
                  <span>{oneClickStage || 'Upgrading server & compatible mods...'}</span>
                </span>
              }
              subtext={`Upgrade server & mods to Minecraft ${effectiveTargetVersion}`}
              value={undefined}
              size="md"
            />
          </div>
        )}

        {/* Scanning in-progress progress bar card */}
        {scanning && (
          <div className="rounded-2xl border border-primary/30 bg-card p-5 sm:p-6 space-y-4  animate-fadeIn">
            <div className="flex items-center justify-between gap-4">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary/10 text-primary shrink-0">
                  <Loader2 className="h-4 w-4 animate-spin" />
                </span>
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold text-foreground truncate">
                    Checking Compatibility for Minecraft {effectiveTargetVersion}
                  </h3>
                  <p className="text-xs text-muted-foreground truncate">
                    Scanning {installedMods.length} installed {server.server_type === 'paper' ? 'plugins' : 'mods'} against repository indexes
                  </p>
                </div>
              </div>
              <Badge variant="outline" className="font-mono text-xs px-2 py-0.5 border-primary/40 text-primary shrink-0">
                {scanProgress}%
              </Badge>
            </div>

            <ProgressBar
              value={scanProgress}
              max={100}
              label={
                <span className="text-xs font-medium text-muted-foreground truncate">
                  {scanStage || 'Scanning repositories...'}
                </span>
              }
              showPercent={true}
              variant="default"
              size="md"
              animated
            />

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1 text-xs text-muted-foreground border-t border-border/50">
              <div className="flex items-center gap-1.5 truncate">
                <span className="font-medium text-foreground">Current:</span>
                <span className="font-mono">{server.server_type} {currentVersion || 'unknown'}</span>
              </div>
              <div className="flex items-center gap-1.5 truncate">
                <span className="font-medium text-foreground">Target:</span>
                <span className="font-mono text-primary font-semibold">Minecraft {effectiveTargetVersion}</span>
              </div>
              <div className="flex items-center gap-1.5 truncate">
                <span className="font-medium text-foreground">Mods/Plugins:</span>
                <span>{installedMods.length} installed</span>
              </div>
            </div>
          </div>
        )}

        {/* Target version changed notice if report exists for a different version */}
        {!scanning && report && report.target_version !== effectiveTargetVersion && (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5 text-xs text-amber-900 dark:text-amber-200 animate-fadeIn">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <span>
                Target version changed to <strong>Minecraft {effectiveTargetVersion}</strong>. The results below are for <strong>Minecraft {report.target_version}</strong>.
              </span>
            </div>
            <Button
              size="sm"
              onClick={() => void scanCompatibility(true)}
              className="h-7 text-xs bg-primary hover:bg-primary/90 text-primary-foreground shrink-0"
            >
              Scan {effectiveTargetVersion}
            </Button>
          </div>
        )}

        {/* Readiness Dashboard & Overview */}
        {!scanning && report && (
          <div className="space-y-4 animate-fadeIn">
            {/* Verdict Card */}
            <div
              className={`rounded-xl border p-4.5 sm:p-5 flex flex-col md:flex-row items-start md:items-center justify-between gap-4 ${
                report.ready_to_update
                  ? 'border-emerald-500/40 bg-emerald-500/5 text-emerald-950 dark:text-emerald-100'
                  : 'border-amber-500/40 bg-amber-500/5 text-amber-950 dark:text-amber-100'
              }`}
            >
              <div className="flex items-start gap-3.5">
                <div
                  className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
                    report.ready_to_update
                      ? 'bg-emerald-500/20 text-emerald-600 dark:text-emerald-400'
                      : 'bg-amber-500/20 text-amber-600 dark:text-amber-400'
                  }`}
                >
                  {report.ready_to_update ? (
                    <CheckCircle2 className="h-5 w-5" />
                  ) : (
                    <AlertTriangle className="h-5 w-5" />
                  )}
                </div>
                <div className="space-y-1">
                  <h3 className="font-bold text-base tracking-tight">
                    {report.ready_to_update
                      ? `Compatible releases found for Minecraft ${effectiveTargetVersion}`
                      : `${report.not_available_count} ${
                          report.not_available_count === 1 ? 'mod is' : 'mods are'
                        } not yet ready for Minecraft ${effectiveTargetVersion}`}
                  </h3>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    {report.ready_to_update
                      ? `Compatible releases are available for all ${report.total_mods} installed ${server.server_type === 'paper' ? 'plugins' : 'mods'}.`
                      : `Upgrading your server now may cause crashes or disable the ${report.not_available_count} missing mods. We recommend waiting for mod authors to release updates or disabling these mods before upgrading.`}
                  </p>
                </div>
              </div>

              {/* Quick Jump / Actions in Verdict */}
              <div className="flex items-center gap-2 shrink-0 self-stretch sm:self-auto flex-wrap">
                {report.ready_to_update && (
                  <Button
                    size="sm"
                    onClick={() => void handleOneClickUpgrade()}
                    disabled={upgradingAll || updatingBatch || upgradingServerJar || scanning || upgradeNeeds.length > 0}
                    aria-describedby={upgradeNeeds.length > 0 ? 'upgrade-all-unavailable' : undefined}
                    className="h-9 gap-2 text-xs font-semibold bg-primary hover:bg-primary/90 text-primary-foreground "
                    title="Creates a backup, updates compatible mods, and upgrades server software"
                  >
                    {upgradingAll ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Sparkles className="h-4 w-4" />
                    )}
                    <span>Upgrade server &amp; mods to MC {effectiveTargetVersion}</span>
                  </Button>
                )}

                {report.update_count > 0 && (
                  <Button
                    size="sm"
                    onClick={() => void handleBatchUpdate()}
                    disabled={updatingBatch || upgradingAll || scanning}
                    className="h-9 gap-2 text-xs font-semibold bg-primary hover:bg-primary/90 text-primary-foreground "
                  >
                    {updatingBatch ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <DownloadCloud className="h-4 w-4" />
                    )}
                    <span>Update All Compatible Mods ({report.update_count})</span>
                  </Button>
                )}

                {report.ready_to_update && !upgradingAll && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void handleUpgradeServerJar()}
                    disabled={upgradingServerJar || scanning || updatingBatch || !canRebuild}
                    aria-describedby={canRebuild ? undefined : 'upgrade-jar-unavailable'}
                    className="h-9 gap-1.5 text-xs font-semibold border-primary/40 bg-primary/10 text-primary hover:bg-primary/20 "
                  >
                    <RotateCw className="h-3.5 w-3.5" />
                    <span>Upgrade Server Jar Only</span>
                  </Button>
                )}
              </div>
            </div>

            {((report.ready_to_update && (upgradeNeeds.length > 0 || !canRebuild)) || !canBackup) && (
              <div className="space-y-1 text-xs text-muted-foreground">
                {report.ready_to_update && upgradeNeeds.length > 0 && (
                  <p id="upgrade-all-unavailable">
                    Upgrading server &amp; mods is unavailable: you need permission to {upgradeNeeds.join(', ')}.
                  </p>
                )}
                {report.ready_to_update && !canRebuild && (
                  <p id="upgrade-jar-unavailable">Upgrading the server jar is unavailable: you need permission to rebuild servers.</p>
                )}
                {!canBackup && (
                  <p id="backup-unavailable">Creating a backup is unavailable: you need permission to create backups.</p>
                )}
              </div>
            )}

            {/* Metrics Grid */}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {/* Ready / Compatible */}
              <button
                type="button"
                onClick={() =>
                  setFilterStatus((prev) =>
                    prev === 'already_compatible' ? 'all' : 'already_compatible',
                  )
                }
                className={`flex flex-col items-start p-4 rounded-xl border text-left transition-colors ${
                  filterStatus === 'already_compatible'
                    ? 'border-emerald-500 bg-emerald-500/10 '
                    : 'border-border/70 bg-card hover:border-border hover:bg-secondary/30'
                }`}
              >
                <div className="flex items-center justify-between w-full">
                  <span className="text-xs font-medium text-muted-foreground">
                    Already Compatible
                  </span>
                  <span className="h-2 w-2 rounded-full bg-emerald-500" />
                </div>
                <div className="mt-2 text-2xl font-bold tracking-tight text-foreground">
                  {report.compatible_count - report.update_count}
                </div>
                <span className="mt-1 text-[11px] text-muted-foreground">
                  Works on {effectiveTargetVersion} as-is
                </span>
              </button>

              {/* Updates Available */}
              <button
                type="button"
                onClick={() =>
                  setFilterStatus((prev) =>
                    prev === 'update_available' ? 'all' : 'update_available',
                  )
                }
                className={`flex flex-col items-start p-4 rounded-xl border text-left transition-colors ${
                  filterStatus === 'update_available'
                    ? 'border-amber-500 bg-amber-500/10 '
                    : 'border-border/70 bg-card hover:border-border hover:bg-secondary/30'
                }`}
              >
                <div className="flex items-center justify-between w-full">
                  <span className="text-xs font-medium text-muted-foreground">
                    Updates Available
                  </span>
                  <span className="h-2 w-2 rounded-full bg-amber-500 " />
                </div>
                <div className="mt-2 text-2xl font-bold tracking-tight text-amber-600 dark:text-amber-400">
                  {report.update_count}
                </div>
                <span className="mt-1 text-[11px] text-muted-foreground">
                  New jars ready to install
                </span>
              </button>

              {/* Incompatible / Missing */}
              <button
                type="button"
                onClick={() =>
                  setFilterStatus((prev) =>
                    prev === 'not_available' ? 'all' : 'not_available',
                  )
                }
                className={`flex flex-col items-start p-4 rounded-xl border text-left transition-colors ${
                  filterStatus === 'not_available'
                    ? 'border-destructive bg-destructive/10 '
                    : 'border-border/70 bg-card hover:border-border hover:bg-secondary/30'
                }`}
              >
                <div className="flex items-center justify-between w-full">
                  <span className="text-xs font-medium text-muted-foreground">
                    No Build Found
                  </span>
                  <span className="h-2 w-2 rounded-full bg-destructive" />
                </div>
                <div className="mt-2 text-2xl font-bold tracking-tight text-destructive">
                  {report.not_available_count}
                </div>
                <span className="mt-1 text-[11px] text-muted-foreground">
                  Blocking upgrade to {effectiveTargetVersion}
                </span>
              </button>

              {/* Untracked */}
              <button
                type="button"
                onClick={() =>
                  setFilterStatus((prev) =>
                    prev === 'untracked' ? 'all' : 'untracked',
                  )
                }
                className={`flex flex-col items-start p-4 rounded-xl border text-left transition-colors ${
                  filterStatus === 'untracked'
                    ? 'border-slate-500 bg-slate-500/10 '
                    : 'border-border/70 bg-card hover:border-border hover:bg-secondary/30'
                }`}
              >
                <div className="flex items-center justify-between w-full">
                  <span className="text-xs font-medium text-muted-foreground">
                    Untracked / Custom
                  </span>
                  <span className="h-2 w-2 rounded-full bg-muted-foreground" />
                </div>
                <div className="mt-2 text-2xl font-bold tracking-tight text-foreground">
                  {report.untracked_count}
                </div>
                <span className="mt-1 text-[11px] text-muted-foreground">
                  Private or custom builds
                </span>
              </button>
            </div>

            {/* Readiness Progress Bar */}
            <div className="rounded-xl border border-border/80 bg-card p-4 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-foreground">
                  Version Upgrade Readiness Score
                </span>
                <span className="font-mono font-bold text-primary">
                  {readinessPercent}% ({report.compatible_count}/{report.total_mods} mods ready)
                </span>
              </div>
              <div className="h-2.5 w-full overflow-hidden rounded-full bg-secondary">
                <div
                  className={`h-full transition-colors duration-500 ${
                    readinessPercent === 100
                      ? 'bg-emerald-500'
                      : readinessPercent >= 75
                      ? 'bg-amber-500'
                      : 'bg-primary'
                  }`}
                  style={{ width: `${readinessPercent}%` }}
                />
              </div>
            </div>

            {server.backup_requires_stop && <BackupDowntimeNotice />}
            {/* Action Bar / Utility Toolbar */}
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 pt-2">
              {/* Filter tabs */}
              <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0">
                <button aria-pressed={filterStatus === 'all'}
                  type="button"
                  onClick={() => setFilterStatus('all')}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                    filterStatus === 'all'
                      ? 'bg-primary text-primary-foreground '
                      : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground'
                  }`}
                >
                  All ({report.total_mods})
                </button>
                <button aria-pressed={filterStatus === 'update_available'}
                  type="button"
                  onClick={() => setFilterStatus('update_available')}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                    filterStatus === 'update_available'
                      ? 'bg-primary text-primary-foreground '
                      : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground'
                  }`}
                >
                  Updates ({report.update_count})
                </button>
                <button aria-pressed={filterStatus === 'not_available'}
                  type="button"
                  onClick={() => setFilterStatus('not_available')}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                    filterStatus === 'not_available'
                      ? 'bg-destructive text-destructive-foreground '
                      : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground'
                  }`}
                >
                  Missing ({report.not_available_count})
                </button>
                <button aria-pressed={filterStatus === 'already_compatible'}
                  type="button"
                  onClick={() => setFilterStatus('already_compatible')}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                    filterStatus === 'already_compatible'
                      ? 'bg-primary text-primary-foreground '
                      : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground'
                  }`}
                >
                  Compatible ({report.compatible_count - report.update_count})
                </button>
              </div>

              {/* Utility actions */}
              <div className="flex items-center gap-2 flex-wrap">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void handleCreateBackup()}
                  disabled={creatingBackup || !canBackup}
                  aria-describedby={canBackup ? undefined : 'backup-unavailable'}
                  className="h-8 gap-1.5 text-xs"
                  title="Create a safety backup before applying updates"
                >
                  {creatingBackup ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" />
                  )}
                  <span>{creatingBackup ? 'Backing up...' : 'Create Backup'}</span>
                </Button>

                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleCopyReport}
                  className="h-8 gap-1.5 text-xs"
                  title="Copy formatted markdown report to clipboard"
                >
                  {copiedReport ? (
                    <Check className="h-3.5 w-3.5 text-emerald-500" />
                  ) : (
                    <Copy className="h-3.5 w-3.5 text-muted-foreground" />
                  )}
                  <span>{copiedReport ? 'Copied!' : 'Copy Report'}</span>
                </Button>

                {onNavigateToSettings && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={onNavigateToSettings}
                    className="h-8 gap-1 text-xs text-muted-foreground hover:text-foreground"
                  >
                    <ServerIcon className="h-3.5 w-3.5" />
                    <span>Server Settings</span>
                  </Button>
                )}
              </div>
            </div>

            {/* Search Input */}
            <div className="relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
              <Input
                placeholder="Filter mods by name..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-9 h-8 text-xs max-w-sm"
              />
            </div>

            {/* Mod List */}
            <div className="space-y-2.5">
              {filteredMods.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border/80 p-8 text-center text-muted-foreground">
                  <p className="text-sm font-medium">No mods match the selected filter.</p>
                </div>
              ) : (
                filteredMods.map((item) => {
                  const originalMod = installedMods.find(
                    (m) => m.name === item.mod_name || m.file === item.mod_file,
                  );

                  return (
                    <div
                      key={item.mod_name}
                      className={`flex flex-col md:flex-row md:items-center md:justify-between gap-3.5 rounded-xl border p-4  transition-colors ${
                        item.status === 'update_available'
                          ? 'border-amber-500/40 bg-card hover:border-amber-500/70 '
                          : item.status === 'not_available'
                          ? 'border-destructive/30 bg-card hover:border-destructive/60'
                          : item.status === 'already_compatible'
                          ? 'border-emerald-500/30 bg-card/60 hover:border-emerald-500/50'
                          : 'border-border/70 bg-card'
                      }`}
                    >
                      {/* Left: Info & Versions */}
                      <div className="min-w-0 space-y-2 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-bold text-foreground text-sm">
                            {item.title || item.mod_name}
                          </span>

                          {/* Status Badge */}
                          {item.status === 'update_available' && (
                            <Badge
                              variant="secondary"
                              className="border border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[11px] px-2 py-0 font-semibold"
                            >
                              Update Ready
                            </Badge>
                          )}
                          {item.status === 'already_compatible' && (
                            <Badge
                              variant="secondary"
                              className="border border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[11px] px-2 py-0 font-semibold"
                            >
                              Already Compatible
                            </Badge>
                          )}
                          {item.status === 'not_available' && (
                            <Badge
                              variant="secondary"
                              className="border border-destructive/40 bg-destructive/15 text-destructive text-[11px] px-2 py-0 font-semibold"
                            >
                              No {effectiveTargetVersion} Build
                            </Badge>
                          )}
                          {item.status === 'untracked' && (
                            <Badge
                              variant="outline"
                              className="text-[11px] px-2 py-0 text-muted-foreground"
                            >
                              Untracked / Private
                            </Badge>
                          )}

                          {item.provider && (
                            <Badge
                              variant="outline"
                              className="text-[11px] px-1.5 py-0 uppercase font-mono text-muted-foreground"
                            >
                              {item.provider}
                            </Badge>
                          )}

                          {item.release_type && (
                            <Badge
                              variant="secondary"
                              className="text-[11px] px-1.5 py-0 uppercase"
                            >
                              {item.release_type}
                            </Badge>
                          )}
                        </div>

                        {/* Version Comparison Bar */}
                        <div className="flex items-center gap-2 text-xs flex-wrap rounded-lg bg-secondary/30 px-3 py-1.5 border border-border/50">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="text-muted-foreground font-medium shrink-0">
                              Current:
                            </span>
                            <span
                              className="font-mono text-muted-foreground truncate max-w-[200px]"
                              title={item.mod_file}
                            >
                              {item.mod_file}
                            </span>
                            {item.current_version && (
                              <Badge variant="outline" className="text-[11px] px-1 py-0">
                                {item.current_version}
                              </Badge>
                            )}
                          </div>

                          <ArrowRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />

                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="text-muted-foreground font-medium shrink-0">
                              Target:
                            </span>
                            {item.status === 'update_available' ? (
                              <>
                                <span
                                  className="font-mono font-semibold text-emerald-600 dark:text-emerald-400 truncate max-w-[240px]"
                                  title={item.compatible_jar}
                                >
                                  {item.compatible_jar}
                                </span>
                                <Badge
                                  variant="outline"
                                  className="border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 text-[11px] px-1 py-0 shrink-0 font-mono"
                                >
                                  {item.compatible_version}
                                </Badge>
                              </>
                            ) : item.status === 'already_compatible' ? (
                              <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                                Compatible with MC {effectiveTargetVersion}
                              </span>
                            ) : item.status === 'not_available' ? (
                              <span className="text-destructive font-medium">
                                No release for MC {effectiveTargetVersion}
                              </span>
                            ) : (
                              <span className="text-muted-foreground">
                                Manual verification needed
                              </span>
                            )}
                          </div>
                        </div>

                        {/* Release date or changelog snippet */}
                        {item.release_date && (
                          <div className="text-[11px] text-muted-foreground">
                            Published:{' '}
                            {new Date(item.release_date).toLocaleDateString(undefined, {
                              year: 'numeric',
                              month: 'short',
                              day: 'numeric',
                            })}
                          </div>
                        )}
                      </div>

                      {/* Right: Actions */}
                      <div className="flex items-center gap-2 shrink-0 self-end md:self-center">
                        {item.status === 'update_available' && (
                          <Button
                            size="sm"
                            onClick={() => void handleUpdateSingleMod(item)}
                            className="h-8 gap-1.5 text-xs bg-primary hover:bg-primary/90 text-primary-foreground font-semibold "
                          >
                            <DownloadCloud className="h-3.5 w-3.5" />
                            <span>Update Jar</span>
                          </Button>
                        )}

                        {/* Pick Jar / View Releases */}
                        {originalMod && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              const updateInfo: ModUpdateInfo | undefined =
                                item.status === 'update_available'
                                  ? {
                                      modName: item.mod_name,
                                      modFile: item.mod_file,
                                      provider: item.provider || 'modrinth',
                                      projectId: item.project_id,
                                      projectSlug: item.project_slug,
                                      title: item.title,
                                      currentVersion: item.current_version,
                                      latestVersion: item.compatible_version || '',
                                      latestJar: item.compatible_jar || '',
                                      latestDownloadUrl: item.download_url,
                                      latestReleaseType: item.release_type,
                                    }
                                  : undefined;
                              setPickerMod({ mod: originalMod, updateInfo });
                            }}
                            className="h-8 text-xs"
                            title="View all available jar versions"
                          >
                            <span>Pick Jar...</span>
                          </Button>
                        )}

                        {/* External Project Link */}
                        {item.provider === 'modrinth' && (item.project_slug || item.project_id) && (
                          <a
                            href={`https://modrinth.com/mod/${encodeURIComponent(item.project_slug || item.project_id || '')}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="flex h-8 w-8 items-center justify-center rounded-lg border border-border/80 text-muted-foreground hover:text-foreground hover:bg-secondary/60 transition-colors"
                            title="Open Modrinth project page"
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                          </a>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* Empty state when no report has loaded yet */}
        {!report && !scanning && !updatingBatch && !upgradingAll && !upgradingServerJar && (
          <div className="rounded-2xl border border-dashed border-border/80 bg-card/50 p-10 sm:p-12 text-center space-y-4">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-primary/10 text-primary">
              <Sparkles className="h-6 w-6" />
            </div>
            <div className="space-y-1.5 max-w-md mx-auto">
              <h3 className="text-base font-semibold text-foreground">
                Ready to check version compatibility?
              </h3>
              <p className="text-xs text-muted-foreground">
                Select your target Minecraft version above and click &quot;Check Compatibility&quot; to scan all {installedMods.length} installed{' '}
                {server.server_type === 'paper' ? 'plugins' : 'mods'}.
              </p>
            </div>
            <Button
              size="sm"
              onClick={() => void scanCompatibility(true)}
              disabled={!effectiveTargetVersion}
              className="gap-1.5 text-xs font-semibold "
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>Check Compatibility Now</span>
            </Button>
          </div>
        )}
      </div>

      {/* Mod Jar Picker Dialog for manually choosing builds */}
      {pickerMod && (
        <ModJarPickerDialog
          server={server}
          mod={pickerMod.mod}
          updateInfo={pickerMod.updateInfo}
          targetVersion={effectiveTargetVersion}
          isOpen={true}
          onClose={() => setPickerMod(null)}
          onUpdated={async () => {
            setPickerMod(null);
            await scanCompatibility(true, true);
          }}
        />
      )}
    </>
  );
}
