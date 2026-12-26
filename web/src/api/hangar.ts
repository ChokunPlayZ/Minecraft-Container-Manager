import { rememberArtifactHashes } from './artifact-hashes';
import type {
  HangarPlatformDownload,
  HangarProject,
  HangarSearchResult,
  HangarVersion,
  HangarVersionsResult,
  Mod,
  Server,
  ServerType,
} from './types';
import { extractModId } from './modrinth';
import { rateLimitedFetchJson } from './rate-limited-fetch';

export const HANGAR_API_BASE = 'https://hangar.papermc.io/api/v1';

export const HANGAR_CATEGORIES = [
  { id: 'all', label: 'All' },
  { id: 'admin_tools', label: 'Administration' },
  { id: 'gameplay', label: 'Gameplay' },
  { id: 'protection', label: 'Protection' },
  { id: 'economy', label: 'Economy' },
  { id: 'chat', label: 'Chat' },
  { id: 'world_management', label: 'World Management' },
  { id: 'dev_tools', label: 'Developer Tools' },
  { id: 'games', label: 'Minigames' },
  { id: 'role_play', label: 'Roleplay' },
  { id: 'misc', label: 'Miscellaneous' },
];

export const HANGAR_SORT_OPTIONS: {
  id: '-downloads' | '-stars' | '-views' | '-updated' | '-newest';
  label: string;
}[] = [
  { id: '-downloads', label: 'Most Downloaded' },
  { id: '-stars', label: 'Most Stars' },
  { id: '-views', label: 'Most Views' },
  { id: '-updated', label: 'Recently Updated' },
  { id: '-newest', label: 'Newest' },
];

export type HangarPlatform = 'PAPER' | 'VELOCITY' | 'WATERFALL';

export const HANGAR_PLATFORM_LABELS: Record<HangarPlatform, string> = {
  PAPER: 'Paper',
  VELOCITY: 'Velocity',
  WATERFALL: 'Waterfall',
};

/** The Hangar platform whose jars a server can load. BungeeCord runs Waterfall plugins. */
export function getHangarPlatform(serverType: ServerType): HangarPlatform {
  if (serverType === 'velocity') return 'VELOCITY';
  if (serverType === 'waterfall' || serverType === 'bungeecord') return 'WATERFALL';
  return 'PAPER';
}

function supportsVersion(platform: HangarPlatform, supported: string[] | undefined, serverVersion?: string): boolean {
  const wanted = serverVersion?.trim();
  if (!wanted || !supported?.length) return true;
  if (supported.includes(wanted)) return true;
  if (platform === 'PAPER') return false;
  // A proxy has its own version numbers: Velocity reports "3.4.0-SNAPSHOT" where Hangar
  // lists "3.4", and BungeeCord reports "latest", which there is nothing to compare with.
  const numbered = /^(\d+\.\d+)(\.\d+)?/.exec(wanted);
  if (!numbered) return true;
  return supported.includes(numbered[0]) || supported.includes(numbered[1]);
}

/** The download of a release for this server, or undefined when it has no compatible one. */
export function getHangarDownload(
  version: HangarVersion,
  server: Pick<Server, 'server_type' | 'version'>,
): HangarPlatformDownload | undefined {
  const platform = getHangarPlatform(server.server_type);
  if (!supportsVersion(platform, version.platformDependencies?.[platform], server.version)) return undefined;
  return version.downloads?.[platform];
}

export interface HangarSearchParams {
  query?: string;
  category?: string;
  sort?: '-downloads' | '-stars' | '-views' | '-updated' | '-newest';
  platform?: string;
  limit?: number;
  offset?: number;
}

/**
 * Searches Hangar projects matching given filters.
 */
export async function searchHangar(
  params: HangarSearchParams,
  signal?: AbortSignal,
): Promise<HangarSearchResult> {
  const {
    query = '',
    category,
    sort = '-downloads',
    platform = 'PAPER',
    limit = 20,
    offset = 0,
  } = params;

  const searchParams = new URLSearchParams();
  if (query.trim()) {
    searchParams.set('q', query.trim());
  }
  if (category && category !== 'all') {
    searchParams.set('category', category);
  }
  if (sort) {
    searchParams.set('sort', sort);
  }
  if (platform) {
    searchParams.set('platform', platform);
  }
  searchParams.set('limit', String(limit));
  searchParams.set('offset', String(offset));

  const url = `${HANGAR_API_BASE}/projects?${searchParams.toString()}`;
  return rateLimitedFetchJson<HangarSearchResult>(
    url,
    {
      headers: {
        Accept: 'application/json',
      },
    },
    {
      cacheTtlMs: 120000, // 2 minutes
      signal,
    },
  );
}

/**
 * Retrieves release versions for a Hangar project.
 */
export async function getHangarVersions(
  projectSlug: string,
  options?: {
    limit?: number;
    offset?: number;
    allPages?: boolean;
    stopWhen?: (build: HangarVersion) => boolean;
  },
  signal?: AbortSignal,
): Promise<HangarVersion[]> {
  const searchParams = new URLSearchParams();
  searchParams.set('limit', String(options?.limit ?? 25));
  if (options?.offset) {
    searchParams.set('offset', String(options.offset));
  }

  const versions: HangarVersion[] = [];
  let offset = options?.offset ?? 0;
  for (;;) {
    const url = `${HANGAR_API_BASE}/projects/${encodeURIComponent(projectSlug)}/versions?${searchParams}`;
    const page = await rateLimitedFetchJson<HangarVersionsResult>(
      url, { headers: { Accept: 'application/json' } }, { cacheTtlMs: 300000, signal },
    );
    versions.push(...(page.result ?? []));
    offset += page.result?.length ?? 0;
    if (options?.stopWhen && (page.result ?? []).some(options.stopWhen)) break;
    if (!options?.allPages || !page.result?.length || offset >= (page.pagination?.count ?? 0)) break;
    searchParams.set('offset', String(offset));
  }
 for(const version of versions)for(const download of Object.values(version.downloads??{}))rememberArtifactHashes(download.downloadUrl,{sha256:download.fileInfo?.sha256Hash});
 return versions;
}

/**
 * Retrieves full details for a Hangar project.
 */
export async function getHangarProject(
  projectSlug: string,
  signal?: AbortSignal,
): Promise<HangarProject> {
  const url = `${HANGAR_API_BASE}/projects/${encodeURIComponent(projectSlug)}`;
  return rateLimitedFetchJson<HangarProject>(
    url,
    {
      headers: {
        Accept: 'application/json',
      },
    },
    {
      cacheTtlMs: 300000, // 5 minutes
      signal,
    },
  );
}

/**
 * Checks if a Hangar project matches any installed mod/plugin.
 */
export function findInstalledHangarProject(
  project: Pick<HangarProject, 'name' | 'namespace'>,
  installedMods: Mod[],
): Mod | undefined {
  const targetSlug = project.namespace.slug.toLowerCase().trim().replace(/_/g, '-');
  const targetName = project.name.toLowerCase().trim().replace(/[\s_]+/g, '-');

  // 1. Exact catalog project match
  for (const m of installedMods) {
    if (m.project_slug && m.project_slug.toLowerCase().replace(/_/g, '-') === targetSlug) {
      return m;
    }
  }

  // 2. Canonical mod identifier from jar manifest
  for (const m of installedMods) {
    if (m.mod_id) {
      const cleanModId = m.mod_id.toLowerCase().trim().replace(/_/g, '-');
      if (cleanModId === targetSlug || cleanModId === targetName) {
        return m;
      }
      if (m.title) {
        const cleanModTitle = m.title.toLowerCase().trim().replace(/[\s_]+/g, '-');
        if (cleanModTitle === targetSlug || cleanModTitle === targetName) {
          return m;
        }
      }
      continue;
    }

    // 3. Exact match on raw filename or name
    const rawFile = m.file.replace(/\.jar(\.disabled)?$/i, '').toLowerCase();
    const rawName = m.name.toLowerCase();
    if (rawFile === targetSlug || rawName === targetSlug) {
      return m;
    }
    if (rawFile === targetName || rawName === targetName) {
      if (targetName === targetSlug || targetName.includes('-')) {
        return m;
      }
    }

    // 4. Filename mod identifier
    const fileModId = extractModId(m.file).replace(/_/g, '-');
    const nameModId = extractModId(m.name).replace(/_/g, '-');

    if (fileModId === targetSlug || nameModId === targetSlug) {
      return m;
    }

    if (targetName === targetSlug && fileModId === targetName) {
      return m;
    }
  }

  return undefined;
}

export function isHangarProjectInstalled(
  project: Pick<HangarProject, 'name' | 'namespace'>,
  installedMods: Mod[],
): boolean {
  return findInstalledHangarProject(project, installedMods) !== undefined;
}

export function isHangarVersionInstalled(
  version: HangarVersion,
  installedMods: Mod[],
  platform: HangarPlatform = 'PAPER',
): boolean {
  const download = version.downloads?.[platform];
  const filename = download?.fileInfo?.name?.toLowerCase();
  if (!filename) return false;

  return installedMods.some((m) => {
    const fn = m.file.toLowerCase();
    return fn === filename || fn === `${filename}.disabled` || filename === `${fn}.disabled`;
  });
}
