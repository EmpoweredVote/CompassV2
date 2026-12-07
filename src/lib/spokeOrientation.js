// Which way round a spoke is drawn.
//
// Half the spokes on a compass are drawn inverted — ring 5 nearest the centre
// instead of ring 1 — chosen by a coin flip. That is deliberate and purely
// visual: the stored value never changes, and the flip is what stops any
// direction on the chart from reading as a political side. See the compass
// philosophy note; a compass drawn all one way round is a compass that takes a
// position.
//
// 🔴 THE SEED DECIDES WHOSE COMPASS IT IS. This used to be `guestId` — a random
// UUID minted per browser profile, never cleared at sign-in and shared with
// every guest session on that browser. So one account was oriented differently
// in every browser it signed in from, and a guest demo on the same machine
// re-seeded the orientation that account would be drawn with afterwards. The
// seed is the user id whenever we have one, so an account's compass looks the
// same wherever they open it, and nothing a guest does can re-orient it.

/**
 * The seed an orientation should be computed from.
 *
 * Falls back to the guest id while signed in but before the user id has
 * arrived: seeding from an undefined user would orient the compass one way and
 * re-orient it a moment later.
 */
export function inversionSeed({ isLoggedIn, userId, guestId }) {
  return isLoggedIn && userId ? String(userId) : String(guestId ?? "");
}

/** Deterministic coin flip for one topic under one seed. */
export function shouldFlip(seed, topicId) {
  let hash = 0;
  const str = String(seed) + String(topicId);
  for (let i = 0; i < str.length; i++) {
    hash = ((hash * 31) + str.charCodeAt(i)) >>> 0;
  }
  return (hash & 1) === 1;
}

/**
 * The orientation map for `topicsArray` under `seed`, laid over `prev`.
 *
 * Topics that should NOT be flipped are deleted rather than left alone, so an
 * orientation carried over from an earlier seed cannot survive as a stale
 * `true`. Topics outside `topicsArray` are untouched — a lens shows eight
 * spokes and must not wipe the orientation of the other thirty-odd.
 */
export function seedInversions(seed, topicsArray, prev) {
  const next = { ...(prev || {}) };
  for (const topic of topicsArray || []) {
    if (shouldFlip(seed, topic.id)) {
      next[topic.short_title] = true;
    } else {
      delete next[topic.short_title];
    }
  }
  return next;
}
