import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, FileConflictError } from '../src/api/client';
import type { Me, Server, ServerProperties } from '../src/api/types';
import { PropertiesEditor } from '../src/components/properties-editor';
import { AuthContext } from '../src/lib/auth';
import { adminUser, renderWithAdmin, renderWithUser } from '../src/test/auth';

const paper: Server = {
  id: 'a', name: 'Alpha', server_type: 'paper', version: '1.21.4', build: '1', ram_mb: 1024, cpu_limit: 1,
  memory_limit_mb: 1024, host_port: 25565, extra_ports: [], container_id: 'c', state: 'running',
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
};
const velocity: Server = { ...paper, id: 'v', name: 'Proxy', server_type: 'velocity' };
const viewer: Me = { ...adminUser, role: 'viewer', permissions: ['servers.view', 'files.read'] };

const toml = `# keep me
bind = "0.0.0.0:25577"

[servers]
lobby = "h:1"
try = ["lobby"]

[advanced]
x = 1
`;

const file = (content: string, revision = 'opened') => ({ exists: true, content, revision }) as ServerProperties;

describe('configuration editors', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(api, 'listServers').mockResolvedValue([]);
  });

  it('keeps an untouched proxy file unchanged and clean across modes', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'getProperties').mockResolvedValue(file(toml));
    renderWithAdmin(<PropertiesEditor server={velocity} />);
    await screen.findByText('lobby', { selector: 'span.font-semibold' });

    await user.click(screen.getByRole('button', { name: 'Raw TOML' }));
    expect(screen.getByRole('textbox')).toHaveValue(toml);
    await user.click(screen.getByRole('button', { name: 'Easy Config' }));
    expect(screen.getByRole('button', { name: 'Saved' })).toBeDisabled();
  });

  it('keeps an unparsable proxy file in Raw mode', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'getProperties').mockResolvedValue(file('motd = "broken'));
    renderWithAdmin(<PropertiesEditor server={velocity} />);

    expect(await screen.findByText(/Easy Config is unavailable/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Easy Config' }));
    expect(screen.getByRole('textbox')).toHaveValue('motd = "broken');
    expect(screen.getByRole('button', { name: 'Saved' })).toBeDisabled();
  });

  it('lets the panel server placeholder be chosen again', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'getProperties').mockResolvedValue(file(toml));
    vi.spyOn(api, 'listServers').mockResolvedValue([paper]);
    renderWithAdmin(<PropertiesEditor server={velocity} />);
    await user.click(await screen.findByRole('button', { name: /Add Backend Server/ }));
    const select = screen.getByRole('combobox', { name: 'Quick Select from MCM Panel Servers' });
    await user.click(select);
    await user.click(screen.getByRole('option', { name: /Alpha/ }));
    await user.click(select);
    await user.click(screen.getByRole('option', { name: /Choose an existing/ }));
    expect(select).toHaveTextContent('Choose an existing');
  });

  it.each([
    ['properties', paper, 'pvp=true\n', 'Reload properties'],
    ['proxy', velocity, toml, 'Reload configuration'],
  ])('confirms before reloading over %s edits', async (_, server, content, reload) => {
    const user = userEvent.setup();
    const get = vi.spyOn(api, 'getProperties').mockResolvedValue(file(content));
    renderWithAdmin(<PropertiesEditor server={server} />);
    await user.click(await screen.findByRole('button', { name: /^Raw/ }));
    await user.type(screen.getByRole('textbox'), '#edit');

    await user.click(screen.getByRole('button', { name: reload }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(get).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox')).toHaveValue(`${content}#edit`);

    await user.click(screen.getByRole('button', { name: reload }));
    await user.click(screen.getByRole('button', { name: 'Discard and reload' }));
    await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue(content));
  });

  it.each([
    ['properties', paper, 'pvp=true\r\nmotd=hi\r\n', /^Save Properties/],
    ['proxy', velocity, toml.replaceAll('\n', '\r\n'), /^Save Changes/],
  ])('detects %s saves made elsewhere and keeps the line endings', async (_, server, content, saveName) => {
    const user = userEvent.setup();
    const dirty = vi.fn();
    vi.spyOn(api, 'getProperties').mockResolvedValue(file(content));
    const save = vi.spyOn(api, 'saveProperties')
      .mockRejectedValueOnce(new FileConflictError('changed', { path: 'x', content: 'from-files=1\r\n', revision: 'external', exists: true }))
      .mockImplementation(async (_id, saved) => file(saved, 'saved'));
    renderWithAdmin(<PropertiesEditor server={server} onDirtyChange={dirty} />);
    await user.click(await screen.findByRole('button', { name: /^Raw/ }));
    const edited = `# edit\n${content.replaceAll('\r\n', '\n')}`;
    fireEvent.change(screen.getByRole('textbox'), { target: { value: edited } });
    expect(dirty).toHaveBeenLastCalledWith(true);
    await user.click(screen.getByRole('button', { name: saveName }));
    const dialog = await screen.findByRole('dialog', { name: 'File changed on server' });
    expect(save).toHaveBeenLastCalledWith(server.id, `# edit\r\n${content}`, 'opened');
    expect(within(dialog).getByText('from-files=1')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByRole('textbox')).toHaveValue(edited);

    save.mockRejectedValueOnce(new FileConflictError('changed', { path: 'x', content: 'from-files=1\r\n', revision: 'external', exists: true }));
    await user.click(screen.getByRole('button', { name: saveName }));
    await user.click(await screen.findByRole('button', { name: 'Overwrite server file' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(save).toHaveBeenLastCalledWith(server.id, `# edit\r\n${content}`, 'external');
    expect(dirty).toHaveBeenLastCalledWith(false);
  });

  it('ignores a response for a server that is no longer shown', async () => {
    let resolveFirst!: (value: ServerProperties) => void;
    vi.spyOn(api, 'getProperties').mockImplementation((id) =>
      id === 'a' ? new Promise((resolve) => (resolveFirst = resolve)) : Promise.resolve(file('level-name=beta\n')),
    );
    const auth = { user: adminUser, status: 'authenticated' as const, refresh: async () => {}, logout: async () => {}, setAuthenticated: () => {} };
    const view = (server: Server) => (
      <AuthContext.Provider value={auth}>
        <PropertiesEditor server={server} />
      </AuthContext.Provider>
    );
    const { rerender } = render(view(paper));
    rerender(view({ ...paper, id: 'b' }));
    await screen.findByDisplayValue('beta');
    await act(async () => resolveFirst(file('level-name=alpha\n')));
    expect(screen.getByDisplayValue('beta')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('alpha')).not.toBeInTheDocument();
  });

  it('shows an escaped world type', async () => {
    vi.spyOn(api, 'getProperties').mockResolvedValue(file('level-type=minecraft\\:flat\n'));
    renderWithAdmin(<PropertiesEditor server={paper} />);
    expect(await screen.findByRole('combobox', { name: 'World Generator Type' })).toHaveTextContent('Flat World');
  });

  it('is read-only without servers.edit for server.properties', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'getProperties').mockResolvedValue(file('pvp=true\nmotd=hi\n'));
    renderWithUser(<PropertiesEditor server={paper} />, viewer);
    expect(await screen.findByRole('switch', { name: /Player vs Player/ })).toBeDisabled();
    expect(screen.getByLabelText('Line 1')).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Save Properties/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Raw Config' }));
    expect(screen.getByRole('textbox')).toHaveAttribute('readonly');
  });

  it('is read-only without servers.edit for proxy files', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'getProperties').mockResolvedValue(file(toml));
    renderWithUser(<PropertiesEditor server={velocity} />, viewer);
    expect(await screen.findByRole('button', { name: 'Remove backend lobby' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Add Backend Server|Save/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Security/ }));
    expect(screen.getByRole('switch', { name: 'Online Mode' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Raw TOML' }));
    expect(screen.getByRole('textbox')).toHaveAttribute('readonly');
  });
});
