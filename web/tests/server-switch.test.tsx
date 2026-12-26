import { renderWithAdmin as render } from '../src/test/auth';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/api/client';
import type { Server, ServerDNSResponse, ServerStatus } from '../src/api/types';
import { ServerDetailRoute } from '../src/routes/servers.$id';

const route = vi.hoisted(() => ({ id: 'a', navigate: vi.fn() }));

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => () => ({ useParams: () => ({ id: route.id }), useSearch: () => ({}) }),
  Link: ({ children }: any) => <a>{children}</a>,
  useNavigate: () => route.navigate,
  useBlocker: () => ({}),
}));
vi.mock('../src/components/require-auth', () => ({ RequireAuth: ({ children }: any) => <>{children}</> }));
vi.mock('../src/components/app-shell', () => ({ AppShell: ({ children }: any) => <>{children}</> }));
vi.mock('../src/components/console-viewer', () => ({ ConsoleViewer: () => null }));
vi.mock('../src/components/server-stats-grid', () => ({ ServerStatsGrid: () => null }));

const server = (id: string, name: string, state: Server['state'] = 'stopped'): Server => ({
  id, name, state, server_type: 'paper', version: '1.21.4', build: '1', ram_mb: 2048, cpu_limit: 0,
  memory_limit_mb: 0, host_port: 25565, extra_ports: [], container_id: 'c', needs_rebuild: false,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
});
const alpha = server('a', 'Alpha');
const beta = server('b', 'Beta');

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

// getServer answers from this map, so a test can hold one server's reply.
let replies: Record<string, Promise<Server>>;
beforeEach(() => {
  route.id = 'a';
  route.navigate.mockReset();
  replies = { a: Promise.resolve(alpha), b: Promise.resolve(beta) };
  vi.spyOn(api, 'getServer').mockImplementation((id) => replies[id]);
  vi.spyOn(api, 'serverStatus').mockImplementation(async (id) => ({ id, state: 'stopped' }) as ServerStatus);
  vi.spyOn(api, 'getServerDNS').mockResolvedValue({ configured: false } as ServerDNSResponse);
});
afterEach(() => vi.restoreAllMocks());

function open() {
  const view = render(<ServerDetailRoute />);
  return (id: string) => { route.id = id; view.rerender(<ServerDetailRoute />); };
}
const heading = (name: string) => screen.findByRole('heading', { level: 1, name });
const expectOnly = (name: string) => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(name);

describe('switching between servers', () => {
  it('shows none of the previous server while the next one loads', async () => {
    const pending = deferred<Server>();
    replies.b = pending.promise;
    const go = open();
    await heading('Alpha');
    go('b');
    expect(screen.getByLabelText('Loading server details')).toBeInTheDocument();
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start Server' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    await act(async () => pending.resolve(beta));
    expectOnly('Beta');
  });

  it('does not carry an open file over to the next server', async () => {
    vi.spyOn(api, 'subscribeTaskEvents').mockReturnValue(() => {});
    vi.spyOn(api, 'listFiles').mockResolvedValue({ path: '', entries: [{ name: 'ops.json', is_directory: false, size_bytes: 2, modified_at: '2026-01-01T00:00:00Z' }] });
    vi.spyOn(api, 'readFileContent').mockResolvedValue({ path: 'ops.json', content: 'from alpha', revision: 'r', exists: true });
    const pending = deferred<Server>();
    replies.b = pending.promise;
    const user = userEvent.setup();
    const go = open();
    await heading('Alpha');
    go('b');
    // Without a per-server page, Alpha's tabs stay usable here.
    const early = screen.queryByRole('tab', { name: 'Files' });
    if (early) {
      await user.click(early);
      await user.click(await screen.findByRole('button', { name: 'ops.json' }));
    }
    await act(async () => pending.resolve(beta));
    expect(screen.queryByDisplayValue('from alpha')).not.toBeInTheDocument();
  });

  it('ignores a slow load of the previous server', async () => {
    const pending = deferred<Server>();
    replies.a = pending.promise;
    const go = open();
    go('b');
    await heading('Beta');
    await act(async () => pending.resolve(alpha));
    expectOnly('Beta');
  });

  it('ignores a slow DNS answer for the previous server', async () => {
    const pending = deferred<ServerDNSResponse>();
    vi.mocked(api.getServerDNS).mockImplementation((id) => id === 'a' ? pending.promise : Promise.resolve({ configured: false } as ServerDNSResponse));
    const go = open();
    await heading('Alpha');
    go('b');
    await heading('Beta');
    await act(async () => pending.resolve({ join_address: 'alpha.example.test', record: {} } as ServerDNSResponse));
    expect(screen.queryByText('alpha.example.test')).not.toBeInTheDocument();
  });

  it('ignores a slow status poll of the previous server', async () => {
    const pending = deferred<ServerStatus>();
    vi.mocked(api.serverStatus).mockImplementation((id) => id === 'a' ? pending.promise : Promise.resolve({ id, state: 'stopped' } as ServerStatus));
    const go = open();
    await heading('Alpha');
    go('b');
    await heading('Beta');
    await act(async () => pending.resolve({ id: 'a', state: 'running' } as ServerStatus));
    expect(screen.getByRole('button', { name: 'Start Server' })).toBeInTheDocument();
  });

  it('keeps the next server when an action on the previous one finishes', async () => {
    const pending = deferred<Server>();
    vi.spyOn(api, 'startServer').mockReturnValue(pending.promise);
    const user = userEvent.setup();
    const go = open();
    await heading('Alpha');
    await user.click(screen.getByRole('button', { name: 'Start Server' }));
    go('b');
    await heading('Beta');
    await act(async () => pending.resolve({ ...alpha, state: 'running' }));
    expectOnly('Beta');
    expect(screen.getByRole('button', { name: 'Start Server' })).toBeEnabled();
  });

  it('does not leave the next server when deleting the previous one finishes', async () => {
    const pending = deferred<{ ok: boolean }>();
    const remove = vi.spyOn(api, 'deleteServer').mockReturnValue(pending.promise as ReturnType<typeof api.deleteServer>);
    const user = userEvent.setup();
    const go = open();
    await heading('Alpha');
    await user.click(screen.getByRole('button', { name: 'Actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Delete server' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith('a'));
    go('b');
    await heading('Beta');
    await act(async () => pending.resolve({ ok: true }));
    expect(route.navigate).not.toHaveBeenCalled();
  });
});
