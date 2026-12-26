import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ComponentProps, type ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/api/client';
import { findInstalledHangarProject } from '../src/api/hangar';
import { resolveModrinthDependencies } from '../src/api/mod-dependencies';
import { clearRateLimitCache } from '../src/api/rate-limited-fetch';
import type { Mod, ModrinthVersion } from '../src/api/types';
import { CurseForgeBrowser } from '../src/components/curseforge-browser';
import { HangarBrowser } from '../src/components/hangar-browser';
import { ModrinthBrowser } from '../src/components/modrinth-browser';
import { SpigetBrowser } from '../src/components/spiget-browser';
import { renderWithAdmin as render } from '../src/test/auth';
import { catalogTarget, emptyCatalog, jsonResponse } from './catalog-fixtures';
import { testServer } from './catalog-browser-fixtures';

type Browser = ComponentType<Pick<ComponentProps<typeof SpigetBrowser>,
  'server' | 'installedMods' | 'onModInstalled' | 'onModDeleted'>>;

// Stands in for the mods panel, which reloads its list after every change.
function Panel({ Catalog }: { Catalog: Browser }) {
  const [mods, setMods] = useState<Mod[]>([]);
  return (
    <Catalog
      server={testServer}
      installedMods={mods}
      onModInstalled={(mod) => setMods([mod])}
      onModDeleted={() => setMods([])}
    />
  );
}

const jarUrl = 'https://cdn.example.test/Chunky.jar';

function catalog(input: RequestInfo | URL) {
  const url = catalogTarget(input);
  if (url.includes('/v1/settings')) return jsonResponse({ configured: true, source: 'database' });
  if (url.includes('/v1/mods/search')) {
    return jsonResponse({
      data: [{ id: 7, name: 'Chunky', slug: 'chunky', summary: 'Chunks' }],
      pagination: { totalCount: 1 },
    });
  }
  if (url.includes('/v1/mods/7/files')) {
    return jsonResponse({ data: [{ id: 1, fileName: 'Chunky.jar', releaseType: 1, downloadUrl: jarUrl }] });
  }
  if (url.includes('api.modrinth.com') && url.includes('/search')) {
    return jsonResponse({
      hits: [{ project_id: 'p1', slug: 'chunky', title: 'Chunky', categories: [], project_type: 'mod' }],
      total_hits: 1,
    });
  }
  if (url.includes('api.modrinth.com') && url.includes('/version')) {
    return jsonResponse([{ id: 'v1', version_type: 'release', files: [{ filename: 'Chunky.jar', url: jarUrl, primary: true }] }]);
  }
  if (url.includes('hangar.papermc.io') && url.includes('/versions')) {
    return jsonResponse({
      pagination: { count: 1 },
      result: [{
        id: 1, name: '1.0', channel: { name: 'Release' }, platformDependencies: {},
        downloads: { PAPER: { fileInfo: { name: 'Chunky.jar' }, downloadUrl: jarUrl } },
      }],
    });
  }
  if (url.includes('hangar.papermc.io')) {
    return jsonResponse({
      pagination: { count: 1 },
      result: [{
        id: 1, name: 'Chunky', namespace: { owner: 'o', slug: 'Chunky' },
        stats: { downloads: 1, stars: 1 }, category: 'misc', description: 'Chunks',
      }],
    });
  }
  if (url.includes('api.spiget.org') && url.includes('/versions')) return jsonResponse([{ id: 1, name: '1.0' }]);
  if (url.includes('api.spiget.org')) return jsonResponse([{ id: 7, name: 'Chunky', tag: 'Chunks' }]);
  return emptyCatalog(input);
}

describe.each<[string, Browser, RegExp]>([
  ['Modrinth', ModrinthBrowser, /^Install$/],
  ['Hangar', HangarBrowser, /^Install Latest$/],
  ['SpigotMC', SpigetBrowser, /^Install Jar$/],
  ['CurseForge', CurseForgeBrowser, /^Install Latest$/],
])('%s installed state', (_name, Catalog, install) => {
  beforeEach(() => {
    clearRateLimitCache();
    document.cookie = 'mcm_csrf=test-csrf; path=/';
    vi.spyOn(global, 'fetch').mockImplementation(async (input) => catalog(input));
    vi.spyOn(api, 'downloadMod').mockResolvedValue({ name: 'Chunky', file: 'Chunky.jar', enabled: true });
    vi.spyOn(api, 'deleteMod').mockResolvedValue({ ok: true });
  });

  afterEach(() => vi.restoreAllMocks());

  it('shows a mod as installed until it is deleted from its card', async () => {
    const user = userEvent.setup();
    render(<Panel Catalog={Catalog} />);

    await user.click(await screen.findByRole('button', { name: install }));
    await user.click(await screen.findByRole('button', { name: 'Delete Chunky.jar' }));
    await user.click(await screen.findByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(screen.getByRole('button', { name: install })).toBeEnabled());
  });

  it('shows a mod as installed before the panel has reloaded its list', async () => {
    const user = userEvent.setup();
    render(<Catalog server={testServer} installedMods={[]} onModInstalled={() => {}} />);

    await user.click(await screen.findByRole('button', { name: install }));

    expect(await screen.findByRole('button', { name: 'Delete Chunky.jar' })).toBeInTheDocument();
  });
});

describe('installed matching without a remembered set', () => {
  afterEach(() => vi.restoreAllMocks());

  it('matches a Hangar slug that contains an underscore', () => {
    const jar: Mod = { name: 'x', file: 'x.jar', enabled: true, project_slug: 'My_Plugin' };
    expect(findInstalledHangarProject({ name: 'Other', namespace: { owner: 'o', slug: 'My_Plugin' } }, [jar])).toBe(jar);
  });

  it('recognises a Modrinth dependency by the SHA-1 of an installed jar', async () => {
    clearRateLimitCache();
    vi.spyOn(global, 'fetch').mockImplementation(async () =>
      jsonResponse([{ id: 'dep-id', slug: 'some-library', title: 'Some Library', categories: [] }]),
    );
    const result = await resolveModrinthDependencies({
      version: { id: 'v1', dependencies: [{ project_id: 'dep-id', dependency_type: 'required' }] } as unknown as ModrinthVersion,
      serverLoaders: [],
      installedMods: [{ name: 'lib', file: 'renamed.jar', enabled: true, sha1: 'abc' }],
      hashProjectMap: new Map([['abc', 'dep-id']]),
    });
    expect(result.missingCount).toBe(0);
  });
});
