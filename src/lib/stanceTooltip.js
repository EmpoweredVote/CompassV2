// Reading a dot on the compass back into words.
//
// The chart is deliberately unreadable on its own: a spoke can be drawn
// inverted (see lib/spokeOrientation.js), so "far from the centre" means one
// thing on one spoke and the opposite on the next. That is the point — no
// direction on the chart reads as a political side — but it leaves the picture
// unable to say what any single answer WAS. These three readings are what the
// hover tooltip puts back, and they are kept here, out of the component, so
// they can be tested without a DOM: which spoke a dot belongs to, whose dot it
// is, and what the stored value says.
//
// Essentials does the same job inside CompassCard. The output matches it on
// purpose — the same hover on either app should say the same thing.
import { isWriteIn } from "./writeIn";

// The fills RadarChartCore gives its dots. Position cannot tell a user dot from
// a compared one — in a comparison they sit on the same spoke — so the fill is
// the only thing that says whose answer a dot is.
export const USER_FILL = "#7c6b9e";
export const COMPARE_FILL = "#5a9a6e";
// Drawn when the two values are equal; either side reads the same sentence.
export const MATCH_FILL = "#fed12e";

export function dotOwner(fill) {
  const f = String(fill || "").toLowerCase();
  return f === COMPARE_FILL || f === MATCH_FILL ? "compare" : "user";
}

/**
 * The short_title of the spoke a dot sits on.
 *
 * The chart puts spoke i of n at angle 2πi/n clockwise from straight up:
 * x = cx + r·sin(a), y = cy − r·cos(a). Only the angle is a function of the
 * spoke; the radius is the answer, and an inverted spoke draws the same answer
 * at the other end. So this reads the angle and ignores the distance entirely.
 *
 * `cx`/`cy` are the dot's coordinates in the chart's own units (its cx/cy
 * attributes), and `center` is size/2 in those same units.
 */
export function spokeAtAngle(cx, cy, center, spokeTitles) {
  const spokes = Array.isArray(spokeTitles) ? spokeTitles : [];
  if (spokes.length === 0) return null;
  const raw = Math.atan2(cx - center, -(cy - center));
  const TAU = 2 * Math.PI;
  const norm = ((raw % TAU) + TAU) % TAU;
  let best = null;
  let bestDiff = Infinity;
  for (let i = 0; i < spokes.length; i++) {
    const spokeAngle = (TAU * i) / spokes.length;
    const gap = Math.abs(norm - spokeAngle);
    // The short way round, so the last spoke of n is not read as the first.
    const diff = Math.min(gap, TAU - gap);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = spokes[i];
    }
  }
  return best;
}

/**
 * What to say about one dot, or null when there is nothing to say.
 *
 * Returns { shortTitle, text, isWriteIn }.
 *
 * A write-in is stored as a half step between rings and answers to no stance
 * sentence, so it is reported as the person's own words. When those words did
 * not come with it — a compared politician's write-in is not in this user's
 * write-in map — it is still reported AS a write-in rather than rounded to the
 * nearest ring, which would put a sentence in their mouth that they did not
 * pick.
 */
export function stanceTooltip({ shortTitle, value, topics, writeInText }) {
  if (value == null || Number(value) === 0 || Number.isNaN(Number(value))) return null;
  const num = Number(value);

  if (isWriteIn(num)) {
    const own = typeof writeInText === "string" ? writeInText.trim() : "";
    return {
      shortTitle,
      text: own || "A written-in answer.",
      isWriteIn: true,
    };
  }

  const list = Array.isArray(topics) ? topics : [];
  const topic = list.find((t) => t && t.short_title === shortTitle);
  const stances = (topic && topic.stances) || [];
  const ring = Math.round(num);
  // By the stance's own value first: the API is free to hand the five back in
  // any order, and the array slot is only a stand-in for a missing value.
  const hit = stances.find((s) => s && Number(s.value) === ring) || stances[ring - 1];
  return {
    shortTitle,
    text: (hit && hit.text) || shortTitle,
    isWriteIn: false,
  };
}
