import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/api/client';
import { clearRateLimitCache } from '../src/api/rate-limited-fetch';
import type { Mod } from '../src/api/types';
import { CurseForgeBrowser } from '../src/components/curseforge-browser';
import { renderWithAdmin as render } from '../src/test/auth';
import { catalogTarget, jsonResponse } from './catalog-fixtures';
import { testServer } from './catalog-browser-fixtures';

describe('CurseForge replace dialog', () => {
  afterEach(() => vi.restoreAllMocks());

  it('cannot be confirmed twice', async () => {
    clearRateLimitCache();
    document.cookie = 'mcm_csrf=test-csrf; path=/';
    vi.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const url = catalogTarget(input);
      if (url.includes('/settings')) return jsonResponse({ configured: true, source: 'database' });
      if (url.includes('/files')) {
        return jsonResponse({ data: [{ id: 2, fileName: 'chunky-2.jar', releaseType: 1, fileLength: 1, downloadCount: 1, downloadUrl: 'https://cdn.example.test/2.jar' }] });
      }
      return jsonResponse({ data: [{ id: 7, name: 'Chunky', slug: 'chunky' }], pagination: { totalCount: 1 } });
    });
    // The card disables reinstalling, so reach the dialog through the file list.
    const installed: Mod[] = [{ name: 'chunky-1', file: 'chunky-1.jar', enabled: true, project_slug: 'chunky', release_type: 'release' }];
    const download = vi.spyOn(api, 'downloadMod').mockReturnValue(new Promise(() => {}));
    const user = userEvent.setup();
    render(<CurseForgeBrowser server={testServer} installedMods={installed} onModInstalled={() => {}} />);

    await user.click(await screen.findByRole('button', { name: 'Details' }));
    await user.click(await screen.findByRole('button', { name: /^Install$/ }));
    const replace = await screen.findByRole('button', { name: /Delete Old Jar/i });
    await user.click(replace);

    expect(replace).toBeDisabled();
    await user.click(replace);
    expect(download).toHaveBeenCalledTimes(1);
  });
});
