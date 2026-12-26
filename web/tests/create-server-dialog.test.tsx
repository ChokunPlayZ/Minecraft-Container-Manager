import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CreateServerDialog } from '../src/components/create-server-dialog';
import { api, ApiError } from '../src/api/client';
import * as curseforge from '../src/api/curseforge';
import { useState } from 'react';
import type { Server } from '../src/api/types';

const mockCreatedServer: Server = {
  id: 'srv-new-1',
  name: 'My Async Server',
  server_type: 'paper',
  version: '1.21.1',
  build: '123',
  ram_mb: 2048,
  cpu_limit: 1,
  memory_limit_mb: 2048,
  host_port: 25565,
  extra_ports: [],
  container_id: null,
  state: 'installing',
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};

describe('CreateServerDialog', () => {
  it('defaults to the newest stable version and build while allowing preview selections', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'javaVersions').mockResolvedValue([]);
    vi.spyOn(api, 'availablePorts').mockResolvedValue({ available: [25565], used: [] });
    vi.spyOn(api, 'listServers').mockResolvedValue([]);
    vi.spyOn(api, 'jarVersions').mockResolvedValue([
      { name: '25w01a' },
      { name: '1.22-pre1' },
      { name: '1.21.2' },
      { name: '1.21.11' },
    ]);
    vi.spyOn(api, 'jarBuilds').mockImplementation(async (_type, version) => [
      { version, build: '0.17.0-beta.1', display: '0.17.0-beta.1' },
      { version, build: '0.16.9', display: '0.16.9' },
      { version, build: '0.16.10', display: '0.16.10' },
    ]);

    render(<CreateServerDialog onCreated={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: /create server/i }));

    await waitFor(() => {
      expect(screen.getByRole('combobox', { name: 'Version' })).toHaveTextContent('1.21.11');
      expect(screen.getByRole('combobox', { name: 'Build' })).toHaveTextContent('0.16.10');
    });
    await user.click(screen.getByRole('combobox', { name: 'Version' }));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      '1.21.11', '1.21.2', '25w01a', '1.22-pre1',
    ]);
    await user.click(screen.getByRole('option', { name: '1.22-pre1' }));
    await waitFor(() => {
      expect(api.jarBuilds).toHaveBeenLastCalledWith('paper', '1.22-pre1');
      expect(screen.getByRole('combobox', { name: 'Build' })).toHaveTextContent('0.16.10');
    });
    await user.click(screen.getByRole('combobox', { name: 'Build' }));
    await user.click(screen.getByRole('option', { name: '0.17.0-beta.1' }));
    expect(screen.getByRole('combobox', { name: 'Build' })).toHaveTextContent('0.17.0-beta.1');
    expect(screen.getByRole('combobox', { name: 'Version' })).toHaveTextContent('1.22-pre1');
  });

  it('immediately closes the dialog on submit and invokes onCreated in background', async () => {
    vi.spyOn(api, 'javaVersions').mockResolvedValue([
      { version: 21, is_lts: true, name: 'Java 21' },
    ]);
    vi.spyOn(api, 'availablePorts').mockResolvedValue({
      available: [25565, 25566],
      used: [],
    });
    vi.spyOn(api, 'listServers').mockResolvedValue([]);
    vi.spyOn(api, 'jarVersions').mockResolvedValue([{ name: '1.21.1' }]);
    vi.spyOn(api, 'jarBuilds').mockResolvedValue([
      { version: '1.21.1', build: '123', display: 'Build 123' },
    ]);

    let resolveCreateServer: ((s: Server) => void) | null = null;
    vi.spyOn(api, 'createServer').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreateServer = resolve;
        })
    );

    const onCreatedMock = vi.fn();
    const onErrorMock = vi.fn();

    render(<CreateServerDialog onCreated={onCreatedMock} onError={onErrorMock} />);

    // Open dialog
    const openBtn = screen.getByRole('button', { name: /create server/i });
    await act(async () => {
      fireEvent.click(openBtn);
    });

    // Check dialog content is open
    expect(screen.getByRole('heading', { name: 'Create server' })).toBeInTheDocument();

    // Fill in server name
    const nameInput = screen.getByLabelText(/server name/i);
    await act(async () => {
      fireEvent.change(nameInput, { target: { value: 'My Async Server' } });
    });

    // Find submit button and submit
    const submitBtn = screen.getByRole('button', { name: /^create$/i });
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    // The dialog should close IMMEDIATELY upon submit!
    expect(screen.queryByRole('heading', { name: 'Create server' })).toBeNull();
    // onCreated has not resolved yet since createServer is in flight
    expect(onCreatedMock).not.toHaveBeenCalled();

    // Now resolve the background creation
    await act(async () => {
      resolveCreateServer!(mockCreatedServer);
    });

    // onCreated callback is triggered
    expect(onCreatedMock).toHaveBeenCalledTimes(1);
    expect(onErrorMock).not.toHaveBeenCalled();
  });

  it('notifies onError callback if background creation fails', async () => {
    vi.spyOn(api, 'javaVersions').mockResolvedValue([]);
    vi.spyOn(api, 'availablePorts').mockResolvedValue({ available: [25565], used: [] });
    vi.spyOn(api, 'listServers').mockResolvedValue([]);
    vi.spyOn(api, 'jarVersions').mockResolvedValue([{ name: '1.21.1' }]);
    vi.spyOn(api, 'jarBuilds').mockResolvedValue([]);

    let rejectCreateServer: ((err: unknown) => void) | null = null;
    vi.spyOn(api, 'createServer').mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejectCreateServer = reject;
        })
    );

    const onCreatedMock = vi.fn();
    const onErrorMock = vi.fn();

    render(<CreateServerDialog onCreated={onCreatedMock} onError={onErrorMock} />);

    // Open dialog
    const openBtn = screen.getByRole('button', { name: /create server/i });
    await act(async () => {
      fireEvent.click(openBtn);
    });

    // Fill in server name
    const nameInput = screen.getByLabelText(/server name/i);
    await act(async () => {
      fireEvent.change(nameInput, { target: { value: 'Failing Server' } });
    });

    const submitBtn = screen.getByRole('button', { name: /^create$/i });
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    // Modal closed immediately
    expect(screen.queryByRole('heading', { name: 'Create server' })).toBeNull();

    // Reject creation in background
    await act(async () => {
      rejectCreateServer!(new ApiError(500, 'Docker daemon unavailable'));
    });

    expect(onErrorMock).toHaveBeenCalledWith('Docker daemon unavailable');
    expect(onCreatedMock).not.toHaveBeenCalled();
  });

  function mockDialogApis() {
    vi.restoreAllMocks();
    vi.spyOn(api, 'javaVersions').mockResolvedValue([]);
    vi.spyOn(api, 'availablePorts').mockResolvedValue({ available: [25565], used: [] });
    vi.spyOn(api, 'listServers').mockResolvedValue([]);
    vi.spyOn(api, 'jarVersions').mockResolvedValue([{ name: '1.21.1' }]);
    vi.spyOn(api, 'jarBuilds').mockResolvedValue([]);
    vi.spyOn(api, 'createServer').mockResolvedValue(mockCreatedServer);
    vi.spyOn(curseforge, 'getCurseForgeSettings').mockResolvedValue({ configured: true } as never);
    vi.spyOn(curseforge, 'searchCurseForge').mockResolvedValue({ data: [{ id: 7, name: 'Pack', authors: [], downloadCount: 1 }] } as never);
    const file = (id: number, gameVersions: string[]) => ({ id, displayName: `Pack ${id}`, fileName: `pack-${id}.zip`, downloadUrl: `https://example.test/${id}.zip`, gameVersions });
    vi.spyOn(curseforge, 'getCurseForgeFiles').mockResolvedValue([
      file(2, ['Server', 'Forge', '1.20', '1.20.1']),
      file(1, ['Client', 'Java 17', 'Fabric', '1.19.2']),
    ] as never);
  }

  async function chooseCurseForgePack(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('button', { name: /create server/i }));
    await user.click(screen.getByRole('button', { name: /search modpacks/i }));
    await user.click(screen.getByRole('button', { name: 'CurseForge' }));
    await user.click(await screen.findByRole('button', { name: 'Select' }));
    return screen.findByRole('combobox', { name: 'Modpack version' });
  }

  async function submit(user: ReturnType<typeof userEvent.setup>) {
    const buttons = screen.getAllByRole('button', { name: /create/i });
    await user.click(buttons.find((b) => b.getAttribute('type') === 'submit')!);
  }

  it('reads the loader and Minecraft version of each CurseForge file', async () => {
    mockDialogApis();
    const install = vi.spyOn(api, 'installModpackRemote').mockResolvedValue({} as never);
    const user = userEvent.setup();
    render(<CreateServerDialog onCreated={vi.fn()} />);
    const selector = await chooseCurseForgePack(user);
    expect(selector).toHaveTextContent('Pack 2 (1.20.1)');
    await user.click(selector);
    await user.click(screen.getByRole('option', { name: 'Pack 1 (1.19.2)' }));
    await submit(user);
    await waitFor(() => expect(install).toHaveBeenCalled());
    expect(api.createServer).toHaveBeenCalledWith(expect.objectContaining({ server_type: 'fabric', version: '1.19.2' }));
  });

  it.each([
    [true, 'Install failed'],
    [false, 'Install failed The new server "Pack" could not be removed (busy). Delete it from the dashboard.'],
  ])('refreshes and reports a failed modpack install (server removed: %s)', async (removed, message) => {
    mockDialogApis();
    vi.spyOn(api, 'installModpackRemote').mockRejectedValue(new Error('Install failed'));
    const remove = vi.spyOn(api, 'deleteServer');
    if (removed) remove.mockResolvedValue(undefined as never);
    else remove.mockRejectedValue(new Error('busy'));
    // Like the dashboard, a successful refresh clears the shown error.
    function Dashboard() {
      const [error, setError] = useState<string | null>(null);
      return <>
        <CreateServerDialog onError={setError} onCreated={() => void api.listServers().then(() => { refreshed(); setError(null); })} />
        {error && <p role="alert">{error}</p>}
      </>;
    }
    const refreshed = vi.fn();
    const user = userEvent.setup();
    render(<Dashboard />);
    await chooseCurseForgePack(user);
    await submit(user);
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    // Once after creation and once after cleanup.
    expect(refreshed).toHaveBeenCalledTimes(2);
  });
});

