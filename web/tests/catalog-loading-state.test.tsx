import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as curseforgeApi from '../src/api/curseforge';
import * as hangarApi from '../src/api/hangar';
import * as modrinthApi from '../src/api/modrinth';
import * as spigetApi from '../src/api/spiget';
import { clearRateLimitCache } from '../src/api/rate-limited-fetch';
import { CurseForgeBrowser } from '../src/components/curseforge-browser';
import { HangarBrowser } from '../src/components/hangar-browser';
import { ModrinthBrowser } from '../src/components/modrinth-browser';
import { SpigetBrowser } from '../src/components/spiget-browser';
import { renderWithAdmin as render } from '../src/test/auth';
import { catalogTarget, jsonResponse } from './catalog-fixtures';
import { testServer } from './catalog-browser-fixtures';

/** Holds every search open and rejects it on abort, as fetch does. */
function pendingSearches() {
  const signals: AbortSignal[] = [];
  const search = (_params: unknown, signal?: AbortSignal) =>
    new Promise<never>((_resolve, reject) => {
      signals.push(signal!);
      signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  return { signals, search };
}

describe.each([
  ['Modrinth', ModrinthBrowser, () => vi.spyOn(modrinthApi, 'searchModrinth'), /Search Modrinth/i],
  ['Hangar', HangarBrowser, () => vi.spyOn(hangarApi, 'searchHangar'), /Search PaperMC/i],
  ['SpigotMC', SpigetBrowser, () => vi.spyOn(spigetApi, 'searchSpiget'), /Search SpigotMC/i],
  ['CurseForge', CurseForgeBrowser, () => vi.spyOn(curseforgeApi, 'searchCurseForge'), /Search CurseForge/i],
])('%s loading state', (_name, Catalog, spy, placeholder) => {
  beforeEach(() => {
    clearRateLimitCache();
    vi.spyOn(global, 'fetch').mockImplementation(async (input) =>
      catalogTarget(input).includes('/settings')
        ? jsonResponse({ configured: true, source: 'database' })
        : jsonResponse({}),
    );
  });

  afterEach(() => vi.restoreAllMocks());

  it('stays loading when a newer search replaces an older one', async () => {
    const { signals, search } = pendingSearches();
    spy().mockImplementation(search as never);
    const user = userEvent.setup();
    const { container } = render(<Catalog server={testServer} installedMods={[]} onModInstalled={() => {}} />);

    await waitFor(() => expect(signals).toHaveLength(1));
    await user.type(screen.getByPlaceholderText(placeholder), 'x');
    await waitFor(() => expect(signals).toHaveLength(2));
    await act(async () => {});

    expect(signals[0].aborted).toBe(true);
    expect(container.querySelector('.animate-pulse')).not.toBeNull();
  });
});
