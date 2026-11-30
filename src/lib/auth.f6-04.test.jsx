// Security audit F6-04: Compass kept the visitor's access token in localStorage
// (`ev_token`), where any script on the page could copy it. It now keeps it in
// memory and restores it from the accounts API's httpOnly cookie
// (`/api/auth/session`).
//
// Each start-up test plants a recognisable token in every place the old code
// could get one (both storage areas, a `#access_token=` in the address, the
// session reply) and then reads EVERY value in both storage areas. The first
// assertion of the first test is the positive control: the scan does see a
// planted value.
//
// No JSX: vitest.config.js runs without @vitejs/plugin-react (same as
// CompassContext.flipEcho.test.jsx).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

vi.mock("@empoweredvote/ev-ui", () => ({
  evContext: {
    configure() {},
    preload() { return Promise.resolve(); },
    async get() { return {}; },
    async set() { return true; },
    async getAuthedSlice() { return null; },
    async setAuthedSlice() { return false; },
    subscribe() { return () => {}; },
  },
}));

const SECRET = "AT-SECRET-must-never-be-stored";

const reply = (status, body = {}) =>
  Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) });

function storedValues() {
  const out = [];
  for (const store of [localStorage, sessionStorage]) {
    for (let i = 0; i < store.length; i++) out.push(store.getItem(store.key(i)) ?? "");
    out.push(store.getItem("ev_token") ?? "");
  }
  return out;
}
const holdsSecret = () => storedValues().some((v) => v.includes(SECRET));

/** Routes tried in order; the first that answers wins. Tests unshift overrides. */
let routes;
let container;
let root;
let ctx;

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  routes = [
    (url) => (url.endsWith("/auth/session") ? reply(200, { access_token: SECRET, refresh_token: "RT" }) : undefined),
    (url) => (url.endsWith("/account/me") ? reply(200, { id: "user-1", display_name: "Ada" }) : undefined),
    (url) => (url.includes("/compass/topics") ? reply(200, []) : undefined),
    (url) => (url.includes("/compass/categories") ? reply(200, []) : undefined),
    (url) => (url.includes("/compass/my-lenses") ? reply(200, []) : undefined),
    (url) => (url.includes("/compass/lenses") ? reply(200, []) : undefined),
    (url) => (url.includes("/compass/") ? reply(200, []) : undefined),
  ];
  vi.stubGlobal(
    "fetch",
    vi.fn((input, init) => {
      const url = String(input);
      for (const r of routes) {
        const res = r(url, init);
        if (res) return res;
      }
      return reply(404);
    }),
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = null;
});

afterEach(() => {
  if (root) act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function flush(ms = 30) {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
}

/** Fresh modules for each test, so the one-per-page start-up check runs again. */
async function load() {
  const auth = await import("./auth.js");
  const { CompassProvider, useCompass } = await import("../components/CompassContext.jsx");
  return { auth, CompassProvider, useCompass };
}

async function mount() {
  const { auth, CompassProvider, useCompass } = await load();
  function Capture() {
    ctx = useCompass();
    return null;
  }
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(CompassProvider, null, createElement(Capture)));
  });
  return auth;
}

describe("Compass keeps the access token out of browser storage (audit F6-04)", () => {
  it("restores the session from the cookie, deletes the old stored token and stores nothing", async () => {
    localStorage.setItem("ev_token", SECRET);
    sessionStorage.setItem("ev_token", SECRET);
    expect(holdsSecret()).toBe(true); // positive control: the scan sees a planted value

    const auth = await mount();
    await flush(40);

    expect(ctx.authChecking).toBe(false);
    expect(ctx.isLoggedIn).toBe(true);
    expect(ctx.username).toBe("Ada");
    expect(auth.getToken()).toBe(SECRET);
    expect(holdsSecret()).toBe(false);
    expect(localStorage.getItem("ev_token")).toBeNull();
    expect(sessionStorage.getItem("ev_token")).toBeNull();
  });

  it("refuses a token in the address (audit F6-05)", async () => {
    window.history.replaceState(null, "", `/results#access_token=${SECRET}`);
    routes.unshift((url) => (url.endsWith("/auth/session") ? reply(401) : undefined));

    const auth = await mount();
    await flush(40);

    expect(ctx.authChecking).toBe(false);
    expect(ctx.isLoggedIn).toBe(false);
    expect(auth.getToken()).toBeNull();
    const sentSecret = vi
      .mocked(fetch)
      .mock.calls.some(([, init]) => JSON.stringify(init?.headers ?? {}).includes(SECRET));
    expect(sentSecret).toBe(false);
    expect(window.location.hash).toBe("");
    expect(holdsSecret()).toBe(false);
  });

  it("shows no signed-out state until the session check finishes", async () => {
    let answer;
    routes.unshift((url) =>
      url.endsWith("/auth/session") ? new Promise((r) => { answer = r; }) : undefined,
    );

    await mount();
    await flush(20);
    // Still checking: Layout renders an empty profile menu, not "Sign in".
    expect(ctx.authChecking).toBe(true);

    await act(async () => {
      answer({ ok: true, status: 200, json: () => Promise.resolve({ access_token: SECRET }) });
    });
    await flush(40);
    expect(ctx.authChecking).toBe(false);
    expect(ctx.isLoggedIn).toBe(true);
    expect(holdsSecret()).toBe(false);
  });

  it("asks the cookie with credentials, once for every caller", async () => {
    const { auth } = await load();
    await Promise.all([auth.initAuth(), auth.publicFetch("/a"), auth.apiFetch("/compass/b")]);
    const calls = vi.mocked(fetch).mock.calls.filter(([u]) => String(u).endsWith("/auth/session"));
    expect(calls).toHaveLength(1);
    expect(calls[0][1]?.credentials).toBe("include");
  });

  it("is signed out when the cookie gives no session", async () => {
    routes.unshift((url) => (url.endsWith("/auth/session") ? reply(401) : undefined));
    const auth = await mount();
    await flush(40);
    expect(ctx.authChecking).toBe(false);
    expect(ctx.isLoggedIn).toBe(false);
    expect(auth.getToken()).toBeNull();
  });

  it("a 401 gets a new token from the cookie and retries, storing nothing", async () => {
    const { auth } = await load();
    await auth.initAuth();
    auth.setToken("stale");
    routes.unshift((url, init) => {
      if (!url.endsWith("/compass/thing")) return undefined;
      return init?.headers?.Authorization === `Bearer ${SECRET}` ? reply(200, { ok: true }) : reply(401);
    });

    const res = await auth.apiFetch("/compass/thing");
    expect(res?.status).toBe(200);
    expect(auth.getToken()).toBe(SECRET);
    expect(holdsSecret()).toBe(false);
  });

  it("a server error from the session check after a 401 does NOT sign the visitor out", async () => {
    const { auth } = await load();
    await auth.initAuth();
    auth.setToken("still-good");
    routes.unshift((url) => (url.endsWith("/auth/session") ? reply(503) : undefined));
    routes.unshift((url) => (url.endsWith("/compass/thing") ? reply(401) : undefined));
    const before = window.location.href;

    vi.useFakeTimers({ shouldAdvanceTime: true });
    const res = await auth.apiFetch("/compass/thing");

    expect(res).toBeNull(); // this one call fails...
    expect(auth.getToken()).toBe("still-good"); // ...but the session is kept
    expect(window.location.href).toBe(before); // and nobody is sent to sign in
  });

  it("the 60-second session poll keeps the visitor signed in through a 5xx or network failure", async () => {
    // Fake timers BEFORE mount: the poll's setInterval must be a fake one, or
    // advancing the clock below never reaches it and every assertion passes
    // vacuously (the 401 control at the end is what caught that).
    vi.useFakeTimers({ shouldAdvanceTime: true });
    expect(document.visibilityState).toBe("visible"); // the poll skips hidden tabs
    const auth = await mount();
    await flush(40);
    expect(ctx.isLoggedIn).toBe(true);

    routes.unshift((url) => (url.endsWith("/auth/session") ? reply(503) : undefined));
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000 + 1_500); });
    expect(ctx.isLoggedIn).toBe(true);
    expect(auth.getToken()).toBe(SECRET);

    routes[0] = (url) => (url.endsWith("/auth/session") ? Promise.reject(new TypeError("offline")) : undefined);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000 + 1_500); });
    expect(ctx.isLoggedIn).toBe(true);
    expect(auth.getToken()).toBe(SECRET);

    // Control: the same poll does sign out on a 401 (the session really ended).
    routes[0] = (url) => (url.endsWith("/auth/session") ? reply(401) : undefined);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000 + 1_500); });
    expect(ctx.isLoggedIn).toBe(false);
    expect(auth.getToken()).toBeNull();
  });

  it("sign-out asks the accounts API to clear the cookie, then forgets the token", async () => {
    const { auth } = await load();
    await auth.initAuth();
    expect(auth.getToken()).toBe(SECRET);
    await auth.signOut();
    const call = vi.mocked(fetch).mock.calls.find(([u]) => String(u).endsWith("/auth/logout"));
    expect(call?.[1]?.method).toBe("POST");
    expect(call?.[1]?.credentials).toBe("include");
    expect(auth.getToken()).toBeNull();
    expect(holdsSecret()).toBe(false);
  });
});
