import { screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearRateLimitCache } from '../src/api/rate-limited-fetch';
import { CurseForgeBrowser } from '../src/components/curseforge-browser';
import { HangarBrowser } from '../src/components/hangar-browser';
import { ModrinthBrowser } from '../src/components/modrinth-browser';
import { PluginCard } from '../src/components/plugin-card';
import { renderWithAdmin as render } from '../src/test/auth';
import { catalogTarget, emptyCatalog, jsonResponse } from './catalog-fixtures';
import { testServer } from './catalog-browser-fixtures';

const browserProps = { server: testServer, installedMods: [], onModInstalled: () => {} };

describe('catalog links', () => {
  beforeEach(() => {
    clearRateLimitCache();
    document.cookie = 'mcm_csrf=test-csrf; path=/';
  });

  afterEach(() => vi.restoreAllMocks());

  it('links only http and https URLs', () => {
    render(<PluginCard id={1} title="a" externalUrl="javascript:alert(1)" externalLabel="Unsafe" />);
    render(<PluginCard id={2} title="b" externalUrl="https://example.test/b" externalLabel="Safe" />);
    expect(screen.queryByText('Unsafe')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Safe' })).toHaveAttribute('href', 'https://example.test/b');
  });

  it('falls back to the CurseForge page for an unsafe website URL', async () => {
    vi.spyOn(global, 'fetch').mockImplementation(async (input) =>
      catalogTarget(input).includes('/settings')
        ? jsonResponse({ configured: true, source: 'database' })
        : jsonResponse({
            data: [{ id: 7, name: 'Bad', slug: 'bad?x=1', links: { websiteUrl: 'javascript:alert(1)' } }],
            pagination: { totalCount: 1 },
          }),
    );
    render(<CurseForgeBrowser {...browserProps} />);
    expect(await screen.findByRole('link', { name: 'CurseForge' })).toHaveAttribute(
      'href',
      'https://curseforge.com/minecraft/mc-mods/bad%3Fx%3D1',
    );
  });

  it('encodes Modrinth slugs and leaves ordinary ones unchanged', async () => {
    vi.spyOn(global, 'fetch').mockImplementation(async () =>
      jsonResponse({
        hits: [
          { project_id: 'a', project_type: 'mod', slug: 'fabric-api_2.0', title: 'A', categories: [] },
          { project_id: 'b', project_type: 'mod', slug: 'x/../y#z', title: 'B', categories: [] },
        ],
        total_hits: 2,
      }),
    );
    render(<ModrinthBrowser {...browserProps} />);
    const links = await screen.findAllByRole('link', { name: 'Modrinth' });
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      'https://modrinth.com/mod/fabric-api_2.0',
      'https://modrinth.com/mod/x%2F..%2Fy%23z',
    ]);
  });

  it('encodes Hangar path segments', async () => {
    vi.spyOn(global, 'fetch').mockImplementation(async (input) =>
      catalogTarget(input).includes('/projects')
        ? jsonResponse({
            pagination: { count: 1 },
            result: [{ id: 1, name: 'P', namespace: { owner: 'o?', slug: 's#1' }, stats: {}, category: 'misc' }],
          })
        : emptyCatalog(input),
    );
    render(<HangarBrowser {...browserProps} />);
    expect(await screen.findByRole('link', { name: 'Hangar' })).toHaveAttribute(
      'href',
      'https://hangar.papermc.io/o%3F/s%231',
    );
  });
});
