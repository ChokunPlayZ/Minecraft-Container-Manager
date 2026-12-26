import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../src/api/client';
import { credentialToJSON, parseCreationOptions, parseRequestOptions, passkeyUnavailableReason } from '../src/lib/webauthn';
import { routeTree } from '../src/routeTree.gen';

vi.mock('../src/styles/index.css', () => ({}));

const me = { id: 'admin-1', email: 'admin@example.com' };
const auth = { status: 'unauthenticated', setAuthenticated: vi.fn() };

vi.mock('../src/lib/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/auth')>();
  return {
    ...actual,
    AuthProvider: ({ children }: { children: React.ReactNode }) => (
      <actual.AuthContext.Provider
        value={{
          status: auth.status as 'unauthenticated' | 'authenticated',
          user: auth.status === 'authenticated' ? me : null,
          refresh: vi.fn(),
          logout: vi.fn(),
          setAuthenticated: auth.setAuthenticated,
        }}
      >
        {children}
      </actual.AuthContext.Provider>
    ),
  };
});

const bytes = (text: string) => new TextEncoder().encode(text).buffer;
const text = (buffer: BufferSource) => new TextDecoder().decode(buffer);
// base64url of "challenge", "user-1" and "cred-1".
const creation = {
  rp: { id: 'localhost', name: 'MCM' },
  user: { id: 'dXNlci0x', name: me.email, displayName: me.email },
  challenge: 'Y2hhbGxlbmdl',
  pubKeyCredParams: [{ type: 'public-key' as const, alg: -7 }],
  excludeCredentials: [{ type: 'public-key' as const, id: 'Y3JlZC0x' }],
};

const get = vi.fn();
const create = vi.fn();

function stubBrowser(statics: object = {}) {
  vi.stubGlobal('PublicKeyCredential', Object.assign(class {}, statics));
  Object.defineProperty(navigator, 'credentials', { configurable: true, value: { get, create } });
}

// A credential without toJSON, as older browsers return it.
const assertion = {
  id: 'Y3JlZC0x',
  rawId: bytes('cred-1'),
  type: 'public-key',
  getClientExtensionResults: () => ({}),
  response: {
    clientDataJSON: bytes('client'),
    authenticatorData: bytes('data'),
    signature: bytes('sig'),
    userHandle: bytes('user-1'),
  },
};

function renderAt(path: string) {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
    defaultPendingMinMs: 0,
  });
  render(<RouterProvider router={router} />);
  return router;
}

beforeEach(() => {
  vi.restoreAllMocks();
  get.mockReset();
  create.mockReset();
  auth.status = 'unauthenticated';
  auth.setAuthenticated.mockReset();
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  stubBrowser();
});

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'credentials');
});

describe('passkey option decoding', () => {
  it('decodes base64url fields when the browser has no JSON helpers', () => {
    const options = parseCreationOptions(creation);
    expect(text(options.challenge)).toBe('challenge');
    expect(text(options.user.id)).toBe('user-1');
    expect(text(options.excludeCredentials![0].id)).toBe('cred-1');
    expect(options.rp).toEqual(creation.rp);
    const request = parseRequestOptions({ challenge: 'Y2hhbGxlbmdl', userVerification: 'required' });
    expect(text(request.challenge)).toBe('challenge');
    expect(request.userVerification).toBe('required');
  });

  it('prefers the browser JSON helpers', () => {
    const parsed = { challenge: bytes('native') };
    const parseCreationOptionsFromJSON = vi.fn(() => parsed);
    stubBrowser({ parseCreationOptionsFromJSON });
    expect(parseCreationOptions(creation)).toBe(parsed);
    expect(parseCreationOptionsFromJSON).toHaveBeenCalledWith(creation);
  });

  it('serialises a credential without toJSON', () => {
    expect(credentialToJSON(assertion as unknown as PublicKeyCredential)).toEqual({
      id: 'Y3JlZC0x',
      rawId: 'Y3JlZC0x',
      type: 'public-key',
      clientExtensionResults: {},
      response: { clientDataJSON: 'Y2xpZW50', authenticatorData: 'ZGF0YQ', signature: 'c2ln', userHandle: 'dXNlci0x' },
    });
  });

  it('rejects insecure origins', () => {
    vi.stubGlobal('isSecureContext', false);
    expect(passkeyUnavailableReason()).toMatch(/HTTPS/);
  });
});

describe('passkey sign-in', () => {
  const begin = { login_id: 'login-1', options: { publicKey: { challenge: 'Y2hhbGxlbmdl' }, mediation: 'conditional' as const } };

  it('signs in through a modal prompt', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'passkeyLoginBegin').mockResolvedValue(begin);
    const finish = vi.spyOn(api, 'passkeyLoginFinish').mockResolvedValue({ ok: true });
    vi.spyOn(api, 'me').mockResolvedValue(me);
    get.mockResolvedValue(assertion);
    renderAt('/login');
    await user.click(await screen.findByRole('button', { name: 'Sign in with a passkey' }));
    await waitFor(() => expect(auth.setAuthenticated).toHaveBeenCalledWith(me));
    expect(get.mock.calls[0][0]).not.toHaveProperty('mediation');
    expect(text(get.mock.calls[0][0].publicKey.challenge)).toBe('challenge');
    expect(finish).toHaveBeenCalledWith('login-1', expect.objectContaining({ id: 'Y3JlZC0x' }));
  });

  it('stays quiet when the prompt is cancelled and reports a rejected passkey', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'passkeyLoginBegin').mockResolvedValue(begin);
    const finish = vi.spyOn(api, 'passkeyLoginFinish').mockRejectedValue(new ApiError(401, 'passkey verification failed'));
    get.mockRejectedValueOnce(new DOMException('dismissed', 'NotAllowedError')).mockResolvedValueOnce(assertion);
    renderAt('/login');
    const button = await screen.findByRole('button', { name: 'Sign in with a passkey' });
    await user.click(button);
    await waitFor(() => expect(button).toBeEnabled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(finish).not.toHaveBeenCalled();
    await user.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('passkey verification failed');
    expect(auth.setAuthenticated).not.toHaveBeenCalled();
  });

  it('hides the button when the browser has no WebAuthn', async () => {
    vi.stubGlobal('PublicKeyCredential', undefined);
    renderAt('/login');
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Sign in with a passkey' })).not.toBeInTheDocument();
  });
});

describe('passkey registration', () => {
  it('unwraps and decodes the server options', async () => {
    const user = userEvent.setup();
    auth.status = 'authenticated';
    window.localStorage.setItem('mcm-mock', 'true');
    vi.spyOn(api, 'totpStatus').mockResolvedValue({ totp_enabled: false });
    vi.spyOn(api, 'passkeyList').mockResolvedValue([]);
    vi.spyOn(api, 'passkeyRegisterBegin').mockResolvedValue({ registration_id: 'reg-1', options: { publicKey: creation } });
    const finish = vi.spyOn(api, 'passkeyRegisterFinish').mockResolvedValue({ ok: true });
    create.mockResolvedValue({ toJSON: () => ({ id: 'Y3JlZC0x' }) });
    renderAt('/user-settings');
    await user.click(await screen.findByRole('button', { name: 'Add passkey' }));
    expect(await screen.findByText('Passkey added.')).toBeVisible();
    const { publicKey } = create.mock.calls[0][0];
    expect(text(publicKey.challenge)).toBe('challenge');
    expect(text(publicKey.user.id)).toBe('user-1');
    expect(finish).toHaveBeenCalledWith('reg-1', { id: 'Y3JlZC0x' });
    window.localStorage.clear();
  });
});
