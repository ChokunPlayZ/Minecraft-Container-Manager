import { renderWithAdmin as render } from '../src/test/auth';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../src/api/client';
import { DashboardRoute } from '../src/routes/dashboard';

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => () => ({}),
  Link: ({ children }: any) => <a>{children}</a>,
  useNavigate: () => vi.fn(),
}));
vi.mock('../src/components/require-auth', () => ({ RequireAuth: ({ children }: any) => <>{children}</> }));
vi.mock('../src/components/app-shell', () => ({ AppShell: ({ children }: any) => <>{children}</> }));
vi.mock('../src/components/host-capacity', () => ({ HostCapacity: () => null }));
// The page has two create buttons (header and empty state); both must report here.
vi.mock('../src/components/create-server-dialog', () => ({
  CreateServerDialog: ({ onCreateStart, onError }: { onCreateStart: () => void; onError: (message: string) => void }) => <>
    <button type="button" onClick={() => onError('Install failed')}>Fail create</button>
    <button type="button" onClick={onCreateStart}>Start create</button>
  </>,
}));

beforeEach(() => { vi.spyOn(api, 'listServers').mockResolvedValue([]); });
afterEach(() => vi.restoreAllMocks());

const refresh = async (user: ReturnType<typeof userEvent.setup>) => {
  const button = screen.getByRole('button', { name: 'Refresh servers' });
  await waitFor(() => expect(button).toBeEnabled());
  const calls = vi.mocked(api.listServers).mock.calls.length;
  await user.click(button);
  await waitFor(() => expect(api.listServers).toHaveBeenCalledTimes(calls + 1));
  await waitFor(() => expect(button).toBeEnabled());
};

describe('dashboard errors', () => {
  it.each([0, 1])('keeps the error from create dialog %i through a refresh until it is dismissed', async (dialog) => {
    const user = userEvent.setup();
    render(<DashboardRoute />);
    await screen.findByText('No servers yet');
    await user.click(screen.getAllByRole('button', { name: 'Fail create' })[dialog]);
    await refresh(user);
    expect(screen.getByRole('alert')).toHaveTextContent('Install failed');
    await user.click(screen.getByRole('button', { name: 'Dismiss error' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('clears the action error when a new create attempt starts', async () => {
    const user = userEvent.setup();
    render(<DashboardRoute />);
    await screen.findByText('No servers yet');
    await user.click(screen.getAllByRole('button', { name: 'Fail create' })[0]);
    await user.click(screen.getAllByRole('button', { name: 'Start create' })[1]);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('clears a load error after a successful refresh', async () => {
    vi.mocked(api.listServers).mockRejectedValueOnce(new ApiError(500, 'internal', 'Servers unavailable'));
    const user = userEvent.setup();
    render(<DashboardRoute />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Servers unavailable');
    await refresh(user);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
