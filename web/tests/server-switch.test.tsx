import { renderWithAdmin as render } from '../src/test/auth';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../src/api/client';
import { nbtApi } from '../src/api/nbt';
import type { Server, ServerDNSResponse, ServerStatus } from '../src/api/types';
import { ServerDetailRoute } from '../src/routes/servers.$id';

const route = vi.hoisted(() => ({ id: 'a', navigate: vi.fn(), blocker: null as any }));

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => () => ({ useParams: () => ({ id: route.id }), useSearch: () => ({}) }),
  Link: ({ children }: any) => <a>{children}</a>,
  useNavigate: () => route.navigate,
  useBlocker: (options: any) => { route.blocker = options; },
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
    const pending = deferred<void>();
    const remove = vi.spyOn(api, 'deleteServer').mockReturnValue(pending.promise);
    const user = userEvent.setup();
    const go = open();
    await heading('Alpha');
    await user.click(screen.getByRole('button', { name: 'Actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Delete server' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith('a'));
    go('b');
    await heading('Beta');
    await act(async () => pending.resolve());
    expect(route.navigate).not.toHaveBeenCalled();
  });
});

describe('leaving unsaved files', () => {
  it('asks before switching tabs, following a link or closing the page', async () => {
    vi.spyOn(api, 'subscribeTaskEvents').mockReturnValue(() => {});
    vi.spyOn(api, 'listFiles').mockResolvedValue({ path: '', entries: [{ name: 'ops.json', is_directory: false, size_bytes: 2, modified_at: '2026-01-01T00:00:00Z' }] });
    vi.spyOn(api, 'readFileContent').mockResolvedValue({ path: 'ops.json', content: '[]', revision: 'r', exists: true });
    const user = userEvent.setup();
    open();
    await heading('Alpha');
    await user.click(screen.getByRole('tab', { name: 'Files' }));
    expect(route.navigate).toHaveBeenLastCalledWith(expect.objectContaining({ search: { tab: 'files' } }));
    await user.click(await screen.findByRole('button', { name: 'ops.json' }));
    const editor = await screen.findByRole('textbox', { name: 'File content' });
    await waitFor(() => expect(editor).toBeEnabled());
    expect(route.blocker.enableBeforeUnload()).toBe(false);
    await user.type(editor, 'edit');
    expect(route.blocker.enableBeforeUnload()).toBe(true);

    const files = { pathname: '/servers/a', search: { tab: 'files' } };
    expect(await route.blocker.shouldBlockFn({ current: files, next: { ...files, search: { tab: 'files', path: 'x' } } })).toBe(false);
    let blocked!: Promise<boolean>;
    act(() => { blocked = route.blocker.shouldBlockFn({ current: files, next: { pathname: '/dashboard', search: {} } }); });
    await user.click(within(await screen.findByRole('dialog', { name: 'Discard changes' })).getByRole('button', { name: 'Cancel' }));
    expect(await blocked).toBe(true);

    await user.click(screen.getByRole('tab', { name: 'Console' }));
    await user.click(within(await screen.findByRole('dialog', { name: 'Discard changes' })).getByRole('button', { name: 'Cancel' }));
    expect(editor).toHaveValue('[]edit');
    await user.click(screen.getByRole('tab', { name: 'Console' }));
    await user.click(within(await screen.findByRole('dialog', { name: 'Discard changes' })).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(editor).not.toBeInTheDocument());
    expect(route.blocker.enableBeforeUnload()).toBe(false);
  });
});

describe('leaving the NBT editor for another folder', () => {
  it('discards only the NBT changes and still guards unsaved text', async () => {
    const at = '2026-01-01T00:00:00Z';
    vi.spyOn(api, 'subscribeTaskEvents').mockReturnValue(() => {});
    vi.spyOn(api, 'listFiles').mockResolvedValue({ path: '', entries: ['ops.json', 'level.dat'].map((name) => ({ name, is_directory: false, size_bytes: 2, modified_at: at })) });
    vi.spyOn(api, 'readFileContent').mockResolvedValue({ path: 'ops.json', content: '[]', revision: 'r', exists: true });
    vi.spyOn(nbtApi, 'read').mockResolvedValue({
      path: 'level.dat', revision: 'n', compression: 'gzip', editable: true,
      root: { type: 10, name: '', children: [{ type: 8, name: 'LevelName', value: 'old' }] },
    } as never);
    const user = userEvent.setup();
    open();
    await heading('Alpha');
    await user.click(screen.getByRole('tab', { name: 'Files' }));
    await user.click(await screen.findByRole('button', { name: 'ops.json' }));
    const editor = await screen.findByRole('textbox', { name: 'File content' });
    await waitFor(() => expect(editor).toBeEnabled());
    await user.type(editor, 'edit');
    await user.click(screen.getByRole('button', { name: 'level.dat' }));
    await user.click(await screen.findByRole('button', { name: /LevelName/ }));
    const value = await screen.findByDisplayValue('old');
    await user.type(value, 'x');

    const files = { pathname: '/servers/a', search: { tab: 'files' } };
    let blocked!: Promise<boolean>;
    act(() => { blocked = route.blocker.shouldBlockFn({ current: files, next: { ...files, search: { tab: 'files', path: 'x' } } }); });
    const dialog = await screen.findByRole('dialog', { name: 'Discard changes' });
    expect(dialog).toHaveTextContent('Discard unsaved NBT changes?');
    await user.click(within(dialog).getByRole('button', { name: 'Discard' }));
    expect(await blocked).toBe(false);
    expect(route.blocker.enableBeforeUnload()).toBe(true);
  });
});

describe('upgrading from the mods tab', () => {
  it.each([
    ['succeeds', () => Promise.resolve({} as never), /successfully upgraded to paper 1\.22/i],
    ['fails after saving the version', () => Promise.reject(new ApiError(500, 'internal', 'Download failed')), /Download failed/],
  ])('reloads the server record when the install %s, without resetting the panel', async (_, install, outcome) => {
    vi.spyOn(api, 'mods').mockResolvedValue({ type: 'plugins', items: [] });
    vi.spyOn(api, 'getInstalledModpack').mockResolvedValue({ installed: false } as never);
    vi.spyOn(api, 'checkModUpdates').mockResolvedValue({ updates: {} } as never);
    vi.spyOn(api, 'jarVersions').mockResolvedValue([{ name: '1.22' }, { name: '1.21.4' }]);
    vi.spyOn(api, 'checkVersionUpgradeCompatibility').mockResolvedValue({
      current_version: '1.21.4', target_version: '1.22', server_type: 'paper', total_mods: 0, compatible_count: 0,
      update_count: 0, not_available_count: 0, untracked_count: 0, ready_to_update: true,
      last_checked: '2026-01-01T00:00:00Z', mods: {},
    });
    vi.spyOn(api, 'createBackup').mockResolvedValue({} as never);
    vi.spyOn(api, 'jarBuilds').mockResolvedValue([]);
    vi.spyOn(api, 'installServer').mockImplementation(() => {
      replies.a = Promise.resolve({ ...alpha, version: '1.22' });
      return install();
    });
    const user = userEvent.setup();
    open();
    await heading('Alpha');
    await user.click(screen.getByRole('tab', { name: /Mods|Plugins/ }));
    await user.click(await screen.findByRole('button', { name: /Version Update Helper/ }));
    const check = screen.getByRole('button', { name: /Check Compatibility Now/i });
    await waitFor(() => expect(check).toBeEnabled());
    await user.click(check);
    await user.click(await screen.findByRole('button', { name: /Upgrade server & mods to MC/i }));
    await user.click(await screen.findByRole('button', { name: /^Upgrade server & mods$/i }));

    await waitFor(() => expect(api.getServer).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Target Minecraft version' })).toHaveTextContent('MC 1.22 (Current)'));
    expect(await screen.findByText(outcome)).toBeInTheDocument();
  });
});
