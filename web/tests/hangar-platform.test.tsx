import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/api/client';
import { getHangarDownload, getHangarPlatform, isHangarVersionInstalled } from '../src/api/hangar';
import { fetchModAvailableJars } from '../src/api/mod-updates';
import { clearRateLimitCache } from '../src/api/rate-limited-fetch';
import type { HangarVersion, Mod, Server } from '../src/api/types';
import { HangarBrowser } from '../src/components/hangar-browser';
import { renderWithAdmin as render } from '../src/test/auth';
import { catalogTarget, emptyCatalog, jsonResponse } from './catalog-fixtures';
import { testServer } from './catalog-browser-fixtures';

const velocity: Server = { ...testServer, server_type: 'velocity', version: '3.4.0-SNAPSHOT' };

const download = (platform: string) => ({
  fileInfo: { name: `Chunky-${platform}.jar`, sizeBytes: 1, sha256Hash: 'hash' },
  downloadUrl: `https://hangarcdn.papermc.io/${platform}.jar`,
});

const release = (platforms: Record<string, string[]>): HangarVersion => ({
  id: 1,
  projectId: 101,
  name: '1.0',
  visibility: 'public',
  stats: { totalDownloads: 1, platformDownloads: {} },
  author: 'a',
  channel: { name: 'Release', color: '#000' },
  downloads: Object.fromEntries(Object.keys(platforms).map((platform) => [platform, download(platform)])),
  platformDependencies: platforms,
  createdAt: '2026-01-01T00:00:00Z',
});

const both = release({ PAPER: ['1.21.1'], VELOCITY: ['3.4'], WATERFALL: ['1.21'] });

describe('Hangar platforms', () => {
  beforeEach(() => {
    clearRateLimitCache();
    document.cookie = 'mcm_csrf=test-csrf; path=/';
  });

  afterEach(() => vi.restoreAllMocks());

  it('maps server types and never offers another platform', () => {
    expect(getHangarPlatform('velocity')).toBe('VELOCITY');
    expect(getHangarPlatform('bungeecord')).toBe('WATERFALL');
    expect(getHangarPlatform('waterfall')).toBe('WATERFALL');
    expect(getHangarPlatform('purpur')).toBe('PAPER');

    expect(getHangarDownload(both, velocity)?.fileInfo?.name).toBe('Chunky-VELOCITY.jar');
    // BungeeCord has no version number to compare against.
    expect(getHangarDownload(both, { server_type: 'bungeecord', version: 'latest' })?.fileInfo?.name).toBe('Chunky-WATERFALL.jar');
    expect(getHangarDownload(both, { server_type: 'velocity', version: '3.5.0-SNAPSHOT' })).toBeUndefined();
    expect(getHangarDownload(release({ PAPER: ['1.21.1'] }), velocity)).toBeUndefined();
    expect(getHangarDownload(release({ VELOCITY: ['3.4.0-SNAPSHOT'] }), velocity)?.fileInfo?.name).toBe('Chunky-VELOCITY.jar');

    const paperJar: Mod[] = [{ name: 'Chunky', file: 'Chunky-PAPER.jar', enabled: true }];
    expect(isHangarVersionInstalled(release({ PAPER: [] }), paperJar, 'VELOCITY')).toBe(false);
    expect(isHangarVersionInstalled(both, paperJar, 'PAPER')).toBe(true);
  });

  it('lists only the proxy jar in the jar picker', async () => {
    vi.spyOn(global, 'fetch').mockImplementation(async () =>
      jsonResponse({ pagination: { count: 2 }, result: [both, release({ PAPER: ['1.21.1'] })] }),
    );
    const jars = await fetchModAvailableJars(
      { name: 'Chunky', file: 'Chunky.jar', enabled: true, provider: 'hangar', project_slug: 'Chunky' },
      undefined,
      velocity,
    );
    expect(jars.map((jar) => jar.filename)).toEqual(['Chunky-VELOCITY.jar']);
  });

  it('asks CurseForge for builds of the server mod loader', async () => {
    const fetchSpy = vi.spyOn(global, 'fetch').mockImplementation(async () => jsonResponse({ data: [] }));
    await fetchModAvailableJars(
      { name: 'Mod', file: 'mod.jar', enabled: true, provider: 'curseforge', project_id: '7' },
      undefined,
      { ...testServer, server_type: 'fabric' },
    );
    expect(catalogTarget(fetchSpy.mock.calls[0][0])).toContain('modLoaderType=4');
  });

  it('searches and installs for Velocity', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const target = catalogTarget(input);
      if (target.includes('/versions')) return jsonResponse({ pagination: { count: 1 }, result: [both] });
      if (target.includes('/projects')) {
        return jsonResponse({
          pagination: { count: 1, limit: 20, offset: 0 },
          result: [{
            id: 101, name: 'Chunky', namespace: { owner: 'pop4959', slug: 'Chunky' },
            stats: { downloads: 1, stars: 1 }, category: 'misc', description: 'Chunks',
          }],
        });
      }
      return emptyCatalog(input);
    });
    const install = vi.spyOn(api, 'downloadMod').mockResolvedValue({ name: 'Chunky', file: 'Chunky-VELOCITY.jar', enabled: true });

    render(<HangarBrowser server={velocity} installedMods={[]} onModInstalled={() => {}} />);
    await user.click(await screen.findByRole('button', { name: /Install Latest/ }));

    await waitFor(() => expect(install).toHaveBeenCalled());
    expect(install.mock.calls[0][2]).toBe('Chunky-VELOCITY.jar');
    expect(fetchSpy.mock.calls.some(([input]) => catalogTarget(input).includes('platform=VELOCITY'))).toBe(true);
  });
});
