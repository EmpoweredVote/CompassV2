// 260426-mw6 — promotion for users who calibrated as a guest before signing up.
// Fires only when the API has zero answers AND ev-context has a populated guest
// compass slice. Posts each guest answer to /compass/answers (no batch endpoint
// exists), then stores the spoke orientations that keep the compass looking the
// way it looked a second ago.
//
// 🔴 THE ANSWER POST NO LONGER CARRIES `inverted`. It never belonged on the
// answer row: `inform.compass_responses` is unique on (user_id, topic_id,
// season_id), so an orientation kept there is re-randomised at the next season
// rollover. Orientation has its own table now. The COLUMN stays exactly where it
// is — not dropped, not re-typed, not backfilled; this only stops the client
// sending it.
//
// It lives here rather than inside CombinedPage so it can be tested without
// mounting a two-thousand-line page, and so the page keeps fast refresh (a file
// that exports anything but components loses it). See
// pages/CombinedPage.promoteOrientation.test.jsx.

import { apiFetch } from './auth';
import { preserveOrientation, toShortTitleMap } from './preserveOrientation';

/**
 * Build the `apiWriter` useEvContextPromotion calls with the guest's compass.
 *
 * @param {{ topics: {id: string, short_title: string}[], userId: string|null,
 *           setAnswers: Function, setInvertedSpokes: Function,
 *           setWriteIns: Function, setSpokeOrientations: Function }} deps
 */
export function makeCompassPromoteWriter({
  topics,
  userId,
  setAnswers,
  setInvertedSpokes,
  setWriteIns,
  setSpokeOrientations,
}) {
  return async (compassPayload) => {
    const ans = (compassPayload && (compassPayload.answers || compassPayload.a)) || {};
    const inv = (compassPayload && (compassPayload.invertedSpokes || compassPayload.i)) || {};
    const writeIns = (compassPayload && (compassPayload.writeIns || compassPayload.w)) || {};
    // Map short_title back to topic_id for the API.
    const titleToId = new Map(topics.map((t) => [t.short_title, t.id]));
    for (const [shortTitle, value] of Object.entries(ans)) {
      const topic_id = titleToId.get(shortTitle);
      if (!topic_id) continue;
      const numeric = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(numeric) || numeric <= 0) continue;
      const body = {
        topic_id,
        value: numeric,
      };
      if (typeof writeIns[shortTitle] === 'string' && writeIns[shortTitle].length > 0) {
        body.write_in_text = writeIns[shortTitle];
      }
      const res = await apiFetch('/compass/answers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res || !res.ok) {
        throw new Error(`Failed to save answer for ${shortTitle} (${res?.status ?? 'no response'})`);
      }
    }

    // The guest was seeded from their guest id and this account is seeded from
    // its user id, so the same answers would be drawn differently either side
    // of signup. Stating the orientation of every answered topic is what brings
    // the picture through unchanged. This runs AFTER the answers and cannot
    // reject: a failed orientation write must not turn a saved compass into a
    // failed promotion, and the answers are already on the server by the time
    // it runs.
    //
    // 🔴 `rows: 'every'`, NOT A DIFF AGAINST THE NEW SEED. The diff is only
    // sufficient if the account holds no orientation rows, and nothing here
    // establishes that. useEvContextPromotion fires on "the API has no answers
    // AND ev-context has a populated guest compass" — neither of which means
    // the account was created a second ago. Orientation is season-less while
    // answers are scoped to the open season, so an account holding rows from an
    // earlier season, on a browser where someone has since built a guest
    // compass, satisfies the gate. A diff would then skip every topic where the
    // guest's picture happens to agree with the new seed — half of all such
    // promotions, by the parity property in preserveOrientation.js — and leave
    // the stale row to revert that spoke on the next load. The cost of 'every'
    // is at most one extra 100-item chunk, once, at signup.
    const orientationRows = await preserveOrientation({
      userId, topics, answers: ans, invertedSpokes: inv, rows: 'every',
    });

    // Mirror into local context so the chart/library reflect the new answers
    // without a reload. This is layered on top of the hook's authed-slice
    // mirror — both are idempotent.
    setAnswers((prev) => ({ ...prev, ...ans }));
    if (Object.keys(inv).length > 0) {
      setInvertedSpokes((prev) => ({ ...prev, ...inv }));
    }
    if (Object.keys(writeIns).length > 0) {
      setWriteIns((prev) => ({ ...prev, ...writeIns }));
    }

    // 🔴 THE DRAWN MAP ALONE IS NOT ENOUGH. setInvertedSpokes above paints the
    // guest's picture, but the context re-seeds from `orientationOverrides`
    // whenever a calibration screen calls initRandomInversions — and those
    // overrides are empty on a fresh account until the next load hydrates the
    // rows just written. The spokes would then revert mid-session, which is the
    // very thing this task exists to prevent, merely moved later. Recording the
    // rows as overrides closes that window.
    //
    // The cost is one duplicate upsert of the same values, because
    // setSpokeOrientations also writes through. That is accepted deliberately:
    // it is one extra request, once, at account creation, the values are
    // identical, and the writer coalesces per topic. The awaited PUT above
    // stays because it is the durable guarantee — this call is fire-and-forget
    // and would tell us nothing about whether the rows landed.
    if (setSpokeOrientations && orientationRows.length > 0) {
      setSpokeOrientations(toShortTitleMap(topics, orientationRows));
    }
  };
}
