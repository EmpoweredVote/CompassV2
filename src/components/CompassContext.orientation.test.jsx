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
//
// Phase 2 adds the other half: a spoke the person flipped by hand is stored on
// the account and must BEAT the seed, on every re-seed, forever. The tests below
// cover both the happy path and the four ways it could quietly stop working —
// a failed read wiping the compass, a retired topic id crashing hydration, a
// signed-out flip phoning home, and a seed that covers only the eight spokes on
// screen (which would draw every other spoke upright, the exact bias the coin
// flip exists to prevent).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { CompassProvider, useCompass } from "./CompassContext.jsx";
import { inversionSeed, seedInversions, shouldFlip } from "../lib/spokeOrientation.js";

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

// What the server is holding, and how it behaves, per test. Hoisted so the
// vi.mock factory below can close over it.
const server = vi.hoisted(() => ({
  token: "test-token",
  orientationRows: [],
  orientationGetFails: false,
  // When set, the orientation GET does not resolve until this promise does —
  // the only way to put a read genuinely in the air across a sign-out.
  holdOrientationGet: null,
  selectedTopicIds: [],
  calls: [],
}));

const jsonOk = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

vi.mock("../lib/auth", () => ({
  initAuth: () => Promise.resolve(),
  getToken: () => server.token,
  clearToken: () => {},
  session: { refresh: () => Promise.resolve({ status: "authenticated" }) },
  publicFetch: (url) => {
    if (url.includes("/account/me")) return jsonOk({ id: USER_ID, display_name: "Tester" });
    if (url.includes("/compass/topics")) return jsonOk(topics);
    if (url.includes("/compass/categories")) return jsonOk([]);
    if (url.includes("/compass/lenses")) return jsonOk([]);
    return jsonOk({});
  },
  apiFetch: (url, options) => {
    server.calls.push({ url, options });
    if (url.includes("/compass/orientation")) {
      if (options && options.method === "PUT") return jsonOk([]);
      if (server.orientationGetFails) {
        return Promise.resolve({
          ok: false, status: 500,
          json: () => Promise.reject(new Error("not json")),
        });
      }
      const rows = server.orientationRows;
      if (server.holdOrientationGet) return server.holdOrientationGet.then(() => jsonOk(rows));
      return jsonOk(rows);
    }
    if (url.includes("/compass/selected-topics")) return jsonOk(server.selectedTopicIds);
    if (url.includes("/compass/answers")) return jsonOk([]);
    // A list, not `{}` — the provider rightly shouts when a lens list is not a
    // list, and that shout is noise in this file's output.
    if (url.includes("/compass/my-lenses")) return jsonOk([]);
    if (url.includes("/compass/lenses/me")) return jsonOk([]);
    return jsonOk({});
  },
  API_BASE: "https://example.invalid/api",
}));

const USER_ID_B = "7f3a1c2e-0000-4000-8000-000000000002";
const GUEST_ID = "demo-guest-id";

const userSeed = inversionSeed({ isLoggedIn: true, userId: USER_ID, guestId: GUEST_ID });
const guestSeed = inversionSeed({ isLoggedIn: false, userId: null, guestId: GUEST_ID });
const seedB = inversionSeed({ isLoggedIn: true, userId: USER_ID_B, guestId: GUEST_ID });
// One topic the seed flips and one it does not, so an override can be tested in
// BOTH directions: `true` on a spoke the seed leaves upright, and `false` on a
// spoke the seed flips. The second is the one that catches a stored `false`
// being kept in the map instead of deleting the key.
const seedUpright = topics.find((t) => !shouldFlip(userSeed, t.id));
const seedFlipped = topics.find((t) => shouldFlip(userSeed, t.id));

// A spoke whose stored `true` CONTRADICTS the guest seed and account B's seed.
// Leaving the account must leave this one upright; if it is drawn flipped, the
// previous account's override map came along for the ride.
const leakProbe = topics.find(
  (t) => !shouldFlip(guestSeed, t.id) && !shouldFlip(seedB, t.id));
// Account B's own stored flip, a different spoke, upright under B's seed so its
// presence can only be the stored row.
const seedBUpright = topics.find((t) => !shouldFlip(seedB, t.id) && t !== leakProbe);

const orientationPuts = () =>
  server.calls.filter((c) => c.url.includes("/compass/orientation") && c.options?.method === "PUT");
const orientationCalls = () => server.calls.filter((c) => c.url.includes("/compass/orientation"));
const putItems = (call) => JSON.parse(call.options.body).items;

let container; let root; let ctx;

function Capture() { ctx = useCompass(); return null; }

beforeEach(() => {
  // Without this React logs "not configured to support act(...)" for every
  // update these tests make, which buries the assertions that matter.
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  server.token = "test-token";
  server.orientationRows = [];
  server.orientationGetFails = false;
  server.holdOrientationGet = null;
  server.selectedTopicIds = [];
  server.calls = [];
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

  it("covers every topic, not just the ones on the compass", async () => {
    // Review Focus 6. Seeding from `selectedTopics` would leave the other
    // thirty-odd spokes with no entry at all — every one of them drawn upright,
    // which is the bias the coin flip exists to prevent. A lens or a comparison
    // draws topics the user never selected, so the seed must cover all of them.
    server.selectedTopicIds = [topics[0].id, topics[1].id];
    await mountAndSettle();

    expect(ctx.selectedTopics).toEqual([topics[0].id, topics[1].id]);
    for (const topic of topics) {
      expect(!!ctx.invertedSpokes[topic.short_title]).toBe(shouldFlip(userSeed, topic.id));
    }
    // And at least one of the unselected topics really is flipped, so this
    // cannot pass on a map that is simply empty.
    const unselected = topics.slice(2);
    expect(unselected.some((t) => ctx.invertedSpokes[t.short_title])).toBe(true);
  });
});

describe("a stored flip beats the seed", () => {
  // Named for what it checks: the seeding effect is synchronous and the read is
  // not, so the seed always lands first and this is hydration-over-seed. The
  // other order — a re-seed AFTER hydration — is the next test's job.
  it("lays stored overrides over the account's seeded map", async () => {
    server.orientationRows = [
      { topic_id: seedUpright.id, inverted: true },
      { topic_id: seedFlipped.id, inverted: false },
    ];

    await mountAndSettle();

    expect(ctx.invertedSpokes[seedUpright.short_title]).toBe(true);
    // "Not flipped" is the ABSENCE of the key, never a stored `false`.
    expect(Object.prototype.hasOwnProperty.call(ctx.invertedSpokes, seedFlipped.short_title)).toBe(false);
    // Every other spoke is still exactly what the seed says.
    for (const topic of topics) {
      if (topic === seedUpright || topic === seedFlipped) continue;
      expect(!!ctx.invertedSpokes[topic.short_title]).toBe(shouldFlip(userSeed, topic.id));
    }
  });

  it("keeps a stored override through a later initRandomInversions call", async () => {
    server.orientationRows = [
      { topic_id: seedUpright.id, inverted: true },
      { topic_id: seedFlipped.id, inverted: false },
    ];
    await mountAndSettle();

    // What opening calibration does on three screens.
    await act(async () => { ctx.initRandomInversions(topics); });

    expect(ctx.invertedSpokes[seedUpright.short_title]).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(ctx.invertedSpokes, seedFlipped.short_title)).toBe(false);
  });

  it("ignores a stored row for a topic the client has never heard of", async () => {
    // Review Focus 2: a retired topic, or a season this client does not ask.
    server.orientationRows = [
      { topic_id: "deadbeef-0000-4000-8000-00000000ffff", inverted: true },
      { topic_id: seedUpright.id, inverted: true },
    ];

    await mountAndSettle();

    expect(ctx.invertedSpokes[seedUpright.short_title]).toBe(true);
    // The unmappable id contributes no key under any name.
    expect(Object.keys(ctx.invertedSpokes)).toEqual(
      expect.arrayContaining([seedUpright.short_title]));
    expect(Object.keys(ctx.invertedSpokes).every((k) => topics.some((t) => t.short_title === k))).toBe(true);
  });

  it("leaves the seeded map alone when the orientation read fails", async () => {
    // Review Focus 1. No retry, and no empty map written over anything: the
    // compass draws from the seed exactly as it does with the feature off.
    server.orientationGetFails = true;

    await mountAndSettle();

    expect(ctx.invertedSpokes).toEqual(seedInversions(userSeed, topics, {}));
    expect(orientationPuts()).toHaveLength(0);
  });
});

describe("a hand flip is written through", () => {
  it("writes exactly once, naming only its own topic", async () => {
    await mountAndSettle();
    const before = !!ctx.invertedSpokes[seedUpright.short_title];
    server.calls = [];

    await act(async () => { ctx.toggleSpokeOrientation(seedUpright.short_title); });

    expect(ctx.invertedSpokes[seedUpright.short_title]).toBe(!before);
    const puts = orientationPuts();
    expect(puts).toHaveLength(1);
    expect(putItems(puts[0])).toEqual([{ topic_id: seedUpright.id, inverted: !before }]);
  });

  it("flips back to the seed's value without leaving a stored false in the map", async () => {
    await mountAndSettle();
    server.calls = [];

    await act(async () => { ctx.toggleSpokeOrientation(seedFlipped.short_title); });

    expect(Object.prototype.hasOwnProperty.call(ctx.invertedSpokes, seedFlipped.short_title)).toBe(false);
    expect(putItems(orientationPuts()[0])).toEqual([{ topic_id: seedFlipped.id, inverted: false }]);
    // And it survives a re-seed, which is the whole point of the override map.
    await act(async () => { ctx.initRandomInversions(topics); });
    expect(Object.prototype.hasOwnProperty.call(ctx.invertedSpokes, seedFlipped.short_title)).toBe(false);
  });

  it("makes no network call at all when signed out", async () => {
    // Review Focus 5. A guest has no account to store anything against, so the
    // flip lives in state and localStorage and nothing is sent.
    server.token = null;
    await mountAndSettle();
    expect(ctx.isLoggedIn).toBe(false);
    server.calls = [];

    await act(async () => { ctx.toggleSpokeOrientation("topic-3"); });

    expect(orientationCalls()).toHaveLength(0);
    expect(ctx.invertedSpokes["topic-3"]).toBe(true);
    expect(JSON.parse(localStorage.getItem("invertedSpokes"))["topic-3"]).toBe(true);
  });
});

describe("the overrides leave with the compass they belong to", () => {
  it("forgets the account's hand flips at sign-out", async () => {
    // Signing out does not reload the page. Layout clears invertedSpokes in
    // state and in localStorage for exactly this reason; it cannot reach the
    // override map, so the provider has to drop it — otherwise the next
    // re-seed draws the signed-out account's flips onto the guest's compass.
    localStorage.setItem("guestId", GUEST_ID);
    server.orientationRows = [{ topic_id: leakProbe.id, inverted: true }];
    await mountAndSettle();
    expect(ctx.invertedSpokes[leakProbe.short_title]).toBe(true);

    // What Layout's logout actually does: isLoggedIn only — it never nulls
    // userId, which is why the provider cannot key this on userId alone.
    await act(async () => { ctx.setIsLoggedIn(false); });
    await act(async () => { ctx.initRandomInversions(topics); });

    expect(ctx.invertedSpokes[leakProbe.short_title]).toBeUndefined();
    expect(ctx.invertedSpokes).toEqual(seedInversions(guestSeed, topics, {}));
  });

  it("discards a read still in the air when the user signs out", async () => {
    // 🔴 THE SIGN-OUT LEAK, THROUGH THE ONE DOOR THE OWNER RESET DOES NOT WATCH.
    // The read captures `userId` and the seed from the render that started it.
    // Sign out a few hundred ms into the load — or any time on a slow link —
    // and the owner reset clears the overrides first, then the read's `.then`
    // writes the signed-out account's overrides AND a map re-seeded from its
    // user id into what is now a guest session. The persist effect puts that in
    // localStorage and the ev-context effect republishes it into the guest
    // slice: phase 1's leak, verbatim.
    localStorage.setItem("guestId", GUEST_ID);
    let land;
    server.holdOrientationGet = new Promise((resolve) => { land = resolve; });
    // Two rows, each doing a job. `seedUpright` contradicts the account's own
    // seed, so its absence below proves the read has NOT landed yet.
    // `seedFlipped`, stored `true`, is the leak probe: the guest seed leaves
    // that spoke upright (the two seeds disagree about every topic — see the
    // parity note in preserveOrientation.js), so a `true` there afterwards can
    // only have come from the signed-out account's overrides.
    server.orientationRows = [
      { topic_id: seedUpright.id, inverted: true },
      { topic_id: seedFlipped.id, inverted: true },
    ];

    await mountAndSettle();
    // Precondition: the read really is still in the air.
    expect(ctx.invertedSpokes[seedUpright.short_title]).toBeUndefined();

    // What Layout's logout does: isLoggedIn false and the drawn map emptied.
    await act(async () => { ctx.setIsLoggedIn(false); ctx.setInvertedSpokes({}); });
    await act(async () => { land(); await new Promise((r) => setTimeout(r, 30)); });

    // Nothing refilled the map Layout emptied.
    expect(ctx.invertedSpokes).toEqual({});

    // And the overrides left with the account: a guest re-seed is the guest
    // seed and nothing else.
    await act(async () => { ctx.initRandomInversions(topics); });
    expect(ctx.invertedSpokes).toEqual(seedInversions(guestSeed, topics, {}));
    expect(ctx.invertedSpokes[seedFlipped.short_title]).toBeUndefined();
  });

  it("re-reads when the topic list changes while a read is in the air", async () => {
    // The cancellation above must not become a way to LOSE a good read. The
    // effect also re-runs when `topics` changes identity (an admin edit, a
    // retry), and the hydration guard would otherwise stop the re-run from
    // fetching again — leaving the account drawn from the bare seed for the
    // rest of the session, which is the symptom this feature exists to end.
    let land;
    server.holdOrientationGet = new Promise((resolve) => { land = resolve; });
    server.orientationRows = [{ topic_id: seedUpright.id, inverted: true }];

    await mountAndSettle();
    expect(ctx.invertedSpokes[seedUpright.short_title]).toBeUndefined();

    // A new topic list, same owner. The second read is not held up.
    server.holdOrientationGet = null;
    await act(async () => { ctx.setTopics(topics.map((t) => ({ ...t }))); });
    await act(async () => { land(); await new Promise((r) => setTimeout(r, 30)); });

    expect(ctx.invertedSpokes[seedUpright.short_title]).toBe(true);
  });

  it("re-reads for a second account and keeps nothing from the first", async () => {
    localStorage.setItem("guestId", GUEST_ID);
    server.orientationRows = [{ topic_id: leakProbe.id, inverted: true }];
    await mountAndSettle();
    expect(ctx.invertedSpokes[leakProbe.short_title]).toBe(true);

    server.orientationRows = [{ topic_id: seedBUpright.id, inverted: true }];
    await act(async () => { ctx.setUserId(USER_ID_B); });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });

    // B's own stored flip landed, and A's did not survive the switch.
    expect(ctx.invertedSpokes[seedBUpright.short_title]).toBe(true);
    expect(ctx.invertedSpokes[leakProbe.short_title]).toBeUndefined();
    expect(ctx.invertedSpokes).toEqual(
      seedInversions(seedB, topics, {}, { [seedBUpright.short_title]: true }));
  });
});

describe("clearing the compass clears the overrides", () => {
  it("does not let a cleared override come back on the next re-seed", async () => {
    server.orientationRows = [{ topic_id: seedUpright.id, inverted: true }];
    await mountAndSettle();
    expect(ctx.invertedSpokes[seedUpright.short_title]).toBe(true);

    await act(async () => { ctx.clearCompassEverywhere(); });
    expect(ctx.invertedSpokes).toEqual({});

    // Re-seeding must produce the account's seed and nothing else. If the
    // override map survived the clear, the flip would reappear here.
    await act(async () => { ctx.initRandomInversions(topics); });
    expect(ctx.invertedSpokes).toEqual(seedInversions(userSeed, topics, {}));
  });
});
