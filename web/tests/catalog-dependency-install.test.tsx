import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/api/client';
import { clearRateLimitCache } from '../src/api/rate-limited-fetch';
import { CurseForgeBrowser } from '../src/components/curseforge-browser';
import { ModrinthBrowser } from '../src/components/modrinth-browser';
import { renderWithAdmin as render } from '../src/test/auth';
import { catalogTarget, emptyCatalog, jsonResponse } from './catalog-fixtures';
import { testServer } from './catalog-browser-fixtures';

const server = { ...testServer, server_type: 'fabric' as const };
const jarUrl = 'https://cdn.example.test/main.jar';

function modrinth(url: string) {
  if (url.includes('/search')) {
    return jsonResponse({
      hits: [{ project_id: 'p1', slug: 'main', title: 'Main', categories: [], project_type: 'mod' }],
      total_hits: 1,
    });
  }
  if (url.includes('/project/main/version')) {
    return jsonResponse([{
      id: 'v1', version_type: 'release', files: [{ filename: 'main.jar', url: jarUrl, primary: true }],
      dependencies: [{ project_id: 'lib', dependency_type: 'required' }],
    }]);
  }
  if (url.includes('/projects?')) return jsonResponse([{ id: 'lib', slug: 'lib', title: 'Missing Library', categories: [] }]);
  if (url.includes('/project/lib/version')) return jsonResponse([]);
}

function curseforge(url: string) {
  if (url.includes('/v1/settings')) return jsonResponse({ configured: true, source: 'database' });
  if (url.includes('/v1/mods/search')) {
    return jsonResponse({ data: [{ id: 1, name: 'Main', slug: 'main' }], pagination: { totalCount: 1 } });
  }
  if (url.includes('/v1/mods/1/files')) {
    return jsonResponse({ data: [{ id: 10, fileName: 'main.jar', releaseType: 1, downloadUrl: jarUrl, dependencies: [{ modId: 2, relationType: 3 }] }] });
  }
  if (url.includes('/v1/mods/2/files')) return jsonResponse({ data: [] });
  if (url.endsWith('/v1/mods')) return jsonResponse({ data: [{ id: 2, name: 'Missing Library', slug: 'lib' }] });
}

describe.each([
  ['Modrinth', ModrinthBrowser, modrinth, /^Install$/],
  ['CurseForge', CurseForgeBrowser, curseforge, /^Install Latest$/],
])('%s dependency install', (_name, Catalog, respond, install) => {
  beforeEach(() => {
    clearRateLimitCache();
    document.cookie = 'mcm_csrf=test-csrf; path=/';
    vi.spyOn(global, 'fetch').mockImplementation(async (input) => respond(catalogTarget(input)) ?? emptyCatalog(input));
  });

  afterEach(() => vi.restoreAllMocks());

  it('names a dependency it had to skip instead of counting it', async () => {
    const user = userEvent.setup();
    const download = vi.spyOn(api, 'downloadMod').mockResolvedValue({ name: 'main', file: 'main.jar', enabled: true });
    render(<Catalog server={server} installedMods={[]} onModInstalled={() => {}} />);

    await user.click(await screen.findByRole('button', { name: install }));
    await user.click(await screen.findByRole('button', { name: 'Install Main anyway' }));

    expect(await screen.findByText('Installed Main. Skipped, no compatible download: Missing Library')).toBeInTheDocument();
    expect(download).toHaveBeenCalledTimes(1);
  });
});
