// Spoke orientation must belong to the ACCOUNT, not to the browser.
//
// The bug these tests pin down: orientation was seeded from `guestId`, a random
// UUID minted per browser profile and never cleared at sign-in. A signed-in
// person therefore had a different compass orientation in every browser they
// used, and any guest session on the same browser — a demo, a shared laptop —
// re-seeded the orientation their own account would be drawn with.
import { describe, it, expect } from "vitest";
import { inversionSeed, shouldFlip, seedInversions } from "./spokeOrientation";

const topics = Array.from({ length: 44 }, (_, i) => ({
  id: `11111111-0000-0000-0000-${String(i).padStart(12, "0")}`,
  short_title: `topic-${i}`,
}));

describe("inversionSeed", () => {
  it("is the user id once we know who this is", () => {
    expect(inversionSeed({ isLoggedIn: true, userId: "user-1", guestId: "guest-a" }))
      .toBe("user-1");
  });

  it("is the guest id for a guest", () => {
    expect(inversionSeed({ isLoggedIn: false, userId: null, guestId: "guest-a" }))
      .toBe("guest-a");
  });

  it("is the guest id while signed in but before the user id arrives", () => {
    // Auth resolves before /auth/session answers with an id. Seeding from an
    // undefined user would orient the compass one way and then re-orient it a
    // moment later; the guest seed at least holds still.
    expect(inversionSeed({ isLoggedIn: true, userId: null, guestId: "guest-a" }))
      .toBe("guest-a");
  });
});

describe("account-scoped orientation", () => {
  it("gives one account the same compass in two different browsers", () => {
    const atHome = seedInversions(
      inversionSeed({ isLoggedIn: true, userId: "user-1", guestId: "browser-A" }), topics, {});
    const atWork = seedInversions(
      inversionSeed({ isLoggedIn: true, userId: "user-1", guestId: "browser-B" }), topics, {});
    expect(atWork).toEqual(atHome);
  });

  it("does not let a guest session on the same browser decide an account's orientation", () => {
    const demo = seedInversions(
      inversionSeed({ isLoggedIn: false, userId: null, guestId: "browser-A" }), topics, {});
    const mine = seedInversions(
      inversionSeed({ isLoggedIn: true, userId: "user-1", guestId: "browser-A" }), topics, {});
    expect(mine).not.toEqual(demo);
  });
});

describe("seedInversions", () => {
  it("clears topics that should not be flipped, rather than leaving them set", () => {
    const seed = "user-1";
    const stale = Object.fromEntries(topics.map((t) => [t.short_title, true]));
    const next = seedInversions(seed, topics, stale);
    for (const t of topics) {
      expect(!!next[t.short_title]).toBe(shouldFlip(seed, t.id));
    }
  });

  it("leaves topics it was not asked about untouched", () => {
    const next = seedInversions("user-1", topics.slice(0, 4), { "not-in-view": true });
    expect(next["not-in-view"]).toBe(true);
  });

  it("is a coin flip, not a lean", () => {
    // 🔴 The ~50% split is the POINT. Spokes are inverted at random so that no
    // direction on the chart reads as a political side. A seed change that
    // quietly flattened orientation (all upright) would re-introduce exactly
    // the bias the inversion exists to prevent, and nothing on screen would say so.
    const next = seedInversions("user-1", topics, {});
    const flipped = topics.filter((t) => next[t.short_title]).length;
    expect(flipped).toBeGreaterThan(topics.length * 0.25);
    expect(flipped).toBeLessThan(topics.length * 0.75);
  });
});
