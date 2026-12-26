import { renderWithAdmin as render } from '../src/test/auth';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/api/client';
import type { Server } from '../src/api/types';
import { ServerDetailRoute } from '../src/routes/servers.$id';
import { ServerSettings } from '../src/components/server-settings';

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => () => ({ useParams: () => ({ id: 'a' }), useSearch: () => ({}) }),
  Link: ({ children }: any) => <a>{children}</a>,
  useNavigate: () => vi.fn(),
  useBlocker: () => ({}),
}));
vi.mock('../src/components/require-auth', () => ({ RequireAuth: ({ children }: any) => <>{children}</> }));
vi.mock('../src/components/app-shell', () => ({ AppShell: ({ children }: any) => <>{children}</> }));
vi.mock('../src/components/console-viewer', () => ({ ConsoleViewer: () => null }));
vi.mock('../src/components/server-stats-grid', () => ({ ServerStatsGrid: () => null }));
vi.mock('../src/components/install-panel', () => ({ InstallPanel: () => null }));
vi.mock('../src/components/properties-editor', () => ({ PropertiesEditor: () => null }));

const stored: Server = {
  id: 'a', name: 'Alpha', state: 'stopped', server_type: 'paper', version: '1.21.4', build: '1', ram_mb: 2048,
  cpu_limit: 0, memory_limit_mb: 0, host_port: 25565, extra_ports: [], container_id: 'c', needs_rebuild: false,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
};

beforeEach(() => {
  vi.spyOn(api, 'getServer').mockResolvedValue(stored);
  vi.spyOn(api, 'serverStatus').mockResolvedValue({ id: 'a', state: 'stopped' } as Awaited<ReturnType<typeof api.serverStatus>>);
  vi.spyOn(api, 'getServerDNS').mockResolvedValue({ configured: false } as Awaited<ReturnType<typeof api.getServerDNS>>);
  vi.spyOn(api, 'listServers').mockResolvedValue([]);
  vi.spyOn(api, 'availablePorts').mockResolvedValue({ used: [] } as unknown as Awaited<ReturnType<typeof api.availablePorts>>);
  vi.spyOn(api, 'javaVersions').mockResolvedValue([]);
});
afterEach(() => vi.restoreAllMocks());

describe('server settings stay in place', () => {
  it('keeps the tab and saved notice after saving, then follows the rebuild', async () => {
    const saved = { ...stored, name: 'Beta', cpu_limit: 2, needs_rebuild: true };
    vi.spyOn(api, 'updateServer').mockResolvedValue(saved);
    vi.spyOn(api, 'recreateServer').mockResolvedValue({ ...saved, needs_rebuild: false });
    const user = userEvent.setup();
    render(<ServerDetailRoute />);
    await user.click(await screen.findByRole('tab', { name: 'Settings' }));
    await user.clear(screen.getByLabelText('Name'));
    await user.type(screen.getByLabelText('Name'), '  Beta ');
    await user.click(screen.getByRole('button', { name: 'Advanced' }));
    await user.clear(screen.getByLabelText('CPU limit (cores)'));
    await user.type(screen.getByLabelText('CPU limit (cores)'), '2');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText(/Settings saved\. Container rebuild required/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Advanced' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: 'General' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Beta');

    const alert = screen.getByTestId('settings-rebuild-alert');
    await user.click(alert.querySelector('button')!);
    await user.click(await screen.findByRole('button', { name: 'Rebuild' }));
    await waitFor(() => expect(screen.queryByTestId('settings-rebuild-alert')).not.toBeInTheDocument());
    expect(screen.queryByText(/Settings saved/)).not.toBeInTheDocument();
  });

  it('takes outside changes into untouched fields only', async () => {
    let change!: (next: Server) => void;
    function Harness() {
      const [server, setServer] = useState(stored);
      change = setServer;
      return <ServerSettings server={server} onSaved={setServer} />;
    }
    const user = userEvent.setup();
    render(<Harness />);
    await user.clear(screen.getByLabelText('Name'));
    await user.type(screen.getByLabelText('Name'), 'My draft');
    act(() => change({ ...stored, name: 'Renamed elsewhere', ram_mb: 4096 }));
    expect(screen.getByLabelText('Name')).toHaveValue('My draft');
    expect(screen.getByLabelText('RAM (MB)')).toHaveValue(4096);
  });
});
