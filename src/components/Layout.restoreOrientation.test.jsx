// Restore Stances has to put the compass back the way it was SAVED, and keep it
// that way past the next load.
//
// 🔴 A DIFF AGAINST THE SEED IS NOT ENOUGH, HERE OR ANYWHERE. An account using
// Restore may hold rows from earlier hand flips, and there is no per-topic
// DELETE route — so a topic where the snapshot happens to agree with the seed
// would produce no row, and the old one would survive to revert that spoke on
// the next load. Because `shouldFlip` is parity-additive (see
// lib/preserveOrientation.js), "agrees everywhere" is not a corner case: it is
// half of all restores. preserveOrientation therefore states every answered
// topic outright, for this caller and for signup alike — it has one mode, and
// this file is where the restore half of that is pinned.
//
// The second half is the session you are already in: the context re-seeds from
// its override map whenever a calibration screen runs, so the restored picture
// has to be recorded there too or it reverts before any reload.
//
// Layout is mounted for real here — only its chrome is stubbed — so what is
// under test is the wiring at the call site, not a re-description of it.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { shouldFlip, seedInversions } from "../lib/spokeOrientation.js";

const server = vi.hoisted(() => ({ calls: [] }));
const ui = vi.hoisted(() => ({ profileItems: [] }));

const jsonOk = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });

vi.mock("react-router", () => ({
  useNavigate: () => () => {},
  useLocation: () => ({ pathname: "/results" }),
}));

vi.mock("@empoweredvote/ev-ui", () => ({
  Header: (props) => {
    ui.profileItems = (props.profileMenu && props.profileMenu.items) || [];
    return null;
  },
  SiteFooter: () => null,
  evContext: { setAuthedSlice: () => Promise.resolve(true) },
  getFeedbackUrl: () => "https://example.invalid/feedback",
}));

vi.mock("@empoweredvote/analytics", () => ({ reset: () => {} }));
vi.mock("./ReturnBanner", () => ({ default: () => null }));
vi.mock("../ThemeProvider", () => ({ useTheme: () => ({ isDark: false, toggle: () => {} }) }));

vi.mock("../lib/auth", () => ({
  apiFetch: (url, options) => {
    server.calls.push({ url, options });
    return jsonOk([]);
  },
  signOut: () => Promise.resolve(),
}));

const compass = vi.hoisted(() => ({ value: null }));
vi.mock("./CompassContext", () => ({ useCompass: () => compass.value }));

const { default: Layout } = await import("./Layout.jsx");

const USER_ID = "7f3a1c2e-0000-4000-8000-000000000001";
// Same character-code parity as USER_ID, so the account's own seed already
// draws this snapshot: a diff against it would be empty and write nothing.
const AGREEING_SEED = "guest-5c1d4b2a";

const topics = Array.from({ length: 10 }, (_, i) => ({
  id: `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, "0")}`,
  short_title: `topic-${i}`,
}));
const answered = topics.slice(0, 6);

const putItems = () =>
  server.calls
    .filter((c) => c.url.includes("/compass/orientation") && c.options?.method === "PUT")
    .flatMap((c) => JSON.parse(c.options.body).items);

let container; let root; let setSpokeOrientations; let setInvertedSpokes;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  server.calls = [];
  ui.profileItems = [];
  localStorage.clear();
  vi.spyOn(window, "alert").mockImplementation(() => {});
  setSpokeOrientations = vi.fn();
  setInvertedSpokes = vi.fn();
  compass.value = {
    topics,
    selectedTopics: answered.map((t) => t.id),
    setSelectedTopics: vi.fn(),
    activeLensKey: null,
    answers: {},
    setAnswers: vi.fn(),
    writeIns: {},
    setWriteIns: vi.fn(),
    invertedSpokes: {},
    setInvertedSpokes,
    setSpokeOrientations,
    clearCompassEverywhere: vi.fn(),
    isLoggedIn: true,
    isAdmin: true,
    username: "tester",
    userId: USER_ID,
    setIsLoggedIn: vi.fn(),
    authChecking: false,
    setCompassVersion: vi.fn(),
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function restoreFrom(snapshot) {
  localStorage.setItem("admin_compass_snapshot", JSON.stringify(snapshot));
  act(() => root.render(createElement(Layout, null, null)));
  const restore = ui.profileItems.find((i) => i.label === "Restore stances");
  expect(restore).toBeTruthy();
  await act(async () => { await restore.onClick(); });
}

describe("Restore Stances keeps the snapshot's orientation", () => {
  it("states every answered topic even when the diff against the seed is empty", async () => {
    const invertedSpokes = seedInversions(AGREEING_SEED, topics, {}, {});
    // Nothing here disagrees with the account's own seed — a diff would be empty
    // and a stale stored row would win on the next load.
    expect(answered.every((t) => !!invertedSpokes[t.short_title] === shouldFlip(USER_ID, t.id))).toBe(true);

    await restoreFrom({
      answers: Object.fromEntries(answered.map((t) => [t.short_title, 3])),
      writeIns: {},
      invertedSpokes,
      selectedTopics: answered.map((t) => t.id),
    });

    const rows = putItems();
    expect(rows).toHaveLength(answered.length);
    for (const t of answered) {
      expect(rows).toContainEqual({ topic_id: t.id, inverted: !!invertedSpokes[t.short_title] });
    }
    // Explicit `false`s, which is what overwrites a stale row.
    expect(rows.some((r) => r.inverted === false)).toBe(true);
  });

  it("records the written rows on the context so the session does not revert", async () => {
    // A snapshot that disagrees with the seed, so there is something to record.
    const invertedSpokes = seedInversions("guest-5c1d4b2b", topics, {}, {});

    await restoreFrom({
      answers: Object.fromEntries(answered.map((t) => [t.short_title, 3])),
      writeIns: {},
      invertedSpokes,
      selectedTopics: answered.map((t) => t.id),
    });

    expect(setInvertedSpokes).toHaveBeenCalledWith(invertedSpokes);
    expect(setSpokeOrientations).toHaveBeenCalledTimes(1);

    const applied = setSpokeOrientations.mock.calls[0][0];
    const titleById = new Map(topics.map((t) => [t.id, t.short_title]));
    expect(applied).toEqual(
      Object.fromEntries(putItems().map((r) => [titleById.get(r.topic_id), r.inverted])),
    );

    // What the context redraws from those overrides is the snapshot's picture.
    const redrawn = seedInversions(USER_ID, answered, {}, applied);
    for (const t of answered) {
      expect(!!redrawn[t.short_title]).toBe(!!invertedSpokes[t.short_title]);
    }
  });
});
