import { usePermissions } from '../lib/auth';
import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError } from '../api/client';
import type { ExtraPort, JavaRelease, Server } from '../api/types';
import { Button } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Select } from './ui/select';
import { Plus, Trash2, Globe, AlertTriangle, RotateCcw } from 'lucide-react';
import { ServerDNSCard } from './server-dns-card';

type SettingsTab = 'general' | 'advanced' | 'dns';

function genId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Fallback for non-secure contexts (e.g. plain HTTP on a LAN address)
  // where crypto.randomUUID is not available.
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// The protocol the primary game port is published on (mirrors the backend).
function primaryProtocol(serverType: string | undefined): 'tcp' | 'udp' {
  return serverType === 'geysermc' ? 'udp' : 'tcp';
}

// TCP and UDP are separate host port spaces, so conflicts are per port/protocol.
function portKey(port: number, protocol: string | undefined): string {
  return `${port}/${protocol === 'udp' ? 'udp' : 'tcp'}`;
}

// The server values that the form edits.
function formValues(server: Server) {
  return {
    name: server.name,
    ramMb: server.ram_mb,
    hostPort: server.host_port,
    javaVersion: server.java_version ?? 21,
    cpuLimit: server.cpu_limit ?? 0,
    memoryLimitMb: server.memory_limit_mb ?? 0,
    extraPorts: server.extra_ports ?? [],
  };
}
type FormValues = ReturnType<typeof formValues>;

// Takes the next value of every field the user has not changed since base.
function mergeValues(form: FormValues, base: FormValues, next: FormValues): FormValues {
  const merged = { ...form };
  const take = <K extends keyof FormValues>(key: K) => {
    if (JSON.stringify(form[key]) === JSON.stringify(base[key])) merged[key] = next[key];
  };
  (Object.keys(merged) as (keyof FormValues)[]).forEach(take);
  return merged;
}

export function ServerSettings({
  server,
  onSaved,
  onRebuild,
  onDnsChanged,
}: {
  server: Server;
  onSaved: (s: Server) => void;
  onRebuild?: () => void;
  onDnsChanged?: (joinAddress: string) => void;
}) {
  const can = usePermissions();
  const incoming = formValues(server);
  const [base, setBase] = useState(incoming);
  const [form, setForm] = useState(incoming);
  const { name, ramMb, hostPort, javaVersion, cpuLimit, memoryLimitMb, extraPorts } = form;
  const setField = <K extends keyof FormValues>(key: K, value: FormValues[K]) =>
    setForm((current) => ({ ...current, [key]: value }));
  const setExtraPorts = (update: (ports: ExtraPort[]) => ExtraPort[]) =>
    setForm((current) => ({ ...current, extraPorts: update(current.extraPorts) }));
  const [javaReleases, setJavaReleases] = useState<JavaRelease[]>([
    { version: 25, is_lts: true, name: 'Java 25 (LTS)' },
    { version: 24, is_lts: false, name: 'Java 24' },
    { version: 21, is_lts: true, name: 'Java 21 (LTS - Recommended)' },
    { version: 17, is_lts: true, name: 'Java 17 (LTS)' },
    { version: 11, is_lts: true, name: 'Java 11 (LTS)' },
    { version: 8, is_lts: true, name: 'Java 8 (LTS)' },
  ]);
  const [tab, setTab] = useState<SettingsTab>('general');
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [neededRebuild, setNeededRebuild] = useState(server.needs_rebuild);

  // Follow changes made outside this form, keeping what the user has not saved.
  if (JSON.stringify(incoming) !== JSON.stringify(base)) {
    setBase(incoming);
    setForm(mergeValues(form, base, incoming));
  }
  if (server.needs_rebuild !== neededRebuild) {
    setNeededRebuild(server.needs_rebuild);
    // The rebuild makes a "rebuild required" notice out of date.
    if (!server.needs_rebuild) setSavedNotice(null);
  }

  // Keyed by portKey(): TCP and UDP are separate host port spaces.
  const [usedPortDetails, setUsedPortDetails] = useState<
    Record<string, { serverName: string; description: string }>
  >({});

  useEffect(() => {
    let cancelled = false;
    api.javaVersions()
      .then((releases) => {
        if (!cancelled && releases && releases.length > 0) {
          setJavaReleases(releases);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    Promise.all([api.listServers(), api.availablePorts(server.id)])
      .then(([allServers, portsRes]) => {
        if (cancelled) return;
        const detailsMap: Record<string, { serverName: string; description: string }> = {};

        for (const s of allServers) {
          if (s.id === server.id) continue;
          if (s.host_port && s.host_port > 0) {
            detailsMap[portKey(s.host_port, primaryProtocol(s.server_type))] = {
              serverName: s.name,
              description: 'Primary game port',
            };
          }
          if (Array.isArray(s.extra_ports)) {
            for (const ep of s.extra_ports) {
              const key = portKey(ep.host_port, ep.protocol);
              if (ep.host_port && ep.host_port > 0 && !detailsMap[key]) {
                detailsMap[key] = {
                  serverName: s.name,
                  description: ep.description ? `Additional port (${ep.description})` : 'Additional port',
                };
              }
            }
          }
        }

        if (portsRes?.used) {
          for (const u of portsRes.used) {
            if (u.server_id === server.id) continue;
            const key = portKey(u.port, u.protocol);
            if (u.port > 0 && !detailsMap[key]) {
              detailsMap[key] = {
                serverName: u.server_name,
                description: u.description || (u.type === 'extra_port' ? 'Additional port' : 'Primary game port'),
              };
            }
          }
        }

        setUsedPortDetails(detailsMap);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [server.id]);

  const hostProtocol = primaryProtocol(server.server_type);

  function getExtraPortConflict(p: ExtraPort): string | null {
    if (!p.host_port || p.host_port <= 0) return null;
    const key = portKey(p.host_port, p.protocol);
    if (hostPort > 0 && key === portKey(hostPort, hostProtocol)) {
      return `Conflicts with this server's primary game port (${hostPort}/${hostProtocol})`;
    }
    const dup = extraPorts.filter((x) => x.id !== p.id && portKey(x.host_port, x.protocol) === key);
    if (dup.length > 0) {
      return `Duplicate additional host port (${key})`;
    }
    const detail = usedPortDetails[key];
    if (detail) {
      return `Port ${key} is already in use by server "${detail.serverName}" (${detail.description})`;
    }
    return null;
  }

  const hostPortConflict = hostPort > 0 ? usedPortDetails[portKey(hostPort, hostProtocol)] : null;
  const hostPortInternalConflict =
    hostPort > 0 && extraPorts.some((p) => portKey(p.host_port, p.protocol) === portKey(hostPort, hostProtocol));

  function newPort(): ExtraPort {
    return {
      id: genId(),
      description: '',
      host_port: 0,
      container_port: 0,
      protocol: 'tcp',
    };
  }

  function updatePort(id: string, patch: Partial<ExtraPort>) {
    setExtraPorts((cur) => cur.map((p) => (p.id === id ? { ...p, ...patch } : p)));
  }

  function removePort(id: string) {
    setExtraPorts((cur) => cur.filter((p) => p.id !== id));
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (hostPortConflict) {
      setError(`Port ${hostPort} is already in use by server "${hostPortConflict.serverName}" (${hostPortConflict.description})`);
      return;
    }
    if (hostPortInternalConflict) {
      setError(`Port ${hostPort} conflicts with one of this server's additional ports`);
      return;
    }
    for (const ep of extraPorts) {
      const epConflict = getExtraPortConflict(ep);
      if (epConflict) {
        setError(epConflict);
        return;
      }
    }
    setBusy(true);
    setError(null);
    setSavedNotice(null);
    const submitted = form;
    try {
      const updated = await api.updateServer(server.id, {
        name: name.trim(),
        ram_mb: ramMb,
        host_port: hostPort,
        java_version: javaVersion,
        cpu_limit: cpuLimit,
        memory_limit_mb: memoryLimitMb,
        extra_ports: extraPorts,
      });
      if (updated.needs_rebuild) {
        setSavedNotice('Settings saved. Container rebuild required for memory and container settings to take effect.');
      } else {
        setSavedNotice('Settings saved successfully.');
      }
      // Show what was stored (such as a trimmed name), except in fields edited since.
      setForm((current) => mergeValues(current, submitted, formValues(updated)));
      onSaved(updated);
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : 'Failed to save settings');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Settings</CardTitle>
        <CardDescription>
          {tab === 'dns'
            ? 'Configure SRV records and domain routing.'
            : 'Update the server name, resources, backups, and published ports.'}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="space-y-4">
          <div className="flex items-center gap-1 border-b">
            <button aria-pressed={tab === 'general'}
              type="button"
              onClick={() => setTab('general')}
              className={
                tab === 'general'
                  ? 'inline-flex items-center border-b-2 border-primary px-3 py-2 text-sm font-medium text-foreground'
                  : 'inline-flex items-center border-b-2 border-transparent px-3 py-2 text-sm text-muted-foreground hover:text-foreground'
              }
            >
              General
            </button>
            <button aria-pressed={tab === 'advanced'}
              type="button"
              onClick={() => setTab('advanced')}
              className={
                tab === 'advanced'
                  ? 'inline-flex items-center border-b-2 border-primary px-3 py-2 text-sm font-medium text-foreground'
                  : 'inline-flex items-center border-b-2 border-transparent px-3 py-2 text-sm text-muted-foreground hover:text-foreground'
              }
            >
              Advanced
            </button>
            <button aria-pressed={tab === 'dns'}
              type="button"
              onClick={() => setTab('dns')}
              className={
                tab === 'dns'
                  ? 'inline-flex items-center border-b-2 border-primary px-3 py-2 text-sm font-medium text-foreground'
                  : 'inline-flex items-center border-b-2 border-transparent px-3 py-2 text-sm text-muted-foreground hover:text-foreground'
              }
            >
              <Globe className="h-3.5 w-3.5 mr-1.5" />
              DNS / Routing
            </button>
          </div>

          {tab === 'dns' ? (
            can('dns.read', server.id) && <ServerDNSCard server={server} onDnsChanged={onDnsChanged} bare={true} />
          ) : (
            <form onSubmit={onSubmit} className="space-y-4">
              {server.needs_rebuild && (
                <div
                  data-testid="settings-rebuild-alert"
                  className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-950/30 dark:text-amber-200 "
                >
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400 mt-0.5" />
                    <div className="space-y-0.5">
                      <p className="font-semibold">Container Rebuild Required</p>
                      <p>
                        Memory or container settings have changed. The container must be rebuilt to apply these settings.
                      </p>
                      {server.rebuild_reasons && server.rebuild_reasons.length > 0 && (
                        <ul className="list-disc pl-4 space-y-0.5 mt-1 text-amber-800/80 dark:text-amber-300/80">
                          {server.rebuild_reasons.map((r, i) => (
                            <li key={i}>{r}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>
                  {onRebuild && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!can('servers.rebuild', server.id)} onClick={onRebuild}
                      className="shrink-0 gap-1.5 border-amber-500/40 bg-amber-500/20 text-amber-900 hover:bg-amber-500/30 dark:border-amber-400/40 dark:bg-amber-500/20 dark:text-amber-100"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>Rebuild container</span>
                    </Button>
                  )}
                </div>
              )}

          {tab === 'general' ? (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="edit-name">Name</Label>
                <Input id="edit-name" required value={name} onChange={(e) => setField('name', e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="edit-ram">RAM (MB)</Label>
                <Input
                  id="edit-ram"
                  type="number"
                  min={512}
                  step={256}
                  value={ramMb}
                  onChange={(e) => setField('ramMb', Number(e.target.value))}
                />
                <p className="text-xs text-muted-foreground">
                  Changes take effect after rebuilding the container.
                </p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="edit-java">Java Runtime Version</Label>
                <Select
                  id="edit-java"
                  value={String(javaVersion)}
                  onValueChange={(selectedValue) => setField('javaVersion', parseInt(selectedValue, 10))}
                >
                  {javaReleases.map((jr) => (
                    <option key={jr.version} value={jr.version}>
                      {jr.name}
                    </option>
                  ))}
                </Select>
                <p className="text-xs text-muted-foreground">
                  Changes take effect after rebuilding the container.
                </p>
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <Label htmlFor="edit-port">Game port (host)</Label>
                  <label className="flex items-center gap-1.5 cursor-pointer text-xs text-muted-foreground hover:text-foreground">
                    <input
                      type="checkbox"
                      checked={hostPort === 0}
                      onChange={(e) => setField('hostPort', e.target.checked ? 0 : 25565)}
                      className="rounded border-border text-primary focus:ring-primary h-3.5 w-3.5"
                    />
                    <span>Behind Proxy (Port 0)</span>
                  </label>
                </div>
                {hostPort === 0 ? (
                  <div className="flex h-9 items-center justify-between px-3 rounded-lg border border-border bg-muted/40 text-xs font-mono text-muted-foreground">
                    <span>Internal Network: mcm-{server.id}</span>
                    <span className="text-[11px] text-primary font-sans font-medium">No host port</span>
                  </div>
                ) : (
                  <Input
                    id="edit-port"
                    type="number"
                    min={0}
                    max={65535}
                    value={hostPort}
                    onChange={(e) => setField('hostPort', Number(e.target.value))}
                  />
                )}
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>
                    {hostPort === 0
                      ? 'Accessible to proxies on the panel network via "mcm-:id".'
                      : 'Changes take effect after rebuilding the container.'}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      const cPort =
                        server.server_type === 'geysermc'
                          ? 19132
                          : server.server_type === 'velocity' ||
                              server.server_type === 'waterfall' ||
                              server.server_type === 'bungeecord'
                            ? 25577
                            : 25565;
                      void navigator.clipboard.writeText(`mcm-${server.id}:${cPort}`);
                    }}
                    className="text-primary hover:underline text-[11px] font-mono cursor-pointer"
                  >
                    Copy container address
                  </button>
                </div>
                {hostPortConflict && (
                  <div
                    data-testid="host-port-conflict-alert"
                    className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-950/30 dark:text-amber-200"
                  >
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                    <span>
                      Port {hostPort} is already in use by server &quot;{hostPortConflict.serverName}&quot; ({hostPortConflict.description}).
                    </span>
                  </div>
                )}
                {hostPortInternalConflict && (
                  <div
                    data-testid="host-port-internal-conflict-alert"
                    className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-950/30 dark:text-amber-200"
                  >
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                    <span>
                      Port {hostPort} conflicts with one of this server&apos;s additional ports.
                    </span>
                  </div>
                )}
              </div>
              <fieldset className="space-y-3">
                <legend className="text-sm font-medium">Additional ports</legend>
                <p className="text-xs text-muted-foreground">
                  Publish extra container ports to the host (e.g. a WebUI over TCP or
                  a Bedrock/Geyser adapter over UDP).
                </p>
                {extraPorts.length === 0 && (
                  <p className="text-sm text-muted-foreground">No additional ports configured.</p>
                )}
                {extraPorts.map((p) => {
                  const conflict = getExtraPortConflict(p);
                  return (
                    <div key={p.id} className="space-y-3 rounded-md border p-3">
                      <div className="flex items-start gap-3">
                        <div className="flex-1 space-y-1">
                          <Label className="text-xs" htmlFor={`ep-desc-${p.id}`}>Description</Label>
                          <Input
                            id={`ep-desc-${p.id}`}
                            placeholder="e.g. WebUI"
                            value={p.description}
                            onChange={(e) => updatePort(p.id, { description: e.target.value })}
                          />
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="mt-6 shrink-0"
                          aria-label={`Remove ${p.description || 'extra port'}`}
                          onClick={() => removePort(p.id)}
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </div>
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                        <div className="space-y-1">
                          <Label className="text-xs" htmlFor={`ep-host-${p.id}`}>Host port</Label>
                          <Input
                            id={`ep-host-${p.id}`}
                            type="number"
                            min={1}
                            max={65535}
                            value={p.host_port || ''}
                            onChange={(e) => updatePort(p.id, { host_port: Number(e.target.value) })}
                          />
                        </div>
                        <div className="space-y-1">
                          <Label className="text-xs" htmlFor={`ep-cont-${p.id}`}>Container port</Label>
                          <Input
                            id={`ep-cont-${p.id}`}
                            type="number"
                            min={1}
                            max={65535}
                            value={p.container_port || ''}
                            onChange={(e) => updatePort(p.id, { container_port: Number(e.target.value) })}
                          />
                        </div>
                        <div className="space-y-1">
                          <Label className="text-xs" htmlFor={`ep-proto-${p.id}`}>Protocol</Label>
                          <Select
                            id={`ep-proto-${p.id}`}
                            value={p.protocol}
                            onValueChange={(selectedValue) => updatePort(p.id, { protocol: selectedValue as 'tcp' | 'udp' })}
                          >
                            <option value="tcp">TCP</option>
                            <option value="udp">UDP</option>
                          </Select>
                        </div>
                      </div>
                      {conflict && (
                        <div
                          data-testid={`ep-conflict-${p.id}`}
                          className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-950/30 dark:text-amber-200"
                        >
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                          <span>{conflict}</span>
                        </div>
                      )}
                    </div>
                  );
                })}
                <Button type="button" variant="outline" onClick={() => setExtraPorts((cur) => [...cur, newPort()])}>
                  <Plus className="h-4 w-4" />
                  Add port
                </Button>
              </fieldset>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="edit-cpu-limit">CPU limit (cores)</Label>
                <Input
                  id="edit-cpu-limit"
                  type="number"
                  min={0}
                  step={0.5}
                  value={cpuLimit}
                  onChange={(e) => setField('cpuLimit', Number(e.target.value))}
                />
                <p className="text-xs text-muted-foreground">0 means no CPU quota.</p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="edit-memory-limit">Memory limit (MB)</Label>
                <Input
                  id="edit-memory-limit"
                  type="number"
                  min={0}
                  step={64}
                  value={memoryLimitMb}
                  onChange={(e) => setField('memoryLimitMb', Number(e.target.value))}
                />
                <p className="text-xs text-muted-foreground">0 allows the configured server RAM plus 2 GiB of overhead.</p>
              </div>
            </div>
          )}
          {error && <p className="text-sm text-destructive">{error}</p>}
          {savedNotice && (
            <p className="text-xs text-amber-600 dark:text-amber-400 font-medium">
              {savedNotice}
            </p>
          )}
          <Button type="submit" disabled={busy}>
            {busy ? 'Saving...' : 'Save'}
          </Button>
        </form>
      )}
        </div>
      </CardContent>
    </Card>
  );
}
