// Signing up must not redraw the compass you are looking at.
//
// Which way round a spoke is drawn is a pure function of (seed, topicId). A
// guest is seeded from their guest id; an account is seeded from its user id.
// Those are different seeds, so the identical set of answers can come out of
// signup with the spokes the other way up — for no reason the person can see,
// in the one moment they are most likely to be watching.
//
// 🔴 "CARRY THE GUEST'S FLIPS UP" HAS NO LITERAL READING, and that is the thing
// this file exists to pin down. A guest's orientation map is seed plus hand
// flips, indistinguishable, and because seedInversions deletes rather than
// storing `false` it holds ONLY the `true` entries. Nothing in it says which
// `true`s were the coin flip and which were the hand. So promotion preserves
// the PICTURE: it compares what is on screen against what the new account's
// seed would draw, and stores a row wherever the two differ. The third test is
// the one that catches someone mistaking that diff for "the user's hand flips"
// — a guest who never flipped anything still needs rows, because the seeds
// differ.
//
// CombinedPage hands its promotion writer to useEvContextPromotion; the writer
// itself lives in lib/compassPromote.js so this file does not have to mount a
// two-thousand-line page to exercise it.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { shouldFlip, seedInversions } from "../lib/spokeOrientation.js";
import { makeCompassPromoteWriter } from "../lib/compassPromote.js";

const server = vi.hoisted(() => ({ calls: [], orientationFails: false }));

const jsonOk = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

vi.mock("../lib/auth", () => ({
  initAuth: () => Promise.resolve(),
  getToken: () => "test-token",
  clearToken: () => {},
  session: { refresh: () => Promise.resolve({ status: "authenticated" }) },
  publicFetch: () => jsonOk({}),
  apiFetch: (url, options) => {
    server.calls.push({ url, options });
    if (url.includes("/compass/orientation")) {
      if (server.orientationFails) return Promise.resolve({ ok: false, status: 500, json: () => Promise.reject(new Error("nope")) });
      return jsonOk([]);
    }
    return jsonOk({});
  },
  API_BASE: "https://example.invalid/api",
}));

// 🔴 TWO GUEST IDS, AND THE DIFFERENCE BETWEEN THEM IS NOT COSMETIC. `shouldFlip`
// hashes with `hash * 31 + charCode`, and 31 is odd, so the low bit it returns
// is just the parity of the character codes of `seed + topicId`. Two seeds
// therefore never disagree about SOME topics: either they agree about every
// topic (equal parity) or they disagree about every one. So a signup writes
// either no rows at all or a row for every answered topic — both of which keep
// the picture, which is the only thing promotion promises. Fixtures that do not
// say which case they are in test nothing; this file pins down both.
const GUEST_ID = "guest-5c1d4b2b"; // opposite parity: every spoke would be redrawn
const AGREEING_GUEST_ID = "guest-5c1d4b2a"; // same parity: the seeds already agree
const NEW_USER_ID = "7f3a1c2e-0000-4000-8000-000000000001";

const makeTopics = (n) =>
  Array.from({ length: n }, (_, i) => ({
    id: `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, "0")}`,
    short_title: `topic-${i}`,
  }));

const topics = makeTopics(12);
// Six answered, six not: an unanswered topic draws nothing, so it gets no row.
const answeredTitles = ["topic-0", "topic-1", "topic-2", "topic-3", "topic-4", "topic-5"];
const answers = Object.fromEntries(answeredTitles.map((t, i) => [t, (i % 5) + 1]));
const answeredTopics = topics.filter((t) => answeredTitles.includes(t.short_title));

const orientationPuts = () =>
  server.calls.filter((c) => c.url.includes("/compass/orientation") && c.options?.method === "PUT");
const answerPosts = () =>
  server.calls.filter((c) => c.url.includes("/compass/answers") && c.options?.method === "POST");
const putItems = () => orientationPuts().flatMap((c) => JSON.parse(c.options.body).items);

let setSpokeOrientations;

function runPromotion({ invertedSpokes, payloadTopics = topics, payloadAnswers = answers, writeIns = {} }) {
  setSpokeOrientations = vi.fn();
  const writer = makeCompassPromoteWriter({
    topics: payloadTopics,
    userId: NEW_USER_ID,
    setAnswers: vi.fn(),
    setInvertedSpokes: vi.fn(),
    setWriteIns: vi.fn(),
    setSpokeOrientations,
  });
  return writer({ answers: payloadAnswers, invertedSpokes, writeIns });
}

/** The rows that make `topicsArray` redraw under `seed` exactly as `onScreen` has them. */
const expectedRows = (seed, topicsArray, onScreen) =>
  topicsArray
    .filter((t) => !!onScreen[t.short_title] !== shouldFlip(seed, t.id))
    .map((t) => ({ topic_id: t.id, inverted: !!onScreen[t.short_title] }));

let warnSpy;

beforeEach(() => {
  server.calls = [];
  server.orientationFails = false;
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
});

describe("promotion preserves the compass on screen", () => {
  it("writes a row for exactly the answered topics the new seed would draw differently", async () => {
    // A guest map that is seed PLUS two hand flips, one in each direction.
    const onScreen = seedInversions(GUEST_ID, topics, {}, { "topic-1": true, "topic-2": false });

    await runPromotion({ invertedSpokes: onScreen });

    const rows = putItems();
    const expected = expectedRows(NEW_USER_ID, answeredTopics, onScreen);
    expect(expected.length).toBeGreaterThan(0);
    expect(rows).toHaveLength(expected.length);
    expect(rows).toEqual(expect.arrayContaining(expected));

    // Nothing is stored for a topic with no answer: it draws nothing yet, and
    // the account's own seed is already an even mix.
    const answeredIds = new Set(answeredTopics.map((t) => t.id));
    expect(rows.every((r) => answeredIds.has(r.topic_id))).toBe(true);

    // The invariant the rows exist for: lay them over the NEW account's seed
    // and the answered spokes come out exactly as the guest was looking at them.
    const titleById = new Map(topics.map((t) => [t.id, t.short_title]));
    const overrides = Object.fromEntries(rows.map((r) => [titleById.get(r.topic_id), r.inverted]));
    const redrawn = seedInversions(NEW_USER_ID, answeredTopics, {}, overrides);
    for (const t of answeredTopics) {
      expect(!!redrawn[t.short_title]).toBe(!!onScreen[t.short_title]);
    }
  });

  it("sends no `inverted` field on the answer POST", async () => {
    const onScreen = seedInversions(GUEST_ID, topics, {}, { "topic-1": true });

    await runPromotion({ invertedSpokes: onScreen });

    const posts = answerPosts();
    expect(posts).toHaveLength(answeredTitles.length);
    for (const call of posts) {
      const body = JSON.parse(call.options.body);
      expect(Object.keys(body)).not.toContain("inverted");
    }
  });

  it("writes rows for a guest who never flipped a single spoke", async () => {
    // Pure seed, no overrides at all. "No flips" is NOT "no rows": the guest
    // seed and the account seed are independent, so about half the answered
    // spokes would be drawn the other way up without a row to say otherwise.
    const onScreen = seedInversions(GUEST_ID, topics, {}, {});

    await runPromotion({ invertedSpokes: onScreen });

    const rows = putItems();
    const expected = expectedRows(NEW_USER_ID, answeredTopics, onScreen);
    expect(expected.length).toBeGreaterThan(0);
    expect(rows).toHaveLength(expected.length);
    expect(rows).toEqual(expect.arrayContaining(expected));
  });

  it("writes nothing when the two seeds already draw the same compass", async () => {
    // The other half of the all-or-nothing property above: this guest id and
    // this user id have equal parity, so the account's own seed already draws
    // the picture the guest is looking at. Storing rows anyway would be sixty
    // pointless writes on a real compass, and a row that merely restates the
    // seed is a row that outlives a seed change it was never meant to survive.
    const onScreen = seedInversions(AGREEING_GUEST_ID, topics, {}, {});

    await runPromotion({ invertedSpokes: onScreen });

    expect(orientationPuts()).toHaveLength(0);
    expect(answerPosts()).toHaveLength(answeredTitles.length);
  });

  it("brings the drawn compass in line with the rows it just wrote", async () => {
    // 🔴 THE SERVER ROWS ARE ONLY HALF THE PROMISE. The context re-seeds from
    // its override map whenever a calibration screen calls initRandomInversions,
    // and on a fresh account that map is empty until the next load hydrates the
    // rows. Without this the spokes revert mid-session — the bug this task
    // exists to prevent, moved later rather than fixed.
    const onScreen = seedInversions(GUEST_ID, topics, {}, { "topic-1": true, "topic-2": false });

    await runPromotion({ invertedSpokes: onScreen });

    const rows = putItems();
    const titleById = new Map(topics.map((t) => [t.id, t.short_title]));
    const written = Object.fromEntries(rows.map((r) => [titleById.get(r.topic_id), r.inverted]));

    expect(setSpokeOrientations).toHaveBeenCalledTimes(1);
    const applied = setSpokeOrientations.mock.calls[0][0];
    expect(applied).toEqual(written);

    // And what the context will redraw from those overrides is the guest's
    // picture, which is the property the rows exist for.
    const redrawn = seedInversions(NEW_USER_ID, answeredTopics, {}, applied);
    for (const t of answeredTopics) {
      expect(!!redrawn[t.short_title]).toBe(!!onScreen[t.short_title]);
    }
  });

  it("leaves the context alone when the seeds already agree and nothing was written", async () => {
    const onScreen = seedInversions(AGREEING_GUEST_ID, topics, {}, {});

    await runPromotion({ invertedSpokes: onScreen });

    expect(orientationPuts()).toHaveLength(0);
    expect(setSpokeOrientations).not.toHaveBeenCalled();
  });

  it("chunks at 100 rows per request", async () => {
    const many = makeTopics(240);
    const manyAnswers = Object.fromEntries(many.map((t) => [t.short_title, 3]));
    // Every spoke the opposite way up from the account's seed, which is exactly
    // what an opposite-parity guest seed produces — so all 240 need a row, well
    // past the server's cap of 100 per request. "Not inverted" is the ABSENCE
    // of the key, so only the `true`s are written.
    const onScreen = {};
    for (const t of many) if (!shouldFlip(NEW_USER_ID, t.id)) onScreen[t.short_title] = true;

    await runPromotion({ invertedSpokes: onScreen, payloadTopics: many, payloadAnswers: manyAnswers });

    const puts = orientationPuts();
    expect(puts.length).toBe(3);
    for (const call of puts) {
      expect(JSON.parse(call.options.body).items.length).toBeLessThanOrEqual(100);
    }
    expect(putItems()).toHaveLength(240);
  });

  it("leaves the answers written when the orientation write fails", async () => {
    server.orientationFails = true;
    const onScreen = seedInversions(GUEST_ID, topics, {}, {});

    await expect(runPromotion({ invertedSpokes: onScreen })).resolves.toBeUndefined();

    expect(answerPosts()).toHaveLength(answeredTitles.length);
    expect(warnSpy).toHaveBeenCalled();
  });
});
