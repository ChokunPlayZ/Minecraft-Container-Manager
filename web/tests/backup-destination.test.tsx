import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../src/api/client';
import type { BackupDestination, Drive } from '../src/api/types';
import { BackupDestinationSettings } from '../src/components/backup-destination-settings';

const data: Drive = { path: '/', device: '/dev/sda2', fs_type: 'ext4', total_bytes: 1000, used_bytes: 400, available_bytes: 500, read_only: false, boot: false, holds_data: true, holds_backups: true };
const usb: Drive = { ...data, path: '/mnt/usb', device: '/dev/sdb1', holds_data: false, holds_backups: false };
const initial: BackupDestination = { path: '/data/backups', default_path: '/data/backups', custom: false, drives: [data, usb, { ...usb, path: '/mnt/iso', read_only: true }] };
const custom: BackupDestination = { ...initial, path: '/mnt/usb/mcm-backups', custom: true, drives: [{ ...data, holds_backups: false }, { ...usb, holds_backups: true }] };

afterEach(() => vi.restoreAllMocks());

describe('backup destination settings', () => {
  it('moves new backups to a selected drive and back to the default', async () => {
    vi.spyOn(api, 'getBackupDestination').mockResolvedValue(initial);
    const save = vi.spyOn(api, 'saveBackupDestination').mockResolvedValueOnce(custom).mockResolvedValueOnce(initial);
    render(<BackupDestinationSettings />);
    const input = await screen.findByLabelText('Backup folder');
    expect(input).toHaveValue('/data/backups');
    expect(screen.getByText(/on the same drive/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save destination' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Use /mnt/iso for backups' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Use /mnt/usb for backups' }));
    expect(input).toHaveValue('/mnt/usb/mcm-backups');
    expect(save).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Save destination' }));
    expect(await screen.findByRole('status')).toHaveTextContent('/mnt/usb/mcm-backups');
    expect(save).toHaveBeenLastCalledWith('/mnt/usb/mcm-backups');
    expect(screen.queryByText(/on the same drive/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Use default folder' }));
    await waitFor(() => expect(input).toHaveValue('/data/backups'));
    expect(save).toHaveBeenLastCalledWith('');
  });

  it('keeps the entered folder when saving fails', async () => {
    vi.spyOn(api, 'getBackupDestination').mockResolvedValue(initial);
    vi.spyOn(api, 'saveBackupDestination').mockRejectedValue(new ApiError(400, 'Request failed', 'The panel cannot write to that folder.'));
    render(<BackupDestinationSettings />);
    const input = await screen.findByLabelText('Backup folder');
    await userEvent.clear(input); await userEvent.type(input, '/mnt/locked');
    await userEvent.click(screen.getByRole('button', { name: 'Save destination' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The panel cannot write to that folder.');
    expect(input).toHaveValue('/mnt/locked');
  });

  it('lists boot partitions without offering them for backups', async () => {
    vi.spyOn(api, 'getBackupDestination').mockResolvedValue({ ...initial, drives: [data, usb, { ...usb, path: '/boot/efi', boot: true }] });
    render(<BackupDestinationSettings />);
    expect(await screen.findByText('/boot/efi')).toBeInTheDocument();
    expect(screen.getByText('Boot')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use /mnt/usb for backups' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Use /boot/efi for backups' })).not.toBeInTheDocument();
  });

  it('offers the command that grants access', async () => {
    const command = 'sudo mkdir /mnt/usb/mcm && sudo chown 1000 /mnt/usb/mcm';
    vi.spyOn(api, 'getBackupDestination').mockResolvedValue(initial);
    vi.spyOn(api, 'saveBackupDestination').mockRejectedValue(new ApiError(400, 'denied', 'denied', 'invalid_backup_destination', command));
    const user = userEvent.setup();
    render(<BackupDestinationSettings />);
    const input = await screen.findByLabelText('Backup folder');
    await user.clear(input); await user.type(input, '/mnt/usb/mcm');
    await user.click(screen.getByRole('button', { name: 'Save destination' }));
    expect(await screen.findByText(command)).toBeInTheDocument();
    // Plain HTTP has no clipboard access, so the command is selected instead.
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('blocked'));
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(window.getSelection()?.toString()).toBe(command));
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
    expect(await navigator.clipboard.readText()).toBe(command);
    await user.type(input, '2');
    expect(screen.queryByText(command)).not.toBeInTheDocument();
  });

  it('reports a disconnected drive and allows saving it again', async () => {
    vi.spyOn(api, 'getBackupDestination').mockResolvedValue({ ...custom, error: 'the drive is not mounted' });
    render(<BackupDestinationSettings />);
    expect(await screen.findByRole('alert')).toHaveTextContent('the drive is not mounted');
    expect(screen.getByRole('button', { name: 'Save destination' })).toBeEnabled();
  });

  it('retries after loading fails', async () => {
    vi.spyOn(api, 'getBackupDestination').mockRejectedValueOnce(new Error('offline')).mockResolvedValue(initial);
    render(<BackupDestinationSettings />);
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByLabelText('Backup folder')).toBeEnabled();
  });
});
