// What a dot on the compass is actually saying.
//
// The chart draws a position as a distance from the centre, and inversion can
// flip which end of the spoke that distance means — so the picture alone never
// tells you which of the five stances you picked. These are the three readings
// the tooltip has to get right before any of it reaches the screen: which spoke
// a dot sits on, whose dot it is, and what the stored value says.
//
// Geometry note: the chart places spoke i at angle 2πi/n measured clockwise
// from straight up (x = cx + r·sin a, y = cy − r·cos a). spokeAtAngle inverts
// that, which is why a dot's RADIUS never enters into it — radius is the value,
// and a value can be inverted. The angle is a function of the spoke's index and
// nothing else.
import { describe, it, expect } from "vitest";
import { dotOwner, spokeAtAngle, stanceTooltip } from "./stanceTooltip.js";

const CENTER = 200;

// Where the chart would put a dot on spoke `i` of `n`, `r` from the centre.
const dotAt = (i, n, r) => {
  const angle = (2 * Math.PI * i) / n;
  return [CENTER + r * Math.sin(angle), CENTER - r * Math.cos(angle)];
};

const TOPICS = [
  {
    id: "t-housing",
    short_title: "Housing",
    stances: [
      { id: "h1", value: 1, text: "Let the market set what gets built." },
      { id: "h2", value: 2, text: "Ease the rules in a few places." },
      { id: "h3", value: 3, text: "Fund building where rents rise fastest." },
      { id: "h4", value: 4, text: "Build publicly owned housing at scale." },
      { id: "h5", value: 5, text: "Housing is a right the state guarantees." },
    ],
  },
  {
    // Stances handed back out of order, which the API is free to do: the
    // reading must follow the stance's own `value`, not its array slot.
    id: "t-transit",
    short_title: "Transit",
    stances: [
      { id: "r3", value: 3, text: "Bus lanes on the busiest corridors." },
      { id: "r1", value: 1, text: "Roads first." },
      { id: "r2", value: 2, text: "Keep the buses we have running." },
    ],
  },
];

describe("dotOwner", () => {
  it("reads the fill, because position cannot tell two dots apart", () => {
    expect(dotOwner("#7C6B9E")).toBe("user");
    expect(dotOwner("#5A9A6E")).toBe("compare");
  });

  it("is case-insensitive — the DOM hands back whatever case was written", () => {
    expect(dotOwner("#5a9a6e")).toBe("compare");
    expect(dotOwner("#7c6b9e")).toBe("user");
  });

  it("treats the agreement dot as the compared dot", () => {
    // Yellow is drawn only when the two values are equal, so either side reads
    // the same sentence. Picking one keeps the lookup unambiguous.
    expect(dotOwner("#fed12e")).toBe("compare");
  });

  it("falls back to the user for a fill it does not know", () => {
    expect(dotOwner("")).toBe("user");
    expect(dotOwner(null)).toBe("user");
    expect(dotOwner("rgb(1,2,3)")).toBe("user");
  });
});

describe("spokeAtAngle", () => {
  const spokes = ["Housing", "Transit", "Schools", "Policing"];

  it("names the spoke a dot sits on, whatever its distance from the centre", () => {
    spokes.forEach((title, i) => {
      // Near the centre and far out on the same spoke read the same.
      const [nearX, nearY] = dotAt(i, 4, 20);
      const [farX, farY] = dotAt(i, 4, 160);
      expect(spokeAtAngle(nearX, nearY, CENTER, spokes)).toBe(title);
      expect(spokeAtAngle(farX, farY, CENTER, spokes)).toBe(title);
    });
  });

  it("is not confused by an inverted spoke", () => {
    // Inversion changes only the radius. A dot at ring 1 and the same answer
    // drawn inverted at ring 5 must still name one spoke.
    const [innerX, innerY] = dotAt(3, 4, 30);
    const [outerX, outerY] = dotAt(3, 4, 150);
    expect(spokeAtAngle(innerX, innerY, CENTER, spokes)).toBe("Policing");
    expect(spokeAtAngle(outerX, outerY, CENTER, spokes)).toBe("Policing");
  });

  it("handles the wrap past twelve o'clock", () => {
    // The last spoke of nine sits just anticlockwise of straight up, where a
    // raw angle comparison would call it the first.
    const nine = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
    const [x, y] = dotAt(8, 9, 120);
    expect(spokeAtAngle(x, y, CENTER, nine)).toBe("i");
  });

  it("returns null when there are no spokes to name", () => {
    expect(spokeAtAngle(10, 10, CENTER, [])).toBe(null);
    expect(spokeAtAngle(10, 10, CENTER, null)).toBe(null);
  });
});

describe("stanceTooltip", () => {
  const read = (over) => stanceTooltip({ topics: TOPICS, ...over });

  it("gives the sentence the stored value stands for", () => {
    expect(read({ shortTitle: "Housing", value: 4 })).toEqual({
      shortTitle: "Housing",
      text: "Build publicly owned housing at scale.",
      isWriteIn: false,
    });
  });

  it("follows the stance's own value, not its place in the array", () => {
    expect(read({ shortTitle: "Transit", value: 2 }).text).toBe("Keep the buses we have running.");
    expect(read({ shortTitle: "Transit", value: 3 }).text).toBe("Bus lanes on the busiest corridors.");
  });

  it("says nothing for a spoke with no answer", () => {
    // 0 is how an unanswered topic is carried, and the chart draws no dot for
    // it. Returning a reading here would describe a dot that is not there.
    expect(read({ shortTitle: "Housing", value: 0 })).toBe(null);
    expect(read({ shortTitle: "Housing", value: null })).toBe(null);
    expect(read({ shortTitle: "Housing", value: undefined })).toBe(null);
  });

  it("gives a write-in back in the user's own words", () => {
    // A write-in is stored as a half step between rings, so it answers to no
    // stance sentence — the only honest reading is what they wrote.
    const t = read({ shortTitle: "Housing", value: 2.5, writeInText: "Convert the empty mall." });
    expect(t).toEqual({
      shortTitle: "Housing",
      text: "Convert the empty mall.",
      isWriteIn: true,
    });
  });

  it("marks a write-in even when its text did not come with it", () => {
    // A compared politician's write-in is not in the user's write-in map. The
    // dot is still a write-in, and must never be read as the nearest ring.
    const t = read({ shortTitle: "Housing", value: 4.5 });
    expect(t.isWriteIn).toBe(true);
    expect(t.text).not.toBe("Build publicly owned housing at scale.");
    expect(t.text).not.toBe("Housing is a right the state guarantees.");
  });

  it("trims a write-in and ignores one that is only whitespace", () => {
    expect(read({ shortTitle: "Housing", value: 2.5, writeInText: "  Build on the lot.  " }).text)
      .toBe("Build on the lot.");
    const blank = read({ shortTitle: "Housing", value: 2.5, writeInText: "   " });
    expect(blank.isWriteIn).toBe(true);
    expect(blank.text).not.toBe("   ");
  });

  it("falls back to the topic's name rather than invent a sentence", () => {
    // A value kept from before a revision trimmed the topic, and a spoke whose
    // topic is not in the list at all.
    expect(read({ shortTitle: "Transit", value: 5 }).text).toBe("Transit");
    expect(read({ shortTitle: "Ferries", value: 2 }).text).toBe("Ferries");
    expect(stanceTooltip({ shortTitle: "Housing", value: 2, topics: null }).text).toBe("Housing");
  });

  it("rounds a value that arrives as a string", () => {
    expect(read({ shortTitle: "Housing", value: "1" }).text).toBe("Let the market set what gets built.");
  });
});
