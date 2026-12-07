// Sends spoke-orientation flips to the server without letting them race.
//
// A flip is fire-and-forget: local state and localStorage change at once and the
// request never blocks the UI. That means two quick flips of one spoke put two
// requests in the air together, and nothing orders them — if the older one lands
// last, the server keeps the older value, and the user only finds out on their
// next load when the spoke is drawn the way they flipped it away from.
//
// So the rule is per topic: at most one request naming a topic is in flight. A
// write of that topic made meanwhile is held, last value wins, and goes out once
// the in-flight request settles. Topics are tracked separately, so a 60-spoke
// batch is never queued behind one stray flip. Every request names only the
// topics it was given — never the whole orientation map — so one tab cannot
// revert another tab's flip of a different spoke.
//
// Items are camelCase `{ topicId, inverted }`; the caller's `put` owns the
// conversion to the API's shape.

// The server's cap per PUT, and the client's single copy of it: lib/
// preserveOrientation.js imports this one rather than keeping a second. Season
// 2 asks 60 questions and Stance Max writes them all, so it must not be
// lowered. 🔴 The BACKEND holds its own copy, in the PUT /compass/orientation
// request schema (EV-Accounts). That one cannot be imported from here and must
// be changed in step with this: a chunk over the server's cap is rejected
// whole, and a failed orientation write is silent to the user by design.
export const ORIENTATION_CHUNK_SIZE = 100;

/**
 * @param {(items: {topicId: string, inverted: boolean}[]) => Promise<unknown>} put
 * @returns {{ write(items: {topicId: string, inverted: boolean}[]): void,
 *             reset(): void }}
 */
export function makeOrientationWriter(put) {
  const inFlight = new Set(); // topicIds named by a request that has not settled
  const pending = new Map(); // topicId -> latest value held behind an in-flight one

  function send(items) {
    for (let i = 0; i < items.length; i += ORIENTATION_CHUNK_SIZE) {
      sendChunk(items.slice(i, i + ORIENTATION_CHUNK_SIZE));
    }
  }

  function sendChunk(chunk) {
    for (const { topicId } of chunk) inFlight.add(topicId);

    let request;
    try {
      request = Promise.resolve(put(chunk));
    } catch (err) {
      request = Promise.reject(err);
    }

    request
      .catch((err) => {
        // Silent to the user by design; a batch carries many spokes, so say so.
        console.warn("Could not save spoke orientation", err);
      })
      .then(() => {
        const followUp = [];
        for (const { topicId } of chunk) {
          inFlight.delete(topicId);
          if (pending.has(topicId)) {
            followUp.push({ topicId, inverted: pending.get(topicId) });
            pending.delete(topicId);
          }
        }
        if (followUp.length) send(followUp);
      });
  }

  return {
    write(items) {
      // Last value wins within one call, so a topic never lands in two chunks.
      const latest = new Map();
      for (const { topicId, inverted } of items ?? []) latest.set(topicId, inverted);

      const now = [];
      for (const [topicId, inverted] of latest) {
        if (inFlight.has(topicId)) pending.set(topicId, inverted);
        else now.push({ topicId, inverted });
      }
      send(now);
    },

    // Forget everything this writer is holding, because the compass it was
    // holding it for has gone: sign-out, an account switch, or a clear. A held
    // write belongs to the account that made it, and letting it go out after
    // the session ends is the same class of bug as a read landing after
    // sign-out. A request already on the wire cannot be recalled — this only
    // stops the follow-up behind it, and frees the topic so the next owner's
    // first flip does not queue behind a request nobody is waiting for.
    reset() {
      inFlight.clear();
      pending.clear();
    },
  };
}
