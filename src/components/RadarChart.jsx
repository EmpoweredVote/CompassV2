import { useCallback, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useCompass } from "../components/CompassContext";
import { useTheme } from "../ThemeProvider";
import { RadarChartCore } from "@empoweredvote/ev-ui";
import { dotOwner, spokeAtAngle, stanceTooltip } from "../lib/stanceTooltip";

// How close the pointer has to come to a dot, in screen pixels. The dots are
// r=5, so this is a generous target — the chart shrinks to fit its box, and on
// a small screen an exact hit would be unreachable.
const HIT_PX = 20;

export default function RadarChart({
  highlightedSpoke = null,
  data,
  compareData,
  writeIns,
  size = 400,
  ...props
}) {
  const { topics } = useCompass();
  const { isDark } = useTheme();
  const hostRef = useRef(null);
  const [tooltip, setTooltip] = useState(null);

  // Find the dot nearest the pointer in screen space, then ask it which spoke
  // it sits on (by angle — see lib/stanceTooltip.js) and whose answer it is (by
  // fill). Nothing here reads a radius: an inverted spoke draws the same answer
  // at the other end, and radius maths would read it as the opposite stance.
  const handleMouseMove = useCallback((e) => {
    const host = hostRef.current;
    if (!host) return;
    let nearest = null;
    let nearestDist = HIT_PX;
    for (const circle of host.querySelectorAll("svg circle")) {
      const box = circle.getBoundingClientRect();
      const d = Math.hypot(
        e.clientX - (box.left + box.width / 2),
        e.clientY - (box.top + box.height / 2),
      );
      if (d < nearestDist) {
        nearestDist = d;
        nearest = circle;
      }
    }
    if (!nearest) {
      setTooltip(null);
      return;
    }

    const cx = parseFloat(nearest.getAttribute("cx") ?? "0");
    const cy = parseFloat(nearest.getAttribute("cy") ?? "0");
    const shortTitle = spokeAtAngle(cx, cy, size / 2, Object.keys(data || {}));
    if (!shortTitle) {
      setTooltip(null);
      return;
    }

    const owner = dotOwner(nearest.getAttribute("fill"));
    const value = owner === "compare"
      ? (compareData || {})[shortTitle]
      : (data || {})[shortTitle];
    const reading = stanceTooltip({
      shortTitle,
      value,
      topics,
      // The write-in map holds this person's own words. A compared politician's
      // write-in is not in it, and must not be labelled with the user's text.
      writeInText: owner === "user" ? (writeIns || {})[shortTitle] : undefined,
    });
    if (!reading) {
      setTooltip(null);
      return;
    }

    const box = nearest.getBoundingClientRect();
    setTooltip({ x: box.left + box.width / 2, top: box.top, bottom: box.bottom, ...reading });
  }, [data, compareData, writeIns, topics, size]);

  // mouseout bubbles where mouseleave does not, and the wrapper below draws no
  // box of its own — so leaving is read from where the pointer went.
  const handleMouseOut = useCallback((e) => {
    const host = hostRef.current;
    if (host && e.relatedTarget instanceof Node && host.contains(e.relatedTarget)) return;
    setTooltip(null);
  }, []);

  // The card normally sits above the dot. Against the top of the window there
  // is nowhere above to sit, so it drops below instead — on a phone the chart
  // fills the screen and its top ring is right under the viewport edge.
  const below = tooltip ? tooltip.top < 90 : false;

  return (
    // display:contents, so this wrapper takes part in the DOM (the ref and the
    // handlers need it) without taking part in layout. The chart's own svg is
    // sized by the caller's box — `max-h-full` and the rest resolve against the
    // same parent they did before this wrapper existed.
    <div
      ref={hostRef}
      style={{ display: "contents" }}
      onMouseMove={handleMouseMove}
      onMouseOut={handleMouseOut}
    >
      <RadarChartCore
        topics={topics}
        data={data}
        compareData={compareData}
        writeIns={writeIns}
        size={size}
        padding={90}
        maxLabelLines={3}
        lineColor={isDark ? "#9ca3af" : "black"}
        ringColor={isDark ? "#4b5563" : "#ccc"}
        highlightedSpoke={highlightedSpoke}
        {...props}
      />
      {tooltip && createPortal(
        <div
          data-testid="stance-tooltip"
          role="tooltip"
          style={{
            position: "fixed",
            left: tooltip.x,
            top: below ? tooltip.bottom + 8 : tooltip.top - 8,
            transform: below ? "translateX(-50%)" : "translate(-50%, -100%)",
            background: isDark ? "#2a3347" : "#ffffff",
            border: isDark ? "1px solid #59B0C4" : "1px solid #d1d5db",
            borderRadius: 8,
            padding: "6px 11px",
            lineHeight: 1.45,
            color: isDark ? "#EBEDEF" : "#111",
            boxShadow: isDark ? "0 2px 12px rgba(0,0,0,0.5)" : "0 2px 8px rgba(0,0,0,0.12)",
            maxWidth: 220,
            zIndex: 9999,
            pointerEvents: "none",
            fontFamily: "Manrope, sans-serif",
          }}
        >
          <div style={{ fontSize: 12, fontWeight: 700, textDecoration: "underline", marginBottom: 2, textTransform: "capitalize" }}>
            {tooltip.shortTitle}
          </div>
          <div style={{ fontSize: 13 }}>
            {tooltip.isWriteIn && (
              <span style={{ fontStyle: "italic", opacity: 0.75 }}>Written in: </span>
            )}
            {tooltip.text}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
