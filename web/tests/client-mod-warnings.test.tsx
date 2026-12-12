import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/api/client';
import * as modrinth from '../src/api/modrinth';
import type { Mod, Server } from '../src/api/types';
import { ClientModWarnings } from '../src/components/client-mod-warnings';

const server = { id: 's1' } as Server;
const mod = (file: string, extra: Partial<Mod> = {}): Mod => ({ name: file.replace('.jar', ''), file, enabled: true, ...extra });

afterEach(() => vi.restoreAllMocks());

describe('ClientModWarnings', () => {
  it('lists crash suspects and client-only mods and disables them', async () => {
    vi.spyOn(api, 'diagnoseMods').mockResolvedValue({
      failed: true,
      suspects: [{ file: 'loot_journal.jar', mod_id: 'loot_journal', kind: 'added_since_last_start', detail: 'Not loaded in the last successful start' }],
      failed_mods: ['irons_spellbooks'],
    });
    vi.spyOn(modrinth, 'findServerUnsupportedHashes').mockResolvedValue(new Set(['h-clouds']));
    const setEnabled = vi.spyOn(api, 'setModEnabled').mockResolvedValue({} as Mod);
    const onChanged = vi.fn();
    const mods = [
      mod('loot_journal.jar'),
      mod('oculus.jar', { is_client_only: true, client_only_reason: 'Oculus' }),
      mod('better-clouds.jar', { sha1: 'h-clouds' }),
      mod('irons_spellbooks.jar', { sha1: 'h-irons' }),
      mod('old-client.jar', { enabled: false, is_client_only: true }),
    ];
    render(<ClientModWarnings server={server} mods={mods} canManage onChanged={onChanged} />);

    expect(await screen.findByText('The last start failed while loading mods')).toBeInTheDocument();
    expect(screen.getByText(/irons_spellbooks\. Keep these enabled/)).toBeInTheDocument();
    expect(await screen.findByText('2 client-only mods do nothing on a server')).toBeInTheDocument();
    expect(screen.queryByText('old-client.jar')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Disable mod' }));
    expect(setEnabled).toHaveBeenCalledWith('s1', 'loot_journal', false);

    await userEvent.click(screen.getByRole('button', { name: 'Disable all' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(2));
    expect(setEnabled.mock.calls.map((c) => c[1])).toEqual(['loot_journal', 'oculus', 'better-clouds']);
  });

  it('still warns when a failed start has no identifiable cause', async () => {
    vi.spyOn(api, 'diagnoseMods').mockResolvedValue({ failed: true, suspects: [], failed_mods: ['dacxirons'] });
    vi.spyOn(modrinth, 'findServerUnsupportedHashes').mockResolvedValue(new Set());
    render(<ClientModWarnings server={server} mods={[mod('quark.jar')]} canManage onChanged={vi.fn()} />);
    expect(await screen.findByText(/cause couldn't be identified/)).toBeInTheDocument();
    expect(screen.getByText('Reported as failing: dacxirons.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Disable/ })).not.toBeInTheDocument();
  });

  it('renders nothing when the server started and no client-only mods are enabled', async () => {
    vi.spyOn(api, 'diagnoseMods').mockResolvedValue({ failed: false, suspects: [] });
    vi.spyOn(modrinth, 'findServerUnsupportedHashes').mockResolvedValue(new Set());
    const { container } = render(<ClientModWarnings server={server} mods={[mod('quark.jar')]} canManage onChanged={vi.fn()} />);
    await waitFor(() => expect(api.diagnoseMods).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
});
