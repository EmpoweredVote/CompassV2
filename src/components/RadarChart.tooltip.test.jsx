// Hovering a dot has to say what that answer was.
//
// The readings themselves are unit-tested in lib/stanceTooltip.test.js. What
// only the component can answer is the wiring: that a pointer anywhere near a
// dot finds THAT dot and no other, that a comparison's two dots on one spoke
// stay told apart, and that the card goes away again. Those are the parts that
// broke silently in Essentials when the chart's markup moved under them.
//
// RadarChartCore is stood in for, so this does not prove the real chart's
// geometry — it reproduces the one contract the tooltip depends on: a <circle>
// per answer, at angle 2πi/n from straight up, filled by owner. The arithmetic
// that reads that contract back is what lib/stanceTooltip.test.js pins down.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";

const USER_FILL = "#7C6B9E";
const COMPARE_FILL = "#5A9A6E";
const MATCH_FILL = "#fed12e";
const USER_R = 120;
const COMPARE_R = 60;

vi.mock("@empoweredvote/ev-ui", () => ({
  RadarChartCore: ({ data, compareData = {}, size = 400 }) => {
    const center = size / 2;
    const spokes = Object.entries(data || {});
    const n = Math.max(spokes.length, 1);
    const at = (i, r) => [
      center + r * Math.sin((2 * Math.PI * i) / n),
      center - r * Math.cos((2 * Math.PI * i) / n),
    ];
    return (
      <svg data-testid="chart">
        {spokes.map(([title, value], i) => {
          const matches = Number(value) !== 0 && Number(compareData[title]) === Number(value);
          const [x, y] = at(i, USER_R);
          return Number(value) === 0 ? null : (
            <circle key={`u-${title}`} cx={x} cy={y} r="5" fill={matches ? MATCH_FILL : USER_FILL} />
          );
        })}
        {spokes.map(([title, value], i) => {
          const compare = compareData[title];
          if (!compare) return null;
          const matches = Number(compare) === Number(value);
          const [x, y] = at(i, matches ? USER_R : COMPARE_R);
          return <circle key={`c-${title}`} cx={x} cy={y} r="5" fill={matches ? MATCH_FILL : COMPARE_FILL} />;
        })}
      </svg>
    );
  },
}));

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
    id: "t-transit",
    short_title: "Transit",
    stances: [
      { id: "r1", value: 1, text: "Roads first." },
      { id: "r2", value: 2, text: "Keep the buses we have running." },
      { id: "r3", value: 3, text: "Bus lanes on the busiest corridors." },
      { id: "r4", value: 4, text: "Rail where the riders are." },
      { id: "r5", value: 5, text: "Free transit, paid for publicly." },
    ],
  },
  {
    id: "t-schools",
    short_title: "Schools",
    stances: [
      { id: "s1", value: 1, text: "Let families choose and the money follow." },
      { id: "s2", value: 2, text: "Charters alongside the district." },
      { id: "s3", value: 3, text: "Fund the district school in every neighbourhood." },
      { id: "s4", value: 4, text: "Equalise funding across districts." },
      { id: "s5", value: 5, text: "One system, funded by the state." },
    ],
  },
  {
    id: "t-policing",
    short_title: "Policing",
    stances: [
      { id: "p1", value: 1, text: "More officers on the street." },
      { id: "p2", value: 2, text: "Hire, and review use of force." },
      { id: "p3", value: 3, text: "Send a counsellor to mental-health calls." },
      { id: "p4", value: 4, text: "Move whole call types out of policing." },
      { id: "p5", value: 5, text: "Fund the services instead." },
    ],
  },
];

vi.mock("../components/CompassContext", () => ({
  useCompass: () => ({ topics: TOPICS }),
}));

vi.mock("../ThemeProvider", () => ({
  useTheme: () => ({ isDark: false }),
}));

const { default: RadarChart } = await import("./RadarChart.jsx");

let container;
let root;
let realRect;

// jsdom lays nothing out, so every rect is 0×0 at the origin and every dot
// would sit under every pointer. Map a circle's own cx/cy straight to screen
// pixels: the component only ever asks for the dot's centre.
beforeEach(() => {
  realRect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
    if (this.tagName === "circle") {
      const cx = parseFloat(this.getAttribute("cx")) || 0;
      const cy = parseFloat(this.getAttribute("cy")) || 0;
      return { left: cx - 5, top: cy - 5, right: cx + 5, bottom: cy + 5, width: 10, height: 10, x: cx - 5, y: cy - 5 };
    }
    return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  Element.prototype.getBoundingClientRect = realRect;
});

const render = (props) => act(() => { root.render(<RadarChart {...props} />); });

const dotAt = (i, n, r, size = 400) => {
  const center = size / 2;
  return {
    clientX: center + r * Math.sin((2 * Math.PI * i) / n),
    clientY: center - r * Math.cos((2 * Math.PI * i) / n),
  };
};

const hover = (at) => act(() => {
  container.querySelector("svg").dispatchEvent(
    new MouseEvent("mousemove", { bubbles: true, ...at })
  );
});

const leave = () => act(() => {
  container.querySelector("svg").dispatchEvent(
    new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })
  );
});

const card = () => document.querySelector("[data-testid='stance-tooltip']");

const DATA = { Housing: 4, Transit: 2, Schools: 0, Policing: 5 };

describe("RadarChart stance tooltip", () => {
  it("names the spoke and reads back the stance under the pointer", () => {
    render({ data: DATA });
    hover(dotAt(0, 4, USER_R));
    expect(card().textContent).toContain("Housing");
    expect(card().textContent).toContain("Build publicly owned housing at scale.");
  });

  it("reads each spoke separately, inverted or not", () => {
    // invertedSpokes changes where the chart DRAWS a dot, never what it means.
    render({ data: DATA, invertedSpokes: { Policing: true } });
    hover(dotAt(1, 4, USER_R));
    expect(card().textContent).toContain("Keep the buses we have running.");
    hover(dotAt(3, 4, USER_R));
    expect(card().textContent).toContain("Fund the services instead.");
  });

  it("says nothing when the pointer is not on a dot", () => {
    render({ data: DATA });
    hover(dotAt(0, 4, USER_R));
    expect(card()).not.toBe(null);
    // Mid-spoke, well clear of the dot.
    hover(dotAt(0, 4, USER_R - 60));
    expect(card()).toBe(null);
  });

  it("says nothing about a spoke with no answer", () => {
    // Schools is 0: the chart draws no dot, so there is nothing to find there.
    render({ data: DATA });
    hover(dotAt(2, 4, USER_R));
    expect(card()).toBe(null);
  });

  it("clears when the pointer leaves the chart", () => {
    render({ data: DATA });
    hover(dotAt(0, 4, USER_R));
    expect(card()).not.toBe(null);
    leave();
    expect(card()).toBe(null);
  });

  it("gives a write-in back in the person's own words", () => {
    render({
      data: { ...DATA, Housing: 2.5 },
      writeIns: { Housing: "Convert the empty mall downtown." },
    });
    hover(dotAt(0, 4, USER_R));
    expect(card().textContent).toContain("Convert the empty mall downtown.");
    expect(card().textContent).not.toContain("Ease the rules in a few places.");
  });

  it("in a comparison, whichever dot is nearest wins", () => {
    // Both sit on the Housing spoke. The reading has to follow the pointer, not
    // default to one side of the comparison.
    render({ data: DATA, compareData: { Housing: 1, Transit: 2 } });
    hover(dotAt(0, 4, USER_R));
    expect(card().textContent).toContain("Build publicly owned housing at scale.");
    hover(dotAt(0, 4, COMPARE_R));
    expect(card().textContent).toContain("Let the market set what gets built.");
  });

  it("sits above the dot, and drops below it against the top of the window", () => {
    // The card is placed in viewport coordinates. On a phone the chart fills
    // the screen, which puts its top ring under the viewport edge — there, a
    // card drawn above the dot is a card nobody can read.
    render({ data: DATA });
    hover(dotAt(3, 4, USER_R)); // left of centre, mid-height: room above
    expect(card().style.transform).toContain("-100%");
    hover(dotAt(0, 4, USER_R)); // top of the chart, 75px from the viewport top
    expect(card().style.transform).not.toContain("-100%");
  });

  it("reads the agreement dot once, as the stance both of them hold", () => {
    // Equal values are drawn as a single yellow dot; either side is the same
    // sentence, and it must not come back as the topic's bare name.
    render({ data: DATA, compareData: { Transit: 2 } });
    hover(dotAt(1, 4, USER_R));
    expect(card().textContent).toContain("Keep the buses we have running.");
  });
});
