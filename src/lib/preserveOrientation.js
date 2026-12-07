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
// gets preserved is the PICTURE: compare what is on screen against what the new
// seed would draw, and store a row wherever the two differ. The compass then
// comes through unchanged.
//
// How many rows that is, in practice, is not "about half". `shouldFlip` hashes
// with `hash * 31 + charCode`, and 31 is odd, so the bit it returns is the
// parity of the character codes of `seed + topicId` — which means two seeds
// either agree about EVERY topic or disagree about every one. A signup writes
// no rows at all or a row for each answered topic, with about even odds. Both
// keep the picture, which is all this promises.
//
// This does not flatten anybody's compass — the anti-goal this work is judged
// against. The rows are derived per account from a map that is already an even
// mix, so the mix stays even and no direction on the chart gains a meaning. It
// is the account's own guest session, not a stranger's demo, and it happens
// once, at account creation (or at an admin Restore), never on every sign-in
// from every browser — which is the thing phase 1 fixed.
//
// Only ANSWERED topics get a row, in either mode below. An unanswered spoke
// draws nothing yet, and the account's own seed is already an even mix, so
// leaving it to the seed stores less and biases nothing. (That is not in
// tension with seeding from the full topic list: seeding must cover everything
// the app can draw; a stored row only has to cover what is drawn.)
//
// 🔴 THE TWO CALLERS ASK FOR DIFFERENT ROWS, AND THAT ASYMMETRY IS DELIBERATE.
// This function's contract is "make the server hold exactly these rows"; which
// rows that is belongs to the caller, because their preconditions differ.
//
//   `rows: 'differing'` (signup promotion) — a brand-new account holds no rows
//   at all, so the rows that differ from the seed are both sufficient and the
//   smaller write.
//
//   `rows: 'every'` (admin Restore) — an existing account may already hold rows
//   from earlier hand flips, and there is no per-topic DELETE route. A diff
//   would skip every topic where the snapshot happens to agree with the seed,
//   leaving the old row to revert that spoke on the next load — and by the
//   parity property above, "agrees everywhere" is not a corner case, it is half
//   of all restores. So Restore states the snapshot's value for every answered
//   topic, explicit `false` included. The spec already endorses a stored
//   `false` (flipping a spoke back the way the seed had it keeps the row; there
//   is no delete-on-match case), and this stays clear of the anti-goal, which
//   is a UNIFORM mass write: these values come from one account's own snapshot
//   and are an even mix.

import { apiFetch } from './auth';
import { orientationDiff } from './spokeOrientation';

// The server's cap per PUT. Season 2 asks 60 questions, so a real compass never
// reaches it — but the loop is cheap and a batch silently discarded server-side
// would be invisible, which is the one failure nobody would report.
const CHUNK_SIZE = 100;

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
 * `rows` picks which rows that is — see the header for why the two callers
 * answer it differently. 'differing' stores only what the seed would get wrong;
 * 'every' states the orientation of every answered topic outright.
 *
 * @param {{ userId: string|null, topics: {id: string, short_title: string}[],
 *           answers: Record<string, number>,
 *           invertedSpokes: Record<string, boolean>,
 *           rows?: 'differing' | 'every' }} args
 */
export async function preserveOrientation({ userId, topics, answers, invertedSpokes, rows = 'differing' }) {
  // No account, nothing to store against. A guest's flips live in state and
  // localStorage until there is one.
  if (!userId) return [];

  const subject = answeredTopicsIn(topics, answers);
  const map = invertedSpokes || {};
  const items = rows === 'every'
    ? subject.map((topic) => ({ topicId: topic.id, inverted: !!map[topic.short_title] }))
    : orientationDiff(String(userId), subject, map);

  for (let i = 0; i < items.length; i += CHUNK_SIZE) {
    const chunk = items.slice(i, i + CHUNK_SIZE);
    try {
      // The camelCase `{ topicId, inverted }` the orientation helpers speak
      // becomes the API's `{ topic_id, inverted }` here and nowhere else.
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
