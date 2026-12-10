// Keeping the compass that is on screen when the seed underneath it changes.
//
// Which way round a spoke is drawn is a pure function of (seed, topicId), and
// the seed is whose compass it is: a guest is seeded from their guest id, an
// account from its user id. Those are different seeds, so the identical set of
// answers comes out of signup with about half the spokes the other way up — for
// no reason the person can see, in the one moment they are most likely to be
// watching.
//
// 🔴 "CARRY THE GUEST'S FLIPS UP" HAS NO LITERAL READING. A guest's orientation
// map is seed plus hand flips, indistinguishable, and because seedInversions
// deletes rather than storing `false` it holds ONLY the `true` entries. Nothing
// in it says which `true`s were the coin flip and which were the hand. So what
// gets preserved is the PICTURE: the orientation of every answered topic is
// stated outright, explicit `false` included, and the compass comes through
// unchanged because the new seed is left with no say in it.
//
// This does not flatten anybody's compass — the anti-goal this work is judged
// against. The rows are derived per account from a map that is already an even
// mix, so the mix stays even and no direction on the chart gains a meaning. It
// is the account's own guest session, not a stranger's demo, and it happens
// once, at account creation (or at an admin Restore), never on every sign-in
// from every browser — which is the thing phase 1 fixed.
//
// Only ANSWERED topics get a row. An unanswered spoke
// draws nothing yet, and the account's own seed is already an even mix, so
// leaving it to the seed stores less and biases nothing. (That is not in
// tension with seeding from the full topic list: seeding must cover everything
// the app can draw; a stored row only has to cover what is drawn.)
//
// 🔴 THERE IS ONE MODE, AND WRITING ONLY THE DIFFERING ROWS IS NOT A SMALLER
// VERSION OF IT — IT IS A BUG. There is no per-topic DELETE route, so a write
// that names only the topics the new seed would draw differently is safe ONLY
// against a server holding nothing for the rest. Neither caller can establish
// that:
//
//   Admin Restore — the account plainly may hold rows from earlier hand flips.
//
//   Signup promotion — useEvContextPromotion gates on "the API has no answers
//   AND ev-context has a populated guest compass". Neither means the account
//   was created a second ago, and orientation is season-less while answers are
//   scoped to the open season: an account with rows from an earlier season and
//   no answers in this one, on a browser where someone has since built a guest
//   compass, passes the gate.
//
// And the topics a diff would skip are not a scattering. `shouldFlip` hashes
// with `hash * 31 + charCode`, and 31 is odd, so the bit it returns is the
// parity of the character codes of `seed + topicId` — two seeds therefore
// either agree about EVERY topic or disagree about every one. "The diff is
// empty" is not a corner case: it is HALF of all signups and half of all
// restores, and it is precisely the half where every stale row survives to
// revert, on the next load, the picture that was just preserved.
//
// So this function has no choice to offer a caller. It states the picture's
// value for every answered topic, explicit `false` included, which is what the
// upsert needs to overwrite whatever was there. The spec already endorses a
// stored `false` (flipping a spoke back the way the seed had it keeps the row;
// there is no delete-on-match case), and this stays clear of the anti-goal,
// which is a UNIFORM mass write: these values come from one account's own
// picture and are an even mix. The cost is at most one extra 100-item chunk,
// once, per signup or restore.

import { apiFetch } from './auth';
import { ORIENTATION_CHUNK_SIZE } from './orientationWriter';

// The server's cap per PUT, imported rather than restated: this file and
// lib/orientationWriter.js are the two places that chunk a write, and a second
// copy here would be free to drift. Season 2 asks 60 questions, so a signup
// never reaches the cap — but the loop is cheap and a batch silently discarded
// server-side would be invisible, which is the one failure nobody would report.

/**
 * The topic objects in `topics` that `answers` has a real answer for.
 *
 * `answers` is the client's `{ [short_title]: value }` map. A write-in is a
 * half-step, so the test is "a finite number above zero", not an integer.
 */
export function answeredTopicsIn(topics, answers) {
  const ans = answers || {};
  return (topics || []).filter((topic) => {
    if (!topic || !topic.short_title) return false;
    const raw = ans[topic.short_title];
    const value = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(value) && value > 0;
  });
}

/**
 * Store whatever it takes for `userId`'s compass to be drawn exactly as
 * `invertedSpokes` has it today.
 *
 * Resolves to the rows it wrote, and NEVER REJECTS. Both callers have already
 * written the answers by the time they get here — a signup must not fail, and a
 * restore must not stop, because an orientation PUT did. A failed write is
 * silent to the user by design (see the spec) and `console.warn`s instead.
 *
 * Which rows that is was once a choice the caller made. It is not one: see the
 * header. Every answered topic is stated outright, explicit `false` included.
 *
 * @param {{ userId: string|null, topics: {id: string, short_title: string}[],
 *           answers: Record<string, number>,
 *           invertedSpokes: Record<string, boolean> }} args
 */
export async function preserveOrientation({ userId, topics, answers, invertedSpokes }) {
  // No account, nothing to store against. A guest's flips live in state and
  // localStorage until there is one.
  if (!userId) return [];

  const map = invertedSpokes || {};
  const items = answeredTopicsIn(topics, answers)
    .map((topic) => ({ topicId: topic.id, inverted: !!map[topic.short_title] }));

  for (let i = 0; i < items.length; i += ORIENTATION_CHUNK_SIZE) {
    const chunk = items.slice(i, i + ORIENTATION_CHUNK_SIZE);
    try {
      // The camelCase `{ topicId, inverted }` the orientation helpers speak
      // becomes the API's `{ topic_id, inverted }`. ONE OF TWO PLACES THAT DO
      // THIS — the other is putOrientation in components/CompassContext.jsx,
      // which is the live-flip path. This one is the write that signup and
      // Restore await. Change the wire shape and both have to move.
      const res = await apiFetch('/compass/orientation', {
        method: 'PUT',
        body: JSON.stringify({
          items: chunk.map(({ topicId, inverted }) => ({ topic_id: topicId, inverted: !!inverted })),
        }),
      });
      if (!res || !res.ok) {
        throw new Error(`orientation write failed (${res ? res.status : 'no response'})`);
      }
    } catch (err) {
      console.warn('Could not save spoke orientation', err);
    }
  }

  return items;
}

/**
 * The rows as the client's own orientation map speaks them:
 * `{ [short_title]: boolean }`, which is what `setSpokeOrientations` takes.
 *
 * The durable write above is what survives a reload; this is what the caller
 * hands the context so the compass on screen ALREADY matches it. Without that
 * second step the person watches their compass invert at signup and we have
 * only moved the bug to the moment before the next load. Rows naming a topic
 * this build cannot resolve are dropped, exactly as hydration drops them.
 */
export function toShortTitleMap(topics, rows) {
  const titleById = new Map((topics || []).map((t) => [t.id, t.short_title]));
  const out = {};
  for (const { topicId, inverted } of rows || []) {
    const shortTitle = titleById.get(topicId);
    if (shortTitle) out[shortTitle] = !!inverted;
  }
  return out;
}
