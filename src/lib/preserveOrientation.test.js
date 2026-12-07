// The one place that decides what gets stored so a compass survives a change of
// seed. Both callers go through it — signup promotion (CombinedPage) and the
// admin Restore (Layout) — so that the two cannot drift apart. The promotion
// end-to-end behaviour is covered in pages/CombinedPage.promoteOrientation.test.jsx;
// what is pinned here is the helper's own contract: who it refuses to write
// for, and that a Restore snapshot is treated as the same seed-plus-flips shape
// a guest's map is.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { shouldFlip, seedInversions } from "./spokeOrientation.js";
import { preserveOrientation, answeredTopicsIn } from "./preserveOrientation.js";

const server = vi.hoisted(() => ({ calls: [], fails: false }));

vi.mock("./auth", () => ({
  apiFetch: (url, options) => {
    server.calls.push({ url, options });
    if (server.fails) return Promise.resolve({ ok: false, status: 503, json: () => Promise.reject(new Error("nope")) });
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
  },
}));

const USER_ID = "7f3a1c2e-0000-4000-8000-000000000001";
// Opposite character-code parity to USER_ID, so the two seeds disagree about
// every topic — see the note in CombinedPage.promoteOrientation.test.jsx.
const SNAPSHOT_SEED = "guest-5c1d4b2b";

const topics = Array.from({ length: 10 }, (_, i) => ({
  id: `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, "0")}`,
  short_title: `topic-${i}`,
}));

const putItems = () =>
  server.calls
    .filter((c) => c.url.includes("/compass/orientation") && c.options?.method === "PUT")
    .flatMap((c) => JSON.parse(c.options.body).items);

let warnSpy;

beforeEach(() => {
  server.calls = [];
  server.fails = false;
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => warnSpy.mockRestore());

describe("answeredTopicsIn", () => {
  it("keeps write-in half-steps and drops zero, blank and absent answers", () => {
    const kept = answeredTopicsIn(topics, {
      "topic-0": 3,
      "topic-1": 2.5,
      "topic-2": 0,
      "topic-3": null,
      "topic-4": "",
      "topic-5": "4",
    });
    expect(kept.map((t) => t.short_title)).toEqual(["topic-0", "topic-1", "topic-5"]);
  });
});

describe("preserveOrientation", () => {
  it("writes nothing for a guest, who has no account to store against", async () => {
    const onScreen = seedInversions(SNAPSHOT_SEED, topics, {}, {});
    const answers = Object.fromEntries(topics.map((t) => [t.short_title, 3]));

    const rows = await preserveOrientation({ userId: null, topics, answers, invertedSpokes: onScreen });

    expect(rows).toEqual([]);
    expect(server.calls).toHaveLength(0);
  });

  it("stores a Restore snapshot's picture against the account's own seed", async () => {
    // A snapshot saved under one seed, with one spoke flipped by hand on top.
    const snapshot = seedInversions(SNAPSHOT_SEED, topics, {}, { "topic-4": true });
    const answers = Object.fromEntries(topics.slice(0, 6).map((t) => [t.short_title, 3]));
    const answered = topics.slice(0, 6);

    await preserveOrientation({ userId: USER_ID, topics, answers, invertedSpokes: snapshot });

    const expected = answered
      .filter((t) => !!snapshot[t.short_title] !== shouldFlip(USER_ID, t.id))
      .map((t) => ({ topic_id: t.id, inverted: !!snapshot[t.short_title] }));
    expect(putItems()).toHaveLength(expected.length);
    expect(putItems()).toEqual(expect.arrayContaining(expected));
    // The four unanswered topics draw nothing, so they are left to the seed.
    const answeredIds = new Set(answered.map((t) => t.id));
    expect(putItems().every((r) => answeredIds.has(r.topic_id))).toBe(true);
  });

  it("resolves rather than rejecting when the write fails", async () => {
    server.fails = true;
    const onScreen = seedInversions(SNAPSHOT_SEED, topics, {}, {});
    const answers = Object.fromEntries(topics.map((t) => [t.short_title, 3]));

    await expect(
      preserveOrientation({ userId: USER_ID, topics, answers, invertedSpokes: onScreen }),
    ).resolves.toHaveLength(topics.length);
    expect(warnSpy).toHaveBeenCalled();
  });
});
