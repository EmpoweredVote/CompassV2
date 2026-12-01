import {
  accountsApiBase,
  createAccessTokenHolder,
  purgeStoredTokens,
  takeHashToken,
  signOutSession,
} from '@empoweredvote/ev-ui/session';

// In dev mode (vite dev server), use a relative /api path so requests are
// proxied through Vite to the production API — bypassing CORS. See
// vite.config.js for the proxy config and COMPASSV2-INTEGRATION.md for the
// rationale. In production builds (`vite build`), talk to the prod API
// directly via the absolute URL (https://accounts-api.empowered.vote/api).
export const API_BASE = accountsApiBase(import.meta.env.DEV);

export const AUTH_HUB_URL = 'https://accounts.empowered.vote';

/**
 * ⚠ THE ACCESS TOKEN IS KEPT IN MEMORY ONLY (security audit F6-04).
 *
 * It used to live in localStorage as `ev_token`, where any script on the page
 * could copy it. The accounts API keeps the session in an httpOnly cookie that
 * no script can read, and `/api/auth/session` trades it for a fresh token. So
 * this page asks the cookie on load, on a 401 and every 60s while signed in
 * (CompassContext), and stores nothing.
 *
 * Local dev: the `/api` proxy in vite.config.js stores that cookie for
 * localhost, and "Sign in" opens the local copy of the sign-in page
 * (`/dev-sign-in`, src/main.jsx). No setup.
 */
export const LEGACY_TOKEN_KEYS = ['ev_token'];

export const session = createAccessTokenHolder({ apiBase: API_BASE });

let ready = null;

/**
 * Start-up, once per page: delete what older builds stored, strip any
 * `#access_token=` from the address without using it, then ask the cookie.
 * Every caller shares the one check. Resolves to 'authenticated',
 * 'signed_out' or 'unavailable' (the accounts API could not be reached; that
 * does NOT sign the visitor out).
 */
export function initAuth() {
  ready ??= (async () => {
    purgeStoredTokens(LEGACY_TOKEN_KEYS);
    // Audit F6-05: never accept a token from the address. A fragment carries no proof of who
    // put it there, so a link holding someone else's token would sign the visitor into that
    // account. Strip it (so it does not stay in the address bar, history or analytics) and
    // sign in from the cookie only.
    takeHashToken();
    return (await session.refresh()).status;
  })();
  return ready;
}

/** For tests: forget the start-up check and the token. */
export function resetAuthForTests() {
  ready = null;
  session.clear();
}

export function getToken() {
  return session.get();
}

export function clearToken() {
  session.clear();
}

export function setToken(token) {
  session.set(token);
}

/** The sign-in page: the real one in production, the local copy in dev. */
export function loginUrl(returnUrl = window.location.href) {
  const redirectParam = encodeURIComponent(returnUrl);
  return import.meta.env.DEV
    ? `/dev-sign-in?redirect=${redirectParam}`
    : `${AUTH_HUB_URL}/login?redirect=${redirectParam}`;
}

export function redirectToLogin(returnUrl = window.location.href) {
  window.location.href = loginUrl(returnUrl);
}

/** Sign out: the accounts API clears its cookie, then the page forgets the token. */
export async function signOut() {
  await signOutSession({ apiBase: API_BASE, accessToken: getToken() });
  session.clear();
}

// Silent access-token refresh from the httpOnly session cookie. Concurrent
// 401s share ONE refresh (single-flight, in the ev-ui holder) so we never
// replay the rotating refresh token more than WorkOS's grace window allows.
//   - resolves to a new access token on success (held in memory)
//   - resolves to null when the session is TERMINALLY over (401)
//   - REJECTS on a transient failure (5xx/network) so the caller keeps the
//     session instead of signing out (ev-accounts B5 — WorkOS session resilience)
export async function refreshAccessToken() {
  const result = await session.refresh();
  if (result.status === 'authenticated') return result.accessToken;
  if (result.status === 'signed_out') return null;
  throw new Error('refresh_unavailable');
}

export async function apiFetch(path, options = {}) {
  await initAuth();
  const token = getToken();
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    },
  });

  if (res.status === 401) {
    // Access token expired — try a silent refresh before giving up. Only a
    // TERMINAL refresh (null) sends the user to the login hub; a transient
    // refresh failure (throw) leaves the session intact and this one call fails.
    let newToken;
    try {
      newToken = await refreshAccessToken();
    } catch {
      return null; // transient — do NOT clear the session or redirect
    }
    if (!newToken) {
      clearToken();
      redirectToLogin();
      return null;
    }
    // Retry once with the fresh token.
    return fetch(`${API_BASE}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${newToken}`,
        ...options.headers,
      },
    });
  }

  return res;
}

// Like apiFetch but never redirects on 401 — use for public/optional-auth endpoints
// where unauthenticated access is valid. Still sends the token if one is present.
export async function publicFetch(path, options = {}) {
  await initAuth();
  const token = getToken();
  return fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    },
  });
}
