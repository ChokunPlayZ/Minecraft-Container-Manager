import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../src/api/client';
import { nbtApi } from '../src/api/nbt';
import type { FileEntry, FileOutcome, Server } from '../src/api/types';
import { FileManager, type FileLocation } from '../src/components/file-manager';
import { FileChanges } from '../src/components/files/file-changes';
import { TransferDialog } from '../src/components/files/transfer-dialog';
import { adminUser, renderWithAdmin as render, renderWithUser } from '../src/test/auth';

const server = { id: 's', state: 'stopped' } as Server;
const at = '2026-10-27T00:00:00Z';
const file = (name: string, size = 10): FileEntry => ({ name, is_directory: false, size_bytes: size, modified_at: at });
const folder = (name: string): FileEntry => ({ name, is_directory: true, size_bytes: 0, modified_at: at });

let tree: Record<string, FileEntry[]>;
let contents: Record<string, string>;
beforeEach(() => {
  tree = {
    '': [folder('config'), folder('plugins'), file('server.properties', 30), file('a.yml', 5)],
    config: [folder('paper'), file('paper.yml')],
    'config/paper': [file('deep.yml')],
    plugins: [],
  };
  contents = { 'a.yml': 'a: 1\n', 'server.properties': 'motd=hi\r\npvp=true\r\n', 'config/paper.yml': 'x: 1' };
  vi.spyOn(api, 'subscribeTaskEvents').mockReturnValue(() => {});
  vi.spyOn(api, 'listFiles').mockImplementation(async (_id, path) => ({ path, entries: tree[path] ?? [] }));
  vi.spyOn(api, 'readFileContent').mockImplementation(async (_id, path) => {
    if (contents[path] === undefined) throw new ApiError(404, 'missing', "That file or folder doesn't exist.");
    return { path, content: contents[path], revision: `rev-${path}`, exists: true };
  });
});
afterEach(() => vi.restoreAllMocks());

const editor = () => screen.getByRole('textbox', { name: 'File content' });
async function openFile(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole('button', { name }));
  await waitFor(() => expect(editor()).toBeEnabled());
}
async function menu(user: ReturnType<typeof userEvent.setup>, name: string, action: string | RegExp) {
  await user.click(await screen.findByRole('button', { name: `More actions for ${name}` }));
  await user.click(await screen.findByRole('menuitem', { name: action }));
}
const outcome = (path: string, status: FileOutcome['status'], extra: Partial<FileOutcome> = {}): FileOutcome => ({ path, status, ...extra });

describe('editing in tabs', () => {
  it('keeps unsaved text while other files and folders are opened', async () => {
    const user = userEvent.setup();
    const dirty = vi.fn();
    render(<FileManager server={server} onDirtyChange={dirty} />);
    await openFile(user, 'a.yml');
    await user.type(editor(), 'b: 2');
    expect(dirty).toHaveBeenLastCalledWith(true);
    await openFile(user, 'server.properties');
    expect(editor()).toHaveValue('motd=hi\npvp=true\n');
    await user.click(screen.getByRole('button', { name: 'Plugins' }));
    await user.click(screen.getByRole('tab', { name: /a\.yml/ }));
    expect(editor()).toHaveValue('a: 1\nb: 2');
  });

  it('keeps unsaved text behind the NBT editor', async () => {
    tree[''].push(file('level.dat'));
    vi.spyOn(nbtApi, 'read').mockReturnValue(new Promise(() => {}));
    const user = userEvent.setup();
    render(<FileManager server={server} />);
    await openFile(user, 'a.yml');
    const field = editor();
    fireEvent.change(field, { target: { value: 'edited' } });
    await user.click(screen.getByRole('button', { name: 'level.dat' }));
    expect(await screen.findByRole('region', { name: 'NBT editor' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'File content' })).not.toBeInTheDocument();
    expect(field).toHaveValue('edited');
  });

  it('reviews with the save shortcut and writes the original line endings', async () => {
    const write = vi.spyOn(api, 'writeFileContent').mockResolvedValue({ ...file('server.properties'), revision: 'next' });
    const user = userEvent.setup();
    render(<FileManager server={server} />);
    await openFile(user, 'server.properties');
    await user.keyboard('{Control>}s{/Control}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.change(editor(), { target: { value: 'motd=hi\npvp=false\n' } });
    await user.keyboard('{Control>}s{/Control}');
    const dialog = await screen.findByRole('dialog', { name: 'Review changes' });
    expect(within(dialog).getByText('pvp=true')).toBeInTheDocument();
    expect(within(dialog).getByText('pvp=false')).toBeInTheDocument();
    expect(write).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Save file' }));
    expect(write).toHaveBeenCalledWith('s', 'server.properties', 'motd=hi\r\npvp=false\r\n', 'rev-server.properties');
    expect(await screen.findByRole('status')).toHaveTextContent('Saved server.properties.');
  });

  it('finds text and steps through matches', async () => {
    contents['a.yml'] = 'port: 1\nPort: 2\nother: 3';
    const user = userEvent.setup();
    render(<FileManager server={server} />);
    await openFile(user, 'a.yml');
    editor().focus();
    await user.keyboard('{Control>}f{/Control}');
    await user.type(screen.getByRole('textbox', { name: 'Find in file' }), 'port');
    expect(screen.getByRole('status')).toHaveTextContent('1 of 2');
    await user.keyboard('{Enter}');
    expect(screen.getByRole('status')).toHaveTextContent('2 of 2');
    await user.keyboard('{Escape}');
    expect(editor()).toHaveFocus();
    expect((editor() as HTMLTextAreaElement).selectionStart).toBe(8);
  });

  it('is read-only without write permission', async () => {
    const user = userEvent.setup();
    renderWithUser(<FileManager server={server} />, { ...adminUser, role: 'viewer', permissions: ['files.read'] });
    await openFile(user, 'a.yml');
    expect(editor()).toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: 'Review changes' })).not.toBeInTheDocument();
  });
});

describe('version history', () => {
  it('compares a version, then restores it through review', async () => {
    vi.spyOn(api, 'listFileVersions').mockResolvedValue({ versions: [
      { id: 2, revision: 'rev-a.yml', size_bytes: 5, saved_at: at, current: true },
      { id: 1, revision: 'old', size_bytes: 6, saved_at: at, current: false },
    ] });
    vi.spyOn(api, 'readFileVersion').mockResolvedValue({ path: 'a.yml', content: 'a: 0\r\n', revision: 'old', exists: true });
    const write = vi.spyOn(api, 'writeFileContent').mockResolvedValue({ ...file('a.yml'), revision: 'next' });
    const user = userEvent.setup();
    render(<FileManager server={server} />);
    await menu(user, 'a.yml', 'Version history');
    const history = await screen.findByRole('dialog', { name: 'Version history' });
    await user.click((await within(history).findAllByRole('button', { name: /^Compare/ }))[1]);
    expect(await screen.findByText('a: 0')).toBeInTheDocument();
    expect(api.readFileVersion).toHaveBeenCalledWith('s', 'a.yml', 1);
    await user.click(screen.getByRole('button', { name: 'Restore version' }));
    expect(write).not.toHaveBeenCalled();
    await user.click(within(await screen.findByRole('dialog', { name: 'Review changes' })).getByRole('button', { name: 'Save file' }));
    expect(write).toHaveBeenCalledWith('s', 'a.yml', 'a: 0\r\n', 'rev-a.yml');
  });

  it('collapses unchanged lines and names format-only changes', () => {
    const lines = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`);
    const { rerender } = render(<FileChanges before={lines.join('\n')} after={lines.join('\n').replace('line 20', 'edited')} />);
    expect(screen.getByText('line 20')).toBeInTheDocument();
    expect(screen.getByText('edited')).toBeInTheDocument();
    expect(screen.getByText('16 unchanged lines')).toBeInTheDocument();
    expect(screen.queryByText('line 5')).not.toBeInTheDocument();
    rerender(<FileChanges before={'a\r\n'} after={'a\n'} />);
    expect(screen.getByText('Only the line endings or encoding differ.')).toBeInTheDocument();
  });
});

describe('copy, move and recovery', () => {
  it('moves an open file and settles a name collision', async () => {
    const transfer = vi.spyOn(api, 'transferFiles')
      .mockResolvedValueOnce({ results: [outcome('a.yml', 'conflict', { target: 'config/a.yml' })] })
      .mockResolvedValueOnce({ results: [outcome('a.yml', 'done', { target: 'config/a (2).yml' })] });
    const write = vi.spyOn(api, 'writeFileContent').mockResolvedValue({ ...file('a.yml'), revision: 'next' });
    const user = userEvent.setup();
    render(<FileManager server={server} />);
    await openFile(user, 'a.yml');
    fireEvent.change(editor(), { target: { value: 'edited' } });
    await menu(user, 'a.yml', 'Move to…');
    const dialog = await screen.findByRole('dialog', { name: 'Move "a.yml"' });
    await user.click(await within(dialog).findByRole('button', { name: 'config' }));
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Move here' })).toBeEnabled());
    await user.click(within(dialog).getByRole('button', { name: 'Move here' }));
    expect(transfer).toHaveBeenLastCalledWith('s', 'move', { paths: ['a.yml'], dest: 'config', on_conflict: 'fail' });
    await user.click(await within(dialog).findByRole('button', { name: 'Keep both' }));
    expect(transfer).toHaveBeenLastCalledWith('s', 'move', { paths: ['a.yml'], dest: 'config', on_conflict: 'keep_both' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Review changes' }));
    await user.click(await screen.findByRole('button', { name: 'Save file' }));
    expect(write).toHaveBeenCalledWith('s', 'config/a (2).yml', 'edited', 'rev-a.yml');
  });

  it('shows which items failed and does not offer a folder inside itself', async () => {
    vi.spyOn(api, 'transferFiles').mockResolvedValue({ results: [outcome('config', 'failed', { message: 'Stop the server first.' })] });
    const user = userEvent.setup();
    render(<FileManager server={server} />);
    await menu(user, 'config', 'Copy to…');
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Copy here' })).toBeEnabled());
    await user.click(within(dialog).getByRole('button', { name: 'Copy here' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('config: Stop the server first.');
    await user.click(within(dialog).getByRole('button', { name: 'config' }));
    await within(dialog).findByText(/can’t go inside itself/);
    expect(within(dialog).getByRole('button', { name: 'Copy here' })).toBeDisabled();
  });

  it('keeps failed items visible and retryable after settling another item', async () => {
    const transfer = vi.spyOn(api, 'transferFiles')
      .mockResolvedValueOnce({ results: [
        outcome('a.yml', 'failed', { message: 'Stop the server first.' }),
        outcome('server.properties', 'conflict', { target: 'config/server.properties' }),
      ] })
      .mockResolvedValueOnce({ results: [outcome('server.properties', 'done', { target: 'config/server (2).properties' })] })
      .mockResolvedValueOnce({ results: [outcome('a.yml', 'done', { target: 'config/a.yml' })] });
    const close = vi.fn();
    const user = userEvent.setup();
    render(<TransferDialog
      serverId="s"
      operation="move"
      paths={['a.yml', 'server.properties']}
      initialFolder="config"
      replacementError={() => null}
      onResults={() => {}}
      onClose={close}
    />);
    const moveHere = () => screen.getByRole('button', { name: 'Move here' });
    await waitFor(() => expect(moveHere()).toBeEnabled());
    await user.click(moveHere());
    await user.click(await screen.findByRole('button', { name: 'Keep both' }));
    expect(await screen.findByText('a.yml: Stop the server first.')).toBeInTheDocument();
    expect(close).not.toHaveBeenCalled();
    await user.click(moveHere());
    expect(transfer).toHaveBeenLastCalledWith('s', 'move', { paths: ['a.yml'], dest: 'config', on_conflict: 'fail' });
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([false, true])('handles replacement with an open destination (dirty=%s)', async (dirty) => {
    tree.config.push(file('a.yml'));
    contents['config/a.yml'] = 'previous destination';
    const transfer = vi.spyOn(api, 'transferFiles')
      .mockResolvedValueOnce({ results: [outcome('a.yml', 'conflict', { target: 'config/a.yml' })] })
      .mockResolvedValueOnce({ results: [outcome('a.yml', 'done', { target: 'config/a.yml', replaced_trash_id: 't1' })] });
    const user = userEvent.setup();
    render(<FileManager server={server} />);
    await user.click(await screen.findByRole('button', { name: 'Configs' }));
    await openFile(user, 'a.yml');
    if (dirty) fireEvent.change(editor(), { target: { value: 'destination draft' } });
    await user.click(screen.getByRole('button', { name: 'server root' }));
    await openFile(user, 'a.yml');
    fireEvent.change(editor(), { target: { value: 'source draft' } });
    await menu(user, 'a.yml', 'Move to…');
    const dialog = await screen.findByRole('dialog', { name: 'Move "a.yml"' });
    await user.click(await within(dialog).findByRole('button', { name: 'config' }));
    const moveHere = within(dialog).getByRole('button', { name: 'Move here' });
    await waitFor(() => expect(moveHere).toBeEnabled());
    await user.click(moveHere);
    await user.click(await within(dialog).findByRole('button', { name: 'Replace' }));
    if (dirty) {
      expect(await within(dialog).findByText(/Finish or discard the unsaved edits/)).toHaveTextContent('config/a.yml');
      expect(transfer).toHaveBeenCalledOnce();
    } else {
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(screen.getAllByRole('tab')).toHaveLength(1);
      expect(editor()).toHaveValue('source draft');
    }
  });

  it('undoes a move to the trash', async () => {
    vi.spyOn(api, 'trashFiles').mockResolvedValue({ results: [outcome('a.yml', 'done', { trash_id: 't1' })] });
    const restore = vi.spyOn(api, 'restoreTrash').mockResolvedValue({ results: [outcome('a.yml', 'done', { target: 'a.yml' })] });
    const user = userEvent.setup();
    render(<FileManager server={server} />);
    await menu(user, 'a.yml', 'Move to trash');
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Move to trash' }));
    await user.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(restore).toHaveBeenCalledWith('s', ['t1']);
    expect(await screen.findByText('Restored "a.yml" from the trash.')).toBeInTheDocument();
  });

  it('restores from Recovery with an explicit choice when the name is taken', async () => {
    tree[''].push(folder('.mcm-world-trash'));
    vi.spyOn(api, 'listTrash').mockResolvedValue({ entries: [{ id: 't1', path: 'plugins/x', is_directory: true, size_bytes: 9, deleted_at: at }] });
    const restore = vi.spyOn(api, 'restoreTrash')
      .mockResolvedValueOnce({ results: [outcome('plugins/x', 'conflict', { target: 'plugins/x' })] })
      .mockResolvedValueOnce({ results: [outcome('plugins/x', 'done', { target: 'plugins/x (2)' })] });
    const purge = vi.spyOn(api, 'purgeTrash').mockResolvedValue({ ok: true });
    const user = userEvent.setup();
    render(<FileManager server={server} />);
    await screen.findByRole('button', { name: 'a.yml' });
    await user.click(screen.getByRole('button', { name: 'Recovery' }));
    await user.click(await screen.findByRole('button', { name: 'Restore plugins/x' }));
    await user.click(await screen.findByRole('button', { name: 'Keep both' }));
    expect(restore).toHaveBeenLastCalledWith('s', ['t1'], 'keep_both');
    expect(await screen.findByText('Restored plugins/x (2).')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Permanently delete plugins/x' }));
    expect(purge).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Delete permanently' }));
    await waitFor(() => expect(purge).toHaveBeenCalledWith('s', 't1'));
    await user.click(await screen.findByRole('button', { name: 'Deleted worlds' }));
    await waitFor(() => expect(api.listFiles).toHaveBeenLastCalledWith('s', '.mcm-world-trash'));
  });

  it('restores an NBT backup over the original', async () => {
    const backup = 'level.dat.mcm-nbt-3f0c5e0e-52a5-4bd5-9b63-a1a7a5a1d7a4.bak';
    tree[''].push(file(backup));
    const transfer = vi.spyOn(api, 'transferFiles').mockResolvedValue({ results: [outcome(backup, 'done', { target: 'level.dat' })] });
    const user = userEvent.setup();
    render(<FileManager server={server} />);
    await menu(user, backup, 'Restore level.dat');
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Restore' }));
    expect(transfer).toHaveBeenCalledWith('s', 'copy', { paths: [backup], dest: '', name: 'level.dat', on_conflict: 'replace' });
  });

  it('asks before an upload replaces files', async () => {
    const upload = vi.spyOn(api, 'uploadFiles').mockResolvedValue([]);
    const user = userEvent.setup();
    render(<FileManager server={server} />);
    await screen.findByRole('button', { name: 'a.yml' });
    await user.upload(screen.getByLabelText('Upload files'), [new File(['x'], 'a.yml'), new File(['y'], 'new.txt')]);
    const dialog = await screen.findByRole('dialog', { name: 'Replace existing files' });
    expect(dialog).toHaveTextContent('a.yml');
    expect(dialog).not.toHaveTextContent('new.txt');
    expect(upload).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Replace 1 item' }));
    await waitFor(() => expect(upload).toHaveBeenCalled());
  });
});

describe('browsing', () => {
  it('loads tree folders when they are first expanded', async () => {
    const user = userEvent.setup();
    render(<FileManager server={server} />);
    const config = await screen.findByRole('treeitem', { name: 'config' });
    expect(api.listFiles).toHaveBeenCalledTimes(1);
    config.focus();
    await user.keyboard('{ArrowRight}');
    expect(await screen.findByRole('treeitem', { name: 'paper' })).toHaveAttribute('aria-level', '2');
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('treeitem', { name: 'paper' })).toHaveFocus();
    await user.keyboard('{ArrowLeft}{ArrowLeft}{ArrowRight}');
    expect(api.listFiles).toHaveBeenCalledTimes(2);
  });

  it('sorts, and never acts on entries the filter hides', async () => {
    const user = userEvent.setup();
    render(<FileManager server={server} />);
    await screen.findByRole('button', { name: 'a.yml' });
    const names = () => screen.getAllByRole('checkbox', { name: /^Select (?!all )/ }).map((box) => box.getAttribute('aria-label'));
    await user.click(screen.getByRole('button', { name: 'Sort by size' }));
    expect(names()).toEqual(['Select config', 'Select plugins', 'Select a.yml', 'Select server.properties']);
    await user.click(screen.getByRole('button', { name: 'Sort by size, ascending' }));
    expect(names().slice(2)).toEqual(['Select server.properties', 'Select a.yml']);
    await user.click(screen.getByRole('checkbox', { name: 'Select all (4)' }));
    await user.type(screen.getByRole('searchbox', { name: 'Filter this folder' }), 'a.y');
    expect(names()).toEqual(['Select a.yml']);
    expect(screen.getByRole('button', { name: 'Move to trash (1)' })).toBeInTheDocument();
  });

  it('follows the page address in both directions', async () => {
    let navigate!: (location: FileLocation) => void;
    const changes = vi.fn();
    function Page() {
      const [location, setLocation] = useState<FileLocation>({ path: 'config', file: 'config/paper.yml' });
      navigate = setLocation;
      return <FileManager server={server} location={location} onLocationChange={(next, options) => { changes(next, options); setLocation(next); }} />;
    }
    const user = userEvent.setup();
    render(<Page />);
    await waitFor(() => expect(editor()).toHaveValue('x: 1'));
    expect(changes).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('button', { name: 'paper' }));
    expect(changes).toHaveBeenLastCalledWith({ path: 'config/paper', file: 'config/paper.yml' }, { replace: false });
    fireEvent.change(editor(), { target: { value: 'edited' } });
    // Back to a page without a file: the edit waits in its tab.
    act(() => navigate({}));
    expect(await screen.findByRole('button', { name: 'a.yml' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'File content' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: /paper\.yml/ }));
    expect(editor()).toHaveValue('edited');
    expect(changes).toHaveBeenLastCalledWith({ path: undefined, file: 'config/paper.yml' }, { replace: true });
  });
});
