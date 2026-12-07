// Spoke orientation must belong to the ACCOUNT, not to the browser.
//
// The bug these tests pin down: orientation was seeded from `guestId`, a random
// UUID minted per browser profile and never cleared at sign-in. A signed-in
// person therefore had a different compass orientation in every browser they
// used, and any guest session on the same browser — a demo, a shared laptop —
// re-seeded the orientation their own account would be drawn with.
import { describe, it, expect } from "vitest";
import { inversionSeed, shouldFlip, seedInversions, orientationDiff } from "./spokeOrientation";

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

describe("a stored orientation beats the seed", () => {
  const seed = "user-1";
  const flipped = topics.find((t) => shouldFlip(seed, t.id));
  const upright = topics.find((t) => !shouldFlip(seed, t.id));

  it("keeps an override of true where the seed would have deleted the topic", () => {
    const next = seedInversions(seed, topics, {}, { [upright.short_title]: true });
    expect(next[upright.short_title]).toBe(true);
  });

  it("keeps an override of false where the seed would have set the topic", () => {
    const next = seedInversions(seed, topics, {}, { [flipped.short_title]: false });
    expect(next[flipped.short_title]).toBeUndefined();
    expect(flipped.short_title in next).toBe(false);
  });

  it("leaves a topic outside topicsArray alone, override or not", () => {
    const next = seedInversions(
      seed, topics.slice(0, 4), { "not-in-view": true, "also-out": true },
      { "also-out": false });
    expect(next["not-in-view"]).toBe(true);
    expect(next["also-out"]).toBe(true);
  });

  it("behaves exactly as before with no fourth argument", () => {
    const prev = { "not-in-view": true, "topic-1": true };
    expect(seedInversions(seed, topics, prev)).toEqual(
      seedInversions(seed, topics, prev, undefined));
    expect(seedInversions(seed, topics, prev)).toEqual(
      seedInversions(seed, topics, prev, {}));
    const next = seedInversions(seed, topics, prev);
    for (const t of topics) {
      expect(!!next[t.short_title]).toBe(shouldFlip(seed, t.id));
    }
  });
});

describe("orientationDiff", () => {
  const seed = "user-1";

  it("returns nothing for a map that matches the seed everywhere", () => {
    expect(orientationDiff(seed, topics, seedInversions(seed, topics, {}))).toEqual([]);
  });

  it("returns only the topics that differ from the seed, as { topicId, inverted }", () => {
    const current = seedInversions(seed, topics, {});
    const a = topics[0];
    const b = topics[1];
    if (current[a.short_title]) delete current[a.short_title];
    else current[a.short_title] = true;
    if (current[b.short_title]) delete current[b.short_title];
    else current[b.short_title] = true;
    expect(orientationDiff(seed, topics, current)).toEqual([
      { topicId: a.id, inverted: !shouldFlip(seed, a.id) },
      { topicId: b.id, inverted: !shouldFlip(seed, b.id) },
    ]);
  });

  it("reads a missing key as not flipped", () => {
    const upright = topics.find((t) => !shouldFlip(seed, t.id));
    const flipped = topics.find((t) => shouldFlip(seed, t.id));
    expect(orientationDiff(seed, [upright], {})).toEqual([]);
    expect(orientationDiff(seed, [flipped], {})).toEqual([
      { topicId: flipped.id, inverted: false },
    ]);
  });
});

// Frozen vectors for shouldFlip. 🔴 DUPLICATED VERBATIM in essentials-transition,
// which keeps them in src/lib/spokeOrientation.vectors.js. A change to shouldFlip
// or inversionSeed that is not made in both apps re-orients one app's compasses
// and not the other's. The booleans were produced by running the real shouldFlip,
// then pasted here as literals.
const FROZEN_FLIP_VECTORS = [
  ["3f2b8c1e-5a47-4d9e-9b6a-1c7e0d2f8a41", "5d1c9e3a-8b24-47f6-a0d5-2e7b4c9f1a38", false],
  ["3f2b8c1e-5a47-4d9e-9b6a-1c7e0d2f8a41", "b84f2a70-3c96-4e1d-8a5b-7d0e6f3c2914", false],
  ["3f2b8c1e-5a47-4d9e-9b6a-1c7e0d2f8a41", "19a7e6d4-c05b-4382-9f1e-a8d3b7c60e52", false],
  ["3f2b8c1e-5a47-4d9e-9b6a-1c7e0d2f8a41", "c2e8f015-4a7d-4b93-86e1-d9a3f5b07c64", true],
  ["3f2b8c1e-5a47-4d9e-9b6a-1c7e0d2f8a41", "7a30d9b2-e5f1-4c68-a2d7-0b8e4c1f9a35", false],
  ["a91d47e0-62bc-4f35-8e1d-b3c5f7092a68", "5d1c9e3a-8b24-47f6-a0d5-2e7b4c9f1a38", true],
  ["a91d47e0-62bc-4f35-8e1d-b3c5f7092a68", "b84f2a70-3c96-4e1d-8a5b-7d0e6f3c2914", true],
  ["a91d47e0-62bc-4f35-8e1d-b3c5f7092a68", "19a7e6d4-c05b-4382-9f1e-a8d3b7c60e52", true],
  ["a91d47e0-62bc-4f35-8e1d-b3c5f7092a68", "c2e8f015-4a7d-4b93-86e1-d9a3f5b07c64", false],
  ["a91d47e0-62bc-4f35-8e1d-b3c5f7092a68", "7a30d9b2-e5f1-4c68-a2d7-0b8e4c1f9a35", true],
  ["0c6e5d3b-7f81-4a29-b4d0-9e2a1f6c8b53", "5d1c9e3a-8b24-47f6-a0d5-2e7b4c9f1a38", false],
  ["0c6e5d3b-7f81-4a29-b4d0-9e2a1f6c8b53", "b84f2a70-3c96-4e1d-8a5b-7d0e6f3c2914", false],
  ["0c6e5d3b-7f81-4a29-b4d0-9e2a1f6c8b53", "19a7e6d4-c05b-4382-9f1e-a8d3b7c60e52", false],
  ["0c6e5d3b-7f81-4a29-b4d0-9e2a1f6c8b53", "c2e8f015-4a7d-4b93-86e1-d9a3f5b07c64", true],
  ["0c6e5d3b-7f81-4a29-b4d0-9e2a1f6c8b53", "7a30d9b2-e5f1-4c68-a2d7-0b8e4c1f9a35", false],
  ["e7b20a94-1d3c-4856-a9f7-5c8d3e0b6214", "5d1c9e3a-8b24-47f6-a0d5-2e7b4c9f1a38", true],
  ["e7b20a94-1d3c-4856-a9f7-5c8d3e0b6214", "b84f2a70-3c96-4e1d-8a5b-7d0e6f3c2914", true],
  ["e7b20a94-1d3c-4856-a9f7-5c8d3e0b6214", "19a7e6d4-c05b-4382-9f1e-a8d3b7c60e52", true],
  ["e7b20a94-1d3c-4856-a9f7-5c8d3e0b6214", "c2e8f015-4a7d-4b93-86e1-d9a3f5b07c64", false],
  ["e7b20a94-1d3c-4856-a9f7-5c8d3e0b6214", "7a30d9b2-e5f1-4c68-a2d7-0b8e4c1f9a35", true],
];

describe("shouldFlip frozen vectors", () => {
  it("holds both values, so the table is not a lean", () => {
    expect(FROZEN_FLIP_VECTORS.some(([, , flip]) => flip === true)).toBe(true);
    expect(FROZEN_FLIP_VECTORS.some(([, , flip]) => flip === false)).toBe(true);
  });

  it.each(FROZEN_FLIP_VECTORS)("shouldFlip(%s, %s) is %s", (seed, topicId, expected) => {
    expect(shouldFlip(seed, topicId)).toBe(expected);
  });
});
