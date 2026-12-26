import { screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../src/api/client';
import * as modrinth from '../src/api/modrinth';
import type { InstalledModpack, Server } from '../src/api/types';
import { CreateServerDialog } from '../src/components/create-server-dialog';
import { ModJarPickerDialog } from '../src/components/mod-jar-picker-dialog';
import { ModpacksPanel } from '../src/components/modpacks-panel';
import { ModsPanel } from '../src/components/mods-panel';
import { renderWithAdmin } from '../src/test/auth';

const server = { id: 's', name: 'S', server_type: 'fabric', version: '1.21.1', state: 'stopped', extra_ports: [] } as unknown as Server;
const rejected = () => Promise.reject(new ApiError(400, 'invalid_request', 'Bad archive'));

// Opens the chooser from the keyboard, then picks the same file twice.
async function expectKeyboardUpload(user: UserEvent, buttonName: RegExp, inputLabel: string, fileName: string, upload: unknown) {
  const button = await screen.findByRole('button', { name: buttonName });
  const input = screen.getByLabelText<HTMLInputElement>(inputLabel);
  const open = vi.spyOn(input, 'click');
  button.focus();
  expect(button).toHaveFocus();
  expect(button.className).toContain('focus-visible:ring-2');
  await user.keyboard('{Enter}');
  expect(open).toHaveBeenCalled();

  const file = new File(['x'], fileName);
  await user.upload(input, file);
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
  // Progress can replace the controls while an upload runs, so look them up again.
  await user.upload(await screen.findByLabelText(inputLabel), file);
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
}

describe('file upload buttons', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(api, 'getInstalledModpack').mockResolvedValue({ installed: false, modpack: null });
  });

  it('uploads a mod jar', async () => {
    vi.spyOn(api, 'mods').mockResolvedValue({ type: 'mods', items: [] } as never);
    const upload = vi.spyOn(api, 'uploadMod').mockImplementation(rejected);
    renderWithAdmin(<ModsPanel server={server} />);
    await expectKeyboardUpload(userEvent.setup(), /^Choose file$/, 'Upload a JAR', 'a.jar', upload);
  });

  it('uploads a replacement jar', async () => {
    vi.spyOn(api, 'getModAvailableVersions').mockResolvedValue([]);
    vi.spyOn(modrinth, 'getProjectVersions').mockResolvedValue([]);
    const upload = vi.spyOn(api, 'uploadMod').mockImplementation(rejected);
    renderWithAdmin(<ModJarPickerDialog isOpen server={server} mod={{ name: 'a', file: 'a.jar', enabled: true }} onClose={vi.fn()} onUpdated={vi.fn()} />);
    await expectKeyboardUpload(userEvent.setup(), /Choose \.jar File/, 'Upload replacement .jar', 'b.jar', upload);
  });

  it('inspects a modpack for a new server', async () => {
    vi.spyOn(api, 'javaVersions').mockResolvedValue([]);
    vi.spyOn(api, 'availablePorts').mockResolvedValue({ available: [], used: [] });
    vi.spyOn(api, 'listServers').mockResolvedValue([]);
    vi.spyOn(api, 'jarVersions').mockResolvedValue([]);
    const inspect = vi.spyOn(api, 'inspectModpackUpload').mockImplementation(rejected);
    const user = userEvent.setup();
    renderWithAdmin(<CreateServerDialog onCreated={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: /create server/i }));
    await user.click(screen.getByRole('button', { name: /From Modpack/i }));
    await expectKeyboardUpload(user, /Choose or drop modpack archive/, 'Modpack archive', 'p.mrpack', inspect);
  });

  it.each([
    ['without a release list', /Choose Update File/, []],
    ['below the release list', /Upload Update File/, [{ id: 'v', name: 'v', version_number: 'v', game_versions: ['1.21.1'], loaders: ['fabric'], files: [{ url: 'u', filename: 'p.mrpack' }] }]],
  ])('uploads a modpack update %s', async (_case, buttonName, versions) => {
    vi.spyOn(api, 'getInstalledModpack').mockResolvedValue({
      installed: true,
      modpack: { name: 'Pack', format: 'modrinth', source: 'modrinth', project_id: 'pack', installed_files: [] } as unknown as InstalledModpack,
    });
    vi.spyOn(modrinth, 'getProjectVersions').mockResolvedValue(versions as never);
    const inspect = vi.spyOn(api, 'inspectModpackFile').mockImplementation(rejected);
    const view = renderWithAdmin(<ModpacksPanel server={server} />);
    await within(view.container).findByRole('button', { name: buttonName });
    await expectKeyboardUpload(userEvent.setup(), buttonName, 'Modpack update file', 'p.mrpack', inspect);
  });
});
