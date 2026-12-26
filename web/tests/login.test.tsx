import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../src/api/client';
import { routeTree } from '../src/routeTree.gen';

vi.mock('../src/styles/index.css', () => ({}));

const me = { id: 'admin-1', email: 'admin@example.com' };
const setAuthenticated = vi.fn();

vi.mock('../src/lib/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/auth')>();
  return {
    ...actual,
    AuthProvider: ({ children }: { children: React.ReactNode }) => (
      <actual.AuthContext.Provider
        value={{ status: 'unauthenticated', user: null, refresh: vi.fn(), logout: vi.fn(), setAuthenticated }}
      >
        {children}
      </actual.AuthContext.Provider>
    ),
  };
});

function renderLogin() {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ['/login'] }),
    defaultPendingMinMs: 0,
  });
  render(<RouterProvider router={router} />);
  return router;
}

async function submitPassword(user: ReturnType<typeof userEvent.setup>) {
  await user.type(await screen.findByLabelText('Email'), me.email);
  await user.type(screen.getByLabelText('Password'), 'password123');
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
}

describe('Two-factor sign-in', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setAuthenticated.mockReset();
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  });

  it('asks for a code and only signs in once the server accepts it', async () => {
    const user = userEvent.setup();
    const login = vi.spyOn(api, 'login')
      .mockResolvedValueOnce({ '2fa_required': true })
      .mockRejectedValueOnce(new ApiError(401, 'invalid or missing totp code'))
      .mockResolvedValueOnce(me);
    renderLogin();
    await submitPassword(user);

    const code = await screen.findByLabelText('6-digit code');
    expect(code).toHaveFocus();
    expect(code).toHaveAttribute('inputmode', 'numeric');
    expect(code).toHaveAttribute('autocomplete', 'one-time-code');
    expect(setAuthenticated).not.toHaveBeenCalled();

    await user.type(code, '111111');
    await user.click(screen.getByRole('button', { name: 'Verify code' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That code is not correct.');
    expect(setAuthenticated).not.toHaveBeenCalled();
    expect(code).toHaveFocus();

    await user.keyboard('222 222{Enter}');
    await waitFor(() => expect(setAuthenticated).toHaveBeenCalledWith(me));
    expect(login.mock.calls).toEqual([
      [me.email, 'password123', undefined],
      [me.email, 'password123', '111111'],
      [me.email, 'password123', '222222'],
    ]);
  });

  it('explains rate limiting and lets the person change account', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'login')
      .mockResolvedValueOnce({ '2fa_required': true })
      .mockRejectedValueOnce(new ApiError(429, 'too many login attempts, try again later'));
    renderLogin();
    await submitPassword(user);
    await user.type(await screen.findByLabelText('6-digit code'), '111111');
    await user.click(screen.getByRole('button', { name: 'Verify code' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many sign-in attempts.');

    await user.click(screen.getByRole('button', { name: 'Use a different account' }));
    expect(screen.getByLabelText('Email')).toHaveValue(me.email);
    expect(screen.getByLabelText('Password')).toHaveValue('');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(setAuthenticated).not.toHaveBeenCalled();
  });

  it('explains a blank code instead of sending it', async () => {
    const user = userEvent.setup();
    const login = vi.spyOn(api, 'login').mockResolvedValue({ '2fa_required': true });
    renderLogin();
    await submitPassword(user);
    await user.type(await screen.findByLabelText('6-digit code'), '   ');
    await user.click(screen.getByRole('button', { name: 'Verify code' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter the 6-digit code');
    expect(login).toHaveBeenCalledTimes(1);
  });
});

describe('api.login', () => {
  it('sends the code as totp_code', async () => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    document.cookie = 'mcm_csrf=token';
    const fetch = vi.spyOn(window, 'fetch').mockResolvedValue(new Response('{"2fa_required":true}', { status: 202 }));
    await expect(api.login(me.email, 'password123', '123456')).resolves.toEqual({ '2fa_required': true });
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
      email: me.email, password: 'password123', totp_code: '123456',
    });
    document.cookie = 'mcm_csrf=; path=/; max-age=0';
  });
});
