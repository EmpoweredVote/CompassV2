// An account's compass must be oriented the same way in every browser it signs
// in from — and a guest session on that browser must not get to decide it.
//
// The seed itself is unit-tested in lib/spokeOrientation.test.js. What this
// file pins down is the part that only the provider can answer: that signing in
// REPLACES an orientation seeded while signed out. Without that step the fix is
// cosmetic — localStorage still holds the guest-seeded map from whatever
// happened on this browser earlier (a demo, a colleague, an older session), and
// the main compass never calls initRandomInversions, so nothing would ever
// re-seed it.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { CompassProvider, useCompass } from "./CompassContext.jsx";
import { inversionSeed, seedInversions } from "../lib/spokeOrientation.js";

// Same stand-in as CompassContext.flipEcho.test.jsx — see its note. Orientation
// never reaches the broker in this test; it only has to not throw.
vi.mock("@empoweredvote/ev-ui", () => {
  const subs = new Set();
  return {
    evContext: {
      configure() {}, preload() { return Promise.resolve(); },
      async get() { return {}; },
      async set() { return true; },
      async getAuthedSlice() { return null; },
      async setAuthedSlice() { return false; },
      subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
    },
  };
});

const USER_ID = "7f3a1c2e-0000-4000-8000-000000000001";

const topics = Array.from({ length: 12 }, (_, i) => ({
  id: `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, "0")}`,
  short_title: `topic-${i}`,
  stances: [{ id: `s${i}`, value: 1, text: "a" }],
}));

const jsonOk = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

vi.mock("../lib/auth", () => ({
  initAuth: () => Promise.resolve(),
  getToken: () => "test-token",
  clearToken: () => {},
  session: { refresh: () => Promise.resolve({ status: "authenticated" }) },
  publicFetch: (url) => {
    if (url.includes("/account/me")) return jsonOk({ id: USER_ID, display_name: "Tester" });
    if (url.includes("/compass/topics")) return jsonOk(topics);
    if (url.includes("/compass/categories")) return jsonOk([]);
    if (url.includes("/compass/lenses")) return jsonOk([]);
    return jsonOk({});
  },
  apiFetch: (url) => {
    if (url.includes("/compass/selected-topics")) return jsonOk([]);
    if (url.includes("/compass/answers")) return jsonOk([]);
    if (url.includes("/compass/lenses/me")) return jsonOk([]);
    return jsonOk({});
  },
  API_BASE: "https://example.invalid/api",
}));

let container; let root; let ctx;

function Capture() { ctx = useCompass(); return null; }

beforeEach(() => {
  localStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function mountAndSettle() {
  root = createRoot(container);
  await act(async () => { root.render(createElement(CompassProvider, null, createElement(Capture))); });
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
}

describe("orientation belongs to the account", () => {
  it("re-seeds from the user, discarding an orientation left by a guest session", async () => {
    // What a demo in this browser left behind: a guest id, and the orientation
    // its coin flips produced.
    const guestId = "demo-guest-id";
    localStorage.setItem("guestId", guestId);
    const guestMap = seedInversions(guestId, topics, {});
    localStorage.setItem("invertedSpokes", JSON.stringify(guestMap));

    await mountAndSettle();

    const expected = seedInversions(
      inversionSeed({ isLoggedIn: true, userId: USER_ID, guestId }), topics, {});
    expect(ctx.invertedSpokes).toEqual(expected);
    // The guest's map is genuinely different — otherwise this test would pass
    // on a provider that does nothing at all.
    expect(expected).not.toEqual(guestMap);
  });

  it("writes the account's orientation through to localStorage", async () => {
    localStorage.setItem("guestId", "demo-guest-id");
    await mountAndSettle();
    const stored = JSON.parse(localStorage.getItem("invertedSpokes"));
    expect(stored).toEqual(
      seedInversions(inversionSeed({ isLoggedIn: true, userId: USER_ID, guestId: "demo-guest-id" }), topics, {}));
  });
});
