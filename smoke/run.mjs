// Smoke suite: drives the real app in a real browser and asserts that the
// critical guest paths still work.
//
// Why this exists: `npm run build` only proves the app compiles. The bug in #65
// compiled fine, passed CI, and silently deleted every answer given on
// /calibrate. It was invisible on a fresh browser profile and only appeared once
// the user arrived with a compass already built — which is every real user, and
// every demo. These scenarios reproduce that state on purpose.
//
// Run: npm run smoke        (add --headful to watch, --only=<name> to filter)

import { launch, sweepStaleProfiles, removePendingProfiles } from "./cdp.mjs";
import { startDevServer } from "./server.mjs";
import {
  loadCredentials, loginOnce, resetServerAnswers, putServerAnswer,
  getServerAnswers, setServerSelectedTopics,
  getServerLenses, getServerOrientation,
} from "./auth.mjs";

/** Thrown by a scenario that cannot run here; reported as SKIP, not failure. */
class Skip extends Error {}

const API = "/api/compass";
const BROKER_ORIGIN = "https://ev-context.empowered.vote";
// Where the compare links must point. Production Essentials, unless a run sets
// VITE_ESSENTIALS_URL the same way the app reads it.
const ESSENTIALS_ORIGIN = process.env.VITE_ESSENTIALS_URL || "https://essentials.empowered.vote";
// Absolute API base, for calls that must bypass the dev-server proxy.
const AUTH_API = "https://accounts-api.empowered.vote/api";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/**
 * The open season's topics, for a scenario that seeds a compass out of them.
 *
 * 🔴 WHY THIS IS NOT `(await fetch(...)).json()` INLINE. When the API is having a
 * moment, /compass/topics answers with an error OBJECT rather than a list, and a
 * `topics.length < N` guard does not catch it: `.length` on that object is
 * undefined, and `undefined < 14` is FALSE, so the guard waves it through and the
 * next line dies with "topics.slice is not a function". That is what failed three
 * scenarios on 2026-10-23 within twelve seconds of each other, and it reads like a
 * code defect in the change under test — it cost a day deciding whether an ev-ui
 * bump had broken the Compass. It had not; the API had blinked.
 *
 * So: anything short of a usable list is a Skip that says what came back instead.
 * The minimum is the scenario's own, because a list too short to seed from cannot
 * exercise it either. Entries missing id or short_title are dropped rather than
 * seeded — they would produce a compass the app quietly refuses to render, which
 * surfaces much later as an assertion about something unrelated.
 */
async function fetchTopics(baseUrl, minimum) {
  const res = await fetch(`${baseUrl}${API}/topics`);
  let body;
  try {
    body = await res.json();
  } catch {
    throw new Skip(`/compass/topics answered ${res.status} with a body that is not JSON`);
  }
  if (!Array.isArray(body)) {
    throw new Skip(
      `/compass/topics answered ${res.status} with ${JSON.stringify(body).slice(0, 120)}, not a list`
    );
  }
  const usable = body.filter((t) => t?.id && t?.short_title);
  if (usable.length < minimum) {
    throw new Skip(
      `needs at least ${minimum} topics, the open season served ${usable.length}` +
      (usable.length === body.length ? "" : ` usable of ${body.length}`)
    );
  }
  return usable;
}

// ---------------------------------------------------------------- page helpers

/** Click the first <button> whose trimmed text starts with `text`. */
const clickButton = async (b, text) => {
  const result = await b.evaluate(`(() => {
    const el = [...document.querySelectorAll('button')]
      .find(x => (x.textContent || '').trim().startsWith(${JSON.stringify(text)}));
    if (!el) return 'NOT_FOUND';
    el.click();
    return 'OK';
  })()`);
  assert(result === "OK", `no button starting with ${JSON.stringify(text)}`);
  await b.sleep(900);
};

/** Click the first <button> starting with `text` if one is present. */
const clickButtonIfPresent = async (b, text) => {
  const result = await b.evaluate(`(() => {
    const el = [...document.querySelectorAll('button')]
      .find(x => (x.textContent || '').trim().startsWith(${JSON.stringify(text)}));
    if (!el) return 'NOT_FOUND';
    el.click();
    return 'OK';
  })()`);
  if (result === "OK") await b.sleep(900);
  return result === "OK";
};

// Stance buttons carry data-testid="stance-option" in both the calibration
// overlay and /calibrate, so the suite survives restyling. Do not swap these for
// class-based selectors — a brittle suite gets disabled, which is how #65 shipped.
const STANCE_BUTTONS = `[...document.querySelectorAll('[data-testid="stance-option"]')]`;

// The welcome screen's primary CTA. Named once because guest-onboarding both
// waits on it and clicks it — the onboarding redesign relabelled this from
// "Start with Local Lens" and the two uses must not drift apart again.
const WELCOME_LENS_CTA = "Start with the Local Lens";

// Shown twice on the Local Lens path: once on the lens intro, then again on the
// last slide of the learn carousel.
const LENS_START_CTA = "Start finding my stances";

/**
 * Poll `expression` until it is truthy or `timeoutMs` passes, then return.
 *
 * For replacing a fixed sleep that waited for something observable. It never
 * throws: the assertion that follows decides pass or fail, exactly as it did
 * after the sleep. The timeout is at least the old sleep, so a slow-but-correct
 * app passes as before and a broken one fails at the same assertion — only a
 * passing run gets faster. Do NOT use it where the old sleep proved something
 * did NOT happen (an echo that must not wipe state): there is nothing to wait
 * for, so the full delay is the test.
 */
const settleUntil = async (b, expression, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await b.evaluate(expression)) return;
    await b.sleep(250);
  }
};

/**
 * Wait for a `data-testid` element to exist, then click it.
 *
 * A bare `document.querySelector('[data-testid=…]').click()` throws "Cannot
 * read properties of null" the moment the element is one beat late, and the
 * message names the line rather than the thing that was missing. A lens chip
 * after a navigate is something the suite can SEE, so it waits for it — the
 * README's rule — and still fails loudly, by name, if it never arrives.
 */
const clickTestId = async (b, testId, { timeoutMs = 8000, settleMs = 900 } = {}) => {
  const selector = JSON.stringify(`[data-testid="${testId}"]`);
  await settleUntil(b, `!!document.querySelector(${selector})`, timeoutMs);
  const result = await b.evaluate(`(() => {
    const el = document.querySelector(${selector});
    if (!el) return 'NOT_FOUND';
    el.click();
    return 'OK';
  })()`);
  assert(result === "OK", `no [data-testid="${testId}"] after ${timeoutMs}ms`);
  await b.sleep(settleMs);
};

/**
 * Type into the open write-in card with real text input.
 *
 * Not `el.value = …`: React owns that property, so assigning it updates the
 * DOM and nothing else — the component's state never moves and the card still
 * reads as empty to every path that matters. Input.insertText goes through the
 * browser's own text-input path, which is the one React listens to.
 */
const typeIntoWriteIn = async (b, text) => {
  const focused = await b.evaluate(`(() => {
    const el = document.querySelector('[data-testid="write-in-card"] textarea');
    if (!el) return false;
    el.focus();
    return document.activeElement === el;
  })()`);
  assert(focused, "the write-in card has no focusable textarea");

  await b.send("Input.insertText", { text });
  await b.sleep(400);

  const got = await b.evaluate(
    `(document.querySelector('[data-testid="write-in-card"] textarea') || {}).value`
  );
  assert(got === text, `typing did not reach the textarea: got ${JSON.stringify(got)}`);
};

/**
 * Drag the write-in card onto the stance row at `rowIndex`, with real mouse
 * events. Returns how many stance rows were on screen.
 *
 * Two details decide whether this works at all:
 *
 * - The press must land on the GRIP. Only the grip carries dnd-kit's drag
 *   listeners, because the textarea beside it has to stay typeable.
 * - The travel is measured from the CARD's centre, not the grip's. dnd-kit's
 *   closestCenter compares the dragged NODE's rect against the droppables, not
 *   the cursor — so aiming the pointer at the target row moves the card by the
 *   wrong delta and it lands a slot or two off. Intermittently, which is the
 *   worst way for a suite to be wrong.
 *
 * PointerSensor has a 3px activation distance, hence the stepped move rather
 * than one jump to the destination.
 */
const placeWriteIn = async (b, rowIndex, { steps = 14, overshootPx = 0, settleMs = 1300 } = {}) => {
  const geom = await b.evaluate(`(() => {
    const grip = document.querySelector('[data-testid="write-in-grip"]');
    const card = document.querySelector('[data-testid="write-in-card"]');
    const rows = [...document.querySelectorAll('[data-testid="stance-row"]')];
    const row = rows[${rowIndex}];
    if (!grip || !card || !row) return null;
    const mid = (el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    };
    const g = mid(grip);
    return { gx: g.x, gy: g.y, dy: mid(row).y - mid(card).y, rows: rows.length };
  })()`);
  assert(geom, `no write-in card, grip or stance row ${rowIndex} to drag onto`);

  const travel = geom.dy + overshootPx;
  const mouse = (type, y, extra) =>
    b.send("Input.dispatchMouseEvent", { type, x: geom.gx, y, button: "left", ...extra });

  await mouse("mouseMoved", geom.gy, { button: "none", buttons: 0 });
  await mouse("mousePressed", geom.gy, { buttons: 1, clickCount: 1 });
  for (let i = 1; i <= steps; i++) {
    await mouse("mouseMoved", geom.gy + (travel * i) / steps, { buttons: 1 });
    await b.sleep(30);
  }
  await mouse("mouseReleased", geom.gy + travel, { buttons: 0, clickCount: 1 });
  await b.sleep(settleMs);

  return geom.rows;
};

/** Everything a guest's write-in is made of: the half-step value and the words. */
const writeInState = (b) =>
  b.evaluate(`(() => ({
    answers: JSON.parse(localStorage.getItem('answers') || '{}'),
    writeIns: JSON.parse(localStorage.getItem('writeIns') || '{}'),
    inverted: JSON.parse(localStorage.getItem('invertedSpokes') || '{}'),
  }))()`);

/**
 * Open the write-in card on the question currently showing, type `text`, and
 * drag it to the top slot. Returns the topic it answered and the state after.
 *
 * The top slot is chosen because its expected value is exact and known:
 * valueFromPlacement(0, n, inverted) is 0.5 when inverted and n + 0.5 when it
 * is not. An overshoot is safe there — past the first row the index clamps —
 * so the drag does not have to be pixel-perfect to be checkable.
 */
const giveWriteInAnswer = async (b, text) => {
  const before = Object.keys((await writeInState(b)).answers);

  await clickTestId(b, "write-own-option");
  await b.waitFor(`!!document.querySelector('[data-testid="write-in-card"]')`, {
    label: "write-in card",
  });

  await typeIntoWriteIn(b, text);
  const stanceCount = await placeWriteIn(b, 0, { overshootPx: -24 });

  const state = await writeInState(b);
  const fresh = Object.keys(state.answers).filter((k) => !before.includes(k));
  assert(
    fresh.length === 1,
    `expected the write-in to answer exactly one topic, got ${JSON.stringify(fresh)}. ` +
      `If that is empty the drag never registered: dnd-kit's PointerSensor needs a press ` +
      `on [data-testid="write-in-grip"] followed by movement past its 3px activation ` +
      `distance, and the card is placed by ITS centre, not the cursor's.`
  );

  return { topic: fresh[0], stanceCount, state };
};

/**
 * Press one non-text key, through the browser's own input pipeline.
 *
 * Not `el.dispatchEvent(new KeyboardEvent(…))`: a synthetic event has no
 * default action, so a synthetic Tab moves focus nowhere and a synthetic
 * ArrowUp cannot be shown NOT to scroll. Both of those are the point here.
 */
const KEYS = {
  Tab: { code: "Tab", vk: 9 },
  ArrowUp: { code: "ArrowUp", vk: 38 },
  ArrowDown: { code: "ArrowDown", vk: 40 },
};
const pressKey = async (b, key, { shift = false } = {}) => {
  const { code, vk } = KEYS[key];
  const base = {
    key,
    code,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    modifiers: shift ? 8 : 0,
  };
  await b.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  await b.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await b.sleep(120);
};

/** Which test id (if any) the browser's focus is actually sitting on. */
const focusedTestId = (b) =>
  b.evaluate(`(document.activeElement && document.activeElement.dataset
    ? document.activeElement.dataset.testid || null
    : null)`);

/**
 * Place the open write-in card with the keyboard alone, the way a user with no
 * pointer must: Shift+Tab out of the editor onto the handle, then arrow it up.
 *
 * It asserts the handle actually TOOK focus before pressing anything. That is
 * the defect this covers — the handle used to be a plain div carrying the drag
 * listeners, so it was never in the tab order and the arrow keys had nothing
 * to arrive at, while the card's own text told the user to move it. A test
 * that called `.focus()` on the handle would pass over exactly that bug.
 *
 * Returns how many stance rows were on screen.
 */
const placeWriteInByKeyboard = async (b, slotsUp, { settleMs = 1300 } = {}) => {
  const rows = await b.evaluate(
    `document.querySelectorAll('[data-testid="stance-row"]').length`
  );
  assert(rows > 0, "no stance rows to place the write-in among");

  const inEditor = await b.evaluate(`(() => {
    const el = document.querySelector('[data-testid="write-in-card"] textarea');
    if (!el) return false;
    el.focus();
    return document.activeElement === el;
  })()`);
  assert(inEditor, "the write-in card has no focusable textarea");

  await pressKey(b, "Tab", { shift: true });
  const landed = await focusedTestId(b);
  assert(
    landed === "write-in-grip",
    `Shift+Tab out of the editor reached ${JSON.stringify(landed)}, not the write-in ` +
      `handle. The handle must be a real focusable control — a div with dnd-kit's ` +
      `listeners on it is not in the tab order, which is the whole defect this covers.`
  );

  for (let i = 0; i < slotsUp; i++) await pressKey(b, "ArrowUp");
  await b.sleep(settleMs);

  // The handle keeps focus across the moves; losing it would strand the user
  // after the first press.
  const stillThere = await focusedTestId(b);
  assert(
    stillThere === "write-in-grip",
    `focus left the handle during the arrow presses and is now on ${JSON.stringify(stillThere)}`
  );

  return rows;
};
/**
 * Confirm this run's seeded answers are still on the shared account.
 *
 * 🔴 WHY A SCENARIO CHECKS THIS AT ALL. Four scenarios sign into one test
 * account and call DELETE /compass/answers/me to get a known starting state.
 * Two of them running at once destroy each other's seed, and the damage
 * surfaces as the NEXT assertion failing — "12 on the server, but ended up with
 * 1" — which reads as a hydration bug in the app. It is not. It is two runs
 * sharing an account, and it cost a re-run and an investigation to find that
 * out.
 *
 * CI now serialises the smoke job repo-wide, so two PRs cannot do this. A
 * `npm run smoke` on a laptop is outside that lock and still can, which is why
 * the check lives here rather than only in the workflow.
 *
 * Call it immediately before the assertion that would otherwise lie. It is
 * cheap — one GET — and it can only fire when the seed really has gone.
 */
// Sign the page in the way production does since audit F6-05: by the
// httpOnly session cookie. The app restores sign-in from that cookie with
// `GET /api/auth/session`; it no longer accepts a token in the address
// (`#access_token=`), because a link carrying someone else's token would sign
// the visitor into that account.
//
// The browser logs in itself, through the dev server's `/api` proxy, so it
// holds the cookie exactly as a person's browser would. ev-ui's
// `liveApiProxy` rewrites the API's `.empowered.vote` cookie so localhost can
// store it. The page first loads a small same-origin JSON response, so the
// login runs on the dev server's origin without booting the app signed out.
// Storage seeded before this call survives it (same origin).
//
// The cookie stays for the rest of the scenario: a later b.navigate() is
// signed in too. Each scenario has its own browser profile, so it does not
// leak into the next one.
const navigateSignedIn = async (b, url, creds, { settleMs = 10000 } = {}) => {
  const { origin } = new URL(url);
  await b.navigate(`${origin}${API}/topics`, { settleMs: 500 });
  const status = await b.evaluate(`fetch('/api/auth/login', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: ${JSON.stringify(JSON.stringify({ email: creds.email, password: creds.password }))},
  }).then((r) => r.status)`);
  assert(status === 200, `browser sign-in through the /api proxy answered ${status}, not 200`);
  const session = await b.evaluate(
    `fetch('/api/auth/session', { credentials: 'same-origin' }).then((r) => r.status)`
  );
  assert(
    session === 200,
    `signed in, but the session check answered ${session}: the browser did not keep the ` +
      `cookie. ev-ui's liveApiProxy must strip its Domain and Secure flags for localhost.`
  );
  await b.navigate(url, { settleMs });
};

const seedStillOnServer = async (token, seeded) => {
  const have = (await getServerAnswers(token)).length;
  assert(
    have >= seeded,
    `this run seeded ${seeded} answers on the shared test account and the server now holds ` +
      `${have}. Nothing the scenario does removes them, so read it in this order:\n` +
      `  1. Another run was using the same account. CI runs one smoke job at a time repo-wide ` +
      `(see .github/workflows/build-check.yml), but a local \`npm run smoke\` is OUTSIDE that ` +
      `lock — do not start one while CI is running, or point it at a different SMOKE_EMAIL.\n` +
      `  2. If nothing else was running, the app deleted server answers on its own, and THAT ` +
      `is the bug. DELETE /compass/answers/:topicId fires when a write-in is cancelled; ` +
      `/calibrate should never reach it here.`
  );
};

const answeredCount = (b) =>
  b.evaluate(`Object.keys(JSON.parse(localStorage.getItem('answers') || '{}')).length`);

/** The "N / M" counter in the /calibrate header. M is the open season's size. */
const progress = (b) =>
  b.evaluate(`(document.querySelector('[data-testid="calibration-progress"]') || {}).textContent || null`);

/**
 * Put the browser in the state of a returning guest who already built a compass:
 * `count` topics answered and selected, calibration marked complete.
 */
const seedBuiltCompass = async (b, count = 8) =>
  b.evaluate(`(async () => {
    const topics = await (await fetch('${API}/topics')).json();
    const chosen = topics.slice(0, ${count});
    const answers = {};
    chosen.forEach((t, i) => { answers[t.short_title] = (i % 5) + 1; });
    localStorage.setItem('answers', JSON.stringify(answers));
    localStorage.setItem('selectedTopics', JSON.stringify(chosen.map(t => t.id)));
    localStorage.setItem('calibration_completed', 'true');
    return Object.keys(answers).length;
  })()`);

/**
 * Skip unless the custom-lens API is live.
 *
 * /compass/my-lenses ships in EV-Accounts #224. Until that deploys, the path does
 * not match compassRouter and falls through to the admin router, which answers
 * 403 "Admin access required" — a confusing failure that has nothing to do with
 * the frontend under test. Skip loudly instead, so the reason is in the output
 * rather than inferred from a stack trace.
 */
async function requireMyLensesApi(token) {
  const res = await fetch(`${AUTH_API}/compass/my-lenses`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Skip(`/compass/my-lenses not deployed yet (HTTP ${res.status}) — EV-Accounts #224`);
  }
}

// ------------------------------------------------------------------ scenarios

const scenarios = [
  {
    name: "preflight",
    // Establishes that the dependencies the other scenarios rely on are actually
    // live. Without this, a broker outage would make `full-calibration-persists`
    // pass vacuously — it can only catch the #65 regression if the broker is
    // really echoing writes back to the tab.
    async run(b, baseUrl) {
      await b.navigate(`${baseUrl}/calibrate`, { settleMs: 6000 });

      const topics = await b.evaluate(`(async () => {
        const t = await (await fetch('${API}/topics')).json();
        return {
          count: Array.isArray(t) ? t.length : -1,
          withStances: t.filter(x => Array.isArray(x.stances) && x.stances.length > 0).length,
        };
      })()`);
      assert(topics.count > 0, `topics API returned no topics (got ${topics.count})`);
      assert(
        topics.withStances === topics.count,
        `${topics.count - topics.withStances} topics have no stances — /calibrate would render unanswerable questions`
      );

      const categories = await b.evaluate(
        `(async () => (await (await fetch('${API}/categories')).json()).length)()`
      );
      assert(categories > 0, "categories API returned nothing");

      const brokerReachable = await b.evaluate(`(async () => {
        try {
          await fetch('${BROKER_ORIGIN}/', { mode: 'no-cors', cache: 'no-store' });
          return true;
        } catch { return false; }
      })()`);
      assert(brokerReachable, `ev-context broker unreachable at ${BROKER_ORIGIN}`);

      const brokerMounted = await b.waitFor(
        `!!document.querySelector('iframe[src*="ev-context"]')`,
        { label: "ev-context broker iframe mounted" }
      );
      assert(brokerMounted, "app never mounted the ev-context broker iframe");

      return `${topics.count} topics (all with stances), ${categories} categories, broker live`;
    },
  },

  {
    name: "guest-onboarding",
    // The first-run path: a brand new visitor should be able to get all the way
    // to a rendered compass without touching anything but the overlay.
    async run(b, baseUrl) {
      await b.navigate(`${baseUrl}/results`, { settleMs: 9000 });

      // Keyed to the CTA rather than the headline copy. The welcome screen is
      // marketing surface and its prose gets rewritten; the button the test
      // clicks next is the functional affordance. Keeping the gate and the
      // click on the same string means a relabel fails here, pointing at the
      // cause, instead of timing out on a headline that simply got reworded.
      const sawWelcome = await b.waitFor(
        `[...document.querySelectorAll('button')]
           .some(el => (el.textContent || '').trim().startsWith(${JSON.stringify(WELCOME_LENS_CTA)}))`,
        { label: "calibration welcome screen" }
      );
      assert(sawWelcome, "fresh guest never saw the calibration welcome screen");

      await clickButton(b, WELCOME_LENS_CTA);

      // The lens intro's topic list is a list, not a sortable. Reordering it
      // moved nothing a user could see — the screen has asked no question yet,
      // so it has no context in which an order could matter — and a grip that
      // does nothing reads as a deliberate design choice, never as a bug.
      // Pinned on the aria-label the drag handle carried (`Reorder <topic>`),
      // which only that row ever rendered: the pills later in the flow are
      // still draggable and label their control `Remove <topic>`.
      //
      // ⚠ `waitFor`, NOT `settleUntil`. Counting zero grips on a screen that
      // never rendered is a PASS, and this is the only automated pin on the
      // bug that was reported — a pin that can report success from an empty
      // page reads as coverage for a year and was asserting nothing. waitFor
      // throws on timeout, so a missing lens intro fails here, by name.
      const sawLensIntro = await b.waitFor(
        `[...document.querySelectorAll('button')]
           .some(el => (el.textContent || '').trim().startsWith(${JSON.stringify(LENS_START_CTA)}))`,
        { label: "lens intro" }
      );
      assert(sawLensIntro, "never reached the lens intro, so its topic list proves nothing");
      const grips = await b.evaluate(
        `document.querySelectorAll('[aria-label^="Reorder "]').length`
      );
      assert(grips === 0, `the lens intro's topic list invites a drag again: ${grips} handle(s)`);

      // welcome → lens intro → learn carousel → answer. The carousel sits
      // between the lens intro and the first question, and its last slide
      // repeats the lens intro's label, so this walks the "Next →" slides
      // rather than assuming how many there are, then presses through.
      await clickButton(b, LENS_START_CTA);
      for (let i = 0; i < 10; i++) {
        if (!(await clickButtonIfPresent(b, "Next →"))) break;
      }
      await clickButton(b, LENS_START_CTA);

      await b.waitFor(`${STANCE_BUTTONS}.length > 0`, { label: "stance buttons" });

      // Answer all 8 lens topics, advancing with Next each time.
      for (let i = 0; i < 8; i++) {
        // The next question can take longer than clickButton's 900ms to draw,
        // most of all with several scenarios running at once. That flaked as
        // "no stance buttons on lens question 4" on an unchanged main.
        await settleUntil(b, `${STANCE_BUTTONS}.length > 0`, 8000);
        const picked = await b.evaluate(`(() => {
          const btns = ${STANCE_BUTTONS};
          if (!btns.length) return false;
          btns[${i} % btns.length].click();
          return true;
        })()`);
        assert(picked, `no stance buttons on lens question ${i + 1}`);
        await b.sleep(500);
        if (i < 7) await clickButton(b, "Next");
      }

      const answers = await answeredCount(b);
      assert(answers >= 8, `expected >= 8 answers after the lens, got ${answers}`);

      // Leaving the overlay should land on a rendered compass, not an empty state.
      await b.navigate(`${baseUrl}/results`, { settleMs: 8000 });
      const chart = await b.waitFor(`document.querySelectorAll('svg').length > 5`, {
        label: "compass chart",
      });
      assert(chart, "compass chart did not render after onboarding");

      return `${answers} answers recorded, compass renders`;
    },
  },

  {
    name: "full-calibration-persists",
    // Regression for #65. A returning guest with a built compass answers topics
    // on /calibrate that are NOT among their 8 selected ones. Before the fix the
    // ev-context echo overwrote each answer ~25ms after it was given, so the
    // counter never moved off its starting value.
    async run(b, baseUrl) {
      // Seed from a same-origin page that is NOT the app (the topics JSON), so
      // the app's first load already sees the built compass. Seeding from an app
      // page let that first load publish an EMPTY compass to the broker; with
      // #65 back, the reload then applied that stale empty state and failed at
      // the seeding check instead of the assertion this scenario exists for.
      // A real returning user's broker agrees with their own local state.
      await b.navigate(`${baseUrl}${API}/topics`, { settleMs: 1000 });
      const seeded = await seedBuiltCompass(b, 8);
      assert(seeded === 8, `seeding failed, got ${seeded} answers`);

      await b.navigate(`${baseUrl}/calibrate`, { settleMs: 8000 });
      await b.waitFor(`${STANCE_BUTTONS}.length > 0`, { label: "stance buttons" });

      // ⚠ THE DENOMINATOR IS THE OPEN SEASON'S QUESTION COUNT, so it must not be
      // hardcoded — it changed from 44 to 60 the moment Season 2 opened and failed
      // this scenario for a reason that had nothing to do with what it tests.
      // What it tests is that the counter ADVANCES with each answer.
      const before = await progress(b);
      const parsed = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(String(before ?? ""));
      assert(parsed, `expected an "N / M" progress counter, got ${JSON.stringify(before)}`);
      const total = parsed[2];
      assert(
        parsed[1] === "8",
        `expected to start at 8 answered, got ${JSON.stringify(before)}`
      );

      for (let i = 0; i < 6; i++) {
        await b.evaluate(`(() => { const btns = ${STANCE_BUTTONS}; btns[${i} % btns.length].click(); })()`);
        await b.sleep(1100);

        const count = await answeredCount(b);
        assert(
          count === 8 + i + 1,
          `answer ${i + 1} did not stick: expected ${8 + i + 1} answers, got ${count}. ` +
            `This is the #65 failure mode — an answer is written then overwritten by the ` +
            `ev-context echo. Check the answer merge in CompassContext's subscribe callback.`
        );
      }

      const after = await progress(b);
      assert(
        after === `14 / ${total}`,
        `expected "14 / ${total}" after 6 answers, got ${JSON.stringify(after)}`
      );

      return `8 / ${total} -> ${after}, all 6 answers persisted`;
    },
  },

  {
    name: "answers-survive-navigation",
    // The other half of #65: a full calibration used to be truncated back to the
    // 8 selected topics on the next compass page load.
    async run(b, baseUrl) {
      // Seed from a same-origin page that is NOT the app (the topics JSON), so
      // the app's first load already sees the built compass. Seeding from an app
      // page let that first load publish an EMPTY compass to the broker; with
      // #65 back, the reload then applied that stale empty state and failed at
      // the seeding check instead of the assertion this scenario exists for.
      // A real returning user's broker agrees with their own local state.
      await b.navigate(`${baseUrl}${API}/topics`, { settleMs: 1000 });
      await seedBuiltCompass(b, 8);

      // Add answers beyond the selected 8 — the state that triggered the bug.
      await b.evaluate(`(async () => {
        const topics = await (await fetch('${API}/topics')).json();
        const answers = JSON.parse(localStorage.getItem('answers'));
        topics.slice(8, 20).forEach((t, i) => { answers[t.short_title] = (i % 5) + 1; });
        localStorage.setItem('answers', JSON.stringify(answers));
      })()`);

      const before = await answeredCount(b);
      assert(before === 20, `seeding failed, expected 20 answers, got ${before}`);

      await b.navigate(`${baseUrl}/results`, { settleMs: 9000 });
      // Give the broker round trip room to land before checking.
      await b.sleep(2500);

      const after = await answeredCount(b);
      assert(
        after === 20,
        `answers were truncated on load: had 20, now ${after}. The ev-context payload ` +
          `only carries the <=8 selected topics; it must merge, not replace.`
      );

      // Waited for, not sampled: the fixed settle above is there to let the
      // broker echo land (and prove it did NOT truncate), not to time the
      // chart's first paint. `guest-onboarding` waits for the same thing.
      const chart = await b.waitFor(`document.querySelectorAll('svg').length > 5`, {
        label: "compass chart",
      });
      assert(chart, "compass chart did not render for a returning user");

      return `20 answers preserved across navigation, compass renders`;
    },
  },
  {
    name: "write-in-survives-the-broker-echo",
    // #141 restored write-ins outside onboarding, and nothing in this suite
    // watches them. Every other scenario clicks a pre-written stance, which is
    // a different path end to end: an integer value, no text, no drag.
    //
    // The echo is the half worth a real browser. `writeIns` rides the
    // ev-context payload as `w`, and the subscribe callback only accepts an
    // incoming `w` when the local copy is EMPTY — the same shape of rule whose
    // answers equivalent was #65. A regression there loses the user's own
    // words on the next page load and leaves the half-step value behind,
    // pointing at nothing: a question that reads as answered with no answer on
    // it. The 2500ms below is deliberate and must stay fixed — it is there to
    // prove the echo did NOT wipe the write-in, and there is nothing to wait
    // for when the correct outcome is that nothing happens.
    async run(b, baseUrl) {
      const TEXT = "Only if the budget is published first";

      // Seed from the topics JSON, not an app page, for the reason the two #65
      // scenarios give: an app page's first load would publish an EMPTY
      // compass to the broker, and the reload would then be testing that.
      await b.navigate(`${baseUrl}${API}/topics`, { settleMs: 1000 });
      const seeded = await seedBuiltCompass(b, 8);
      assert(seeded === 8, `seeding failed, got ${seeded} answers`);

      await b.navigate(`${baseUrl}/calibrate`, { settleMs: 8000 });
      await b.waitFor(`${STANCE_BUTTONS}.length > 0`, { label: "stance buttons" });

      const { topic, stanceCount, state } = await giveWriteInAnswer(b, TEXT);

      // The placement is checkable exactly, because the card went to the top
      // slot: 0.5 when this topic's spokes are flipped for this user, and
      // stanceCount + 0.5 when they are not. Inversion is per user and per
      // topic, so the expected value has to be read, not hardcoded.
      const flipped = !!state.inverted[topic];
      const expected = flipped ? 0.5 : stanceCount + 0.5;
      assert(
        state.answers[topic] === expected,
        `"${topic}" has ${stanceCount} stances and the card was dropped in the top slot, ` +
          `so the value should be ${expected} (spokes ${flipped ? "flipped" : "not flipped"} ` +
          `for this user) — got ${JSON.stringify(state.answers[topic])}`
      );
      assert(
        state.writeIns[topic] === TEXT,
        `the typed stance was not saved for "${topic}": got ${JSON.stringify(state.writeIns[topic])}`
      );

      // Now the echo. /results publishes to the broker and takes its reply.
      await b.navigate(`${baseUrl}/results`, { settleMs: 9000 });
      await b.sleep(2500);

      const after = await writeInState(b);
      assert(
        after.writeIns[topic] === TEXT,
        `the broker echo wiped the write-in text for "${topic}": ${JSON.stringify(after.writeIns[topic])}. ` +
          `The payload carries writeIns as \`w\`; CompassContext must merge it, not let an ` +
          `incoming copy replace words the user typed in this tab.`
      );
      assert(
        after.answers[topic] === expected,
        `the half-step value for "${topic}" did not survive the echo: ` +
          `${JSON.stringify(after.answers[topic])}, expected ${expected}. A value without its ` +
          `text is a question that reads as answered with nothing to show for it.`
      );

      return `"${topic}" answered in the user's own words at ${expected}, intact after the echo`;
    },
  },

  {
    name: "write-in-placed-by-keyboard",
    // The pointer half of this path is covered by the two scenarios around it.
    // This is the half a keyboard-only user has: the card used to tell them to
    // drag it somewhere while carrying no control they could reach, so they
    // could open it, type into it, and then not answer the question.
    //
    // Worth a real browser rather than jsdom for the one thing jsdom cannot
    // show — that Shift+Tab out of the editor genuinely lands on the handle.
    // Focus order is the browser's, and a test that called `.focus()` on the
    // handle would pass straight over the bug this exists for.
    //
    // The value assertion is deliberately the SAME one the drag scenario
    // makes. Both put the card in the top slot; if the two gestures ever stop
    // agreeing on what that is worth, one of these two fails.
    async run(b, baseUrl) {
      const TEXT = "Only if the counties are funded for it";
      // One press per stance plus one reaches the top slot from where the card
      // parks. Extra presses are safe — the move stops at the top rather than
      // running off the list — so this does not have to be exact to be checkable.
      const PRESSES = 8;

      // Seeded from the topics JSON for the reason the #65 scenarios give: an
      // app page's first load would publish an empty compass to the broker.
      await b.navigate(`${baseUrl}${API}/topics`, { settleMs: 1000 });
      const seeded = await seedBuiltCompass(b, 8);
      assert(seeded === 8, `seeding failed, got ${seeded} answers`);

      await b.navigate(`${baseUrl}/calibrate`, { settleMs: 8000 });
      await b.waitFor(`${STANCE_BUTTONS}.length > 0`, { label: "stance buttons" });

      const before = Object.keys((await writeInState(b)).answers);

      await clickTestId(b, "write-own-option");
      await b.waitFor(`!!document.querySelector('[data-testid="write-in-card"]')`, {
        label: "write-in card",
      });
      await typeIntoWriteIn(b, TEXT);

      const stanceCount = await placeWriteInByKeyboard(b, PRESSES);

      const state = await writeInState(b);
      const fresh = Object.keys(state.answers).filter((k) => !before.includes(k));
      assert(
        fresh.length === 1,
        `expected the arrow keys to answer exactly one topic, got ${JSON.stringify(fresh)}. ` +
          `Empty means the presses reached the handle but moved nothing: the handler hangs ` +
          `off the handle's onKeyDown and commits through the same path as a drop.`
      );
      const topic = fresh[0];

      // Exactly the drag scenario's expectation, read from this user's own
      // inversion rather than hardcoded.
      const flipped = !!state.inverted[topic];
      const expected = flipped ? 0.5 : stanceCount + 0.5;
      assert(
        state.answers[topic] === expected,
        `"${topic}" has ${stanceCount} stances and the card was arrowed to the top slot, ` +
          `so the value should be ${expected} (spokes ${flipped ? "flipped" : "not flipped"} ` +
          `for this user) — got ${JSON.stringify(state.answers[topic])}. A keyboard ` +
          `placement must score identically to the equivalent drag.`
      );
      assert(
        state.writeIns[topic] === TEXT,
        `the typed stance was not saved for "${topic}": got ${JSON.stringify(state.writeIns[topic])}`
      );

      // A keyboard placement rides the 600 ms debounce rather than saving on
      // every press, so the last thing to show is that what it finally wrote
      // survives a load like any other answer.
      await b.navigate(`${baseUrl}/calibrate`, { settleMs: 7000 });
      const after = await writeInState(b);
      assert(
        after.answers[topic] === expected && after.writeIns[topic] === TEXT,
        `the keyboard-placed write-in did not survive a reload: ` +
          `${JSON.stringify(after.answers[topic])} / ${JSON.stringify(after.writeIns[topic])}`
      );

      return `"${topic}" placed with Shift+Tab and ${PRESSES} arrow presses, at ${expected}, intact after a reload`;
    },
  },

  {
    name: "remote-update-persists",
    // A remote write from another tab or subdomain must survive a reload. The
    // subscribe callback writes React state; every slice needs a persistence
    // path behind it. invertedSpokes had none — it was persisted inside the
    // setter wrappers, which the subscribe path bypasses, so a spoke
    // orientation arriving from elsewhere silently reverted on next load.
    async run(b, baseUrl) {
      await b.navigate(`${baseUrl}/results`, { settleMs: 5000 });
      await seedBuiltCompass(b, 8);
      await b.evaluate(
        `localStorage.setItem('invertedSpokes', JSON.stringify({ __seed__: true }))`
      );
      await b.navigate(`${baseUrl}/results`, { settleMs: 9000 });

      // Post straight to the broker iframe, exactly as evContext.set() does, so
      // the app sees a genuine remote change rather than its own echo.
      const posted = await b.evaluate(`(async () => {
        const topics = await (await fetch('${API}/topics')).json();
        const eight = topics.slice(0, 8);
        const answers = {};
        eight.forEach((t, i) => { answers[t.short_title] = ((i + 2) % 5) + 1; });
        const inverted = { [eight[1].short_title]: true, [eight[2].short_title]: true };
        const frame = document.querySelector('iframe[src*="ev-context"]');
        if (!frame) return null;
        frame.contentWindow.postMessage(
          { type: 'ev-context:set',
            value: { compass: { a: answers, s: eight.map(t => t.id), i: inverted, w: {} } } },
          '${BROKER_ORIGIN}'
        );
        return JSON.stringify(inverted);
      })()`);
      assert(posted, "ev-context broker iframe not present — cannot test remote updates");

      // Was a fixed 4s. Waits for the seed to be replaced; the assertions below
      // still decide whether what replaced it is right.
      await settleUntil(
        b,
        `localStorage.getItem('invertedSpokes') !== ${JSON.stringify(JSON.stringify({ __seed__: true }))}`,
        8000
      );
      const stored = await b.evaluate(`localStorage.getItem('invertedSpokes')`);
      assert(
        stored !== JSON.stringify({ __seed__: true }),
        "a remote spoke-inversion update never reached localStorage, so it reverts on reload. " +
          "Every slice the subscribe callback writes needs a persistence effect behind it."
      );
      assert(
        stored === posted,
        `persisted inversions do not match the remote write: ${stored} vs ${posted}`
      );

      return "remote inversion update persisted";
    },
  },

  {
    name: "lens-overlay-not-published-as-compass",
    // A lens is a local view. While one is active `selectedTopics` holds the
    // lens's topics, and publishing those as `s` tells Essentials the lens IS
    // the user's compass — so it draws the lens in its "custom" mode, which is
    // supposed to mean "my compass". Compass already refuses to persist a lens
    // as selected_topic_ids server-side; this asserts the same rule on the wire.
    async run(b, baseUrl) {
      const topics = await fetchTopics(baseUrl, 8);
      const lenses = await (await fetch(`${baseUrl}${API}/lenses`)).json();
      // ⚠ The lens's topics must exist IN THE OPEN SEASON, not merely be listed
      // on the lens. /compass/lenses returns every active lens, including ones
      // built entirely from a future season's topics — the Education Lens is all
      // Season-2 topics, and it sorts first by key. Picking it made this scenario
      // pass against a degenerate case: a "lens" of 8 ids the app cannot render,
      // and an "own compass" of every topic there is.
      const lens = (Array.isArray(lenses) ? lenses : []).find(
        (l) =>
          Array.isArray(l.topicIds) &&
          l.topicIds.filter((id) => topics.some((t) => t.id === id)).length >= 3
      );
      assert(lens, "no lens with topics in the open season returned by /compass/lenses");
      // The user's own compass: topics deliberately not in the lens.
      const own = topics.filter((t) => !lens.topicIds.includes(t.id)).slice(0, 8);
      assert(own.length === 8, "could not find 8 non-lens topics");

      await b.navigate(`${baseUrl}/results`, { settleMs: 5000 });
      await b.evaluate(`(() => {
        const own = ${JSON.stringify(own.map((t) => t.id))};
        const lensIds = ${JSON.stringify(lens.topicIds)};
        const answers = {};
        ${JSON.stringify(own.map((t) => t.short_title))}.forEach((s, i) => { answers[s] = (i % 5) + 1; });
        localStorage.setItem('answers', JSON.stringify(answers));
        // A lens overlay is active; preLensTopics holds the real compass.
        //
        // activeLensKey is what MAKES a lens active — it is the explicit record
        // of what the user chose to view, and it lives in sessionStorage because
        // a lens is a per-tab choice. It used to be inferred from the topic set,
        // which cannot survive user-authored lenses (lib/compassSync.js).
        sessionStorage.setItem('activeLensKey', ${JSON.stringify(lens.key)});
        localStorage.setItem('selectedTopics', JSON.stringify(lensIds));
        localStorage.setItem('preLensTopics', JSON.stringify(own));
        localStorage.setItem('calibration_completed', 'true');
      })()`);

      // Installed before the document loads: the app publishes on mount, so a
      // listener added after navigation misses the very write under test.
      await b.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          window.__published = [];
          window.addEventListener('message', (e) => {
            if (e.data && e.data.type === 'ev-context:update') {
              const c = e.data.value && e.data.value.compass;
              if (c && Array.isArray(c.s)) window.__published.push(c.s);
            }
          });
        `,
      });
      await b.navigate(`${baseUrl}/results`, { settleMs: 10000 });

      const published = await b.evaluate(`window.__published`);
      assert(published.length > 0, "compass never published to the broker");
      const latest = published[published.length - 1];
      const isLens = latest.every((id) => lens.topicIds.includes(id));
      assert(
        !isLens,
        `published the "${lens.key}" lens as the user's compass. A lens is a view ` +
          `overlay — Essentials reads s as "my compass" and would draw the lens instead.`
      );
      const isOwn = latest.every((id) => own.map((t) => t.id).includes(id));
      assert(isOwn, `expected the user's own compass on the wire, got ${JSON.stringify(latest)}`);

      return `lens "${lens.key}" active, published the underlying compass`;
    },
  },

  {
    name: "remote-clear-propagates",
    // Reset Compass in one tab must clear the others, and — the harder half —
    // a tab that simply has not hydrated yet must NOT be able to wipe a
    // populated one. The payload cannot distinguish those two on content alone
    // (`a` only ever carries the <=8 compass topics), so an explicit clearedAt
    // timestamp does it: only a real reset sets one.
    async run(b, baseUrl) {
      await b.navigate(`${baseUrl}/results`, { settleMs: 5000 });
      await seedBuiltCompass(b, 8);
      await b.navigate(`${baseUrl}/results`, { settleMs: 9000 });
      assert(await answeredCount(b) === 8, "seeding failed");

      const post = (payload) => b.evaluate(`(() => {
        const f = document.querySelector('iframe[src*="ev-context"]');
        if (!f) return false;
        f.contentWindow.postMessage(
          { type: 'ev-context:set', value: { compass: ${payload} } },
          '${BROKER_ORIGIN}'
        );
        return true;
      })()`);

      // 1. An unhydrated tab publishes empty content and no clearedAt. It must
      //    not be mistaken for a reset.
      assert(await post(`{ a: {}, s: [], i: {}, w: {} }`), "broker iframe missing");
      await b.sleep(3500);
      assert(
        await answeredCount(b) === 8,
        "an empty payload with no clearedAt wiped the compass — a tab that has " +
          "not hydrated yet must never be able to clear a populated one"
      );

      // 2. A real reset carries a timestamp and must take effect.
      assert(await post(`{ a: {}, s: [], i: {}, w: {}, clearedAt: ` + Date.now() + ` }`), "broker iframe missing");
      // Was a fixed 3.5s. The reset is observable, so wait for it. (The 3.5s
      // above stays fixed: it proves an empty payload did NOT clear anything.)
      await settleUntil(
        b,
        `Object.keys(JSON.parse(localStorage.getItem('answers') || '{}')).length === 0`,
        8000
      );
      const after = await answeredCount(b);
      assert(after === 0, `an explicit remote reset did not clear this tab (${after} answers remain)`);

      return "empty payload ignored, explicit reset applied";
    },
  },

  {
    name: "authed-hydrates-server-answers",
    sharedAccount: true,
    // Every other scenario runs as a guest, but signed-in users take a wholly
    // different path: the server, not localStorage, is their source of truth.
    //
    // Deliberately on /calibrate, not /results. CombinedPage runs its own
    // /compass/answers fetch, which masks a hydration failure on the results
    // page; /calibrate does not mount CombinedPage, so CompassContext's
    // hydration is the only path and a regression there is visible.
    //
    // The guard used to skip the fetch entirely whenever localStorage held ANY
    // answer, so a signed-in user who arrived with one stray local answer saw
    // "1 / 44" instead of "12 / 44" and was re-asked everything.
    async run(b, baseUrl) {
      const creds = loadCredentials();
      if (!creds) throw new Skip("no SMOKE_EMAIL / SMOKE_PASSWORD available");
      const token = await loginOnce(creds);

      // Fetched through the dev server's /api proxy, same as the browser.
      // 31, not 12: the stray is topics[30], and without it the scenario dies on
      // strayTopic.short_title rather than saying the season is too small.
      const topics = await fetchTopics(baseUrl, 31);
      const server = topics.slice(0, 12);
      const strayTopic = topics[30]; // deliberately outside the server set

      await resetServerAnswers(token);
      for (const [i, t] of server.entries()) await putServerAnswer(token, t.id, (i % 5) + 1);
      await setServerSelectedTopics(token, server.slice(0, 8).map((t) => t.id));

      // A signed-in user who answered one question, then landed on /calibrate.
      await b.navigate(`${baseUrl}/calibrate`, { settleMs: 4000 });
      await b.evaluate(`(() => {
        localStorage.clear();
        localStorage.setItem('answers', JSON.stringify({ ${JSON.stringify(strayTopic.short_title)}: 4 }));
      })()`);
      await navigateSignedIn(b, `${baseUrl}/calibrate`, creds, { settleMs: 12000 });

      const local = await b.evaluate(`JSON.parse(localStorage.getItem('answers') || '{}')`);
      const count = Object.keys(local).length;
      // Check the SERVER before blaming hydration. This is the scenario that
      // misreported the contention: it said "12 on the server, but ended up
      // with 1" while the 12 had already been wiped by another run, so the
      // sentence named the one thing that was not wrong.
      await seedStillOnServer(token, server.length);
      assert(
        count >= server.length,
        `signed in with 1 local answer and ${server.length} on the server, but ended up with ` +
          `${count}. Server answers must fill the gaps, not be skipped because local was non-empty ` +
          `— the user gets re-asked everything they already answered.`
      );
      assert(
        local[strayTopic.short_title] === 4,
        "the answer given before signing in was lost; hydration must not clobber local values"
      );
      return `${count} answers after sign-in (${server.length} server + 1 local, none lost)`;
    },
  },

  {
    name: "authed-answer-reaches-server",
    sharedAccount: true,
    // The other half of the authed contract: an answer given while logged in
    // must actually persist server-side, or it is lost on the next device.
    async run(b, baseUrl) {
      const creds = loadCredentials();
      if (!creds) throw new Skip("no SMOKE_EMAIL / SMOKE_PASSWORD available");
      const token = await loginOnce(creds);
      await resetServerAnswers(token);

      await b.navigate(`${baseUrl}/calibrate`, { settleMs: 4000 });
      await b.evaluate(`localStorage.clear()`);
      await navigateSignedIn(b, `${baseUrl}/calibrate`, creds, { settleMs: 10000 });
      await b.waitFor(`${STANCE_BUTTONS}.length > 0`, { label: "stance buttons" });

      for (let i = 0; i < 3; i++) {
        await b.evaluate(`(() => { const s = ${STANCE_BUTTONS}; s[${i} % s.length].click(); })()`);
        await b.sleep(1200);
      }
      await b.sleep(2500); // let the fire-and-forget POSTs land

      const rows = await getServerAnswers(token);
      assert(
        Array.isArray(rows) && rows.length >= 3,
        `answered 3 questions while signed in but the server has ${Array.isArray(rows) ? rows.length : "?"}. ` +
          `Authed answers are POSTed fire-and-forget, so a failure here is silent. If the ` +
          `count is 0, check whether another run reset this shared account first — CI ` +
          `serialises the smoke job, but a local run is outside that lock.`
      );
      return `${rows.length} answers persisted server-side`;
    },
  },

  {
    name: "write-in-reaches-the-server",
    sharedAccount: true,
    // A signed-in user's write-in has a second half the guest path does not:
    // `write_in_text` on the POST. It goes out fire-and-forget and debounced by
    // 600ms, so if it stopped being sent — or went out without the text, which
    // is what #141 fixed in the quiz — nothing on screen would say so. The
    // words would simply not be on the next device.
    async run(b, baseUrl) {
      const TEXT = "Fund it, but sunset the program after five years";

      const creds = loadCredentials();
      if (!creds) throw new Skip("no SMOKE_EMAIL / SMOKE_PASSWORD available");
      const token = await loginOnce(creds);
      await resetServerAnswers(token);

      await b.navigate(`${baseUrl}/calibrate`, { settleMs: 4000 });
      await b.evaluate(`localStorage.clear()`);
      await navigateSignedIn(b, `${baseUrl}/calibrate`, creds, { settleMs: 10000 });
      await b.waitFor(`${STANCE_BUTTONS}.length > 0`, { label: "stance buttons" });

      const { topic } = await giveWriteInAnswer(b, TEXT);

      // 600ms debounce, then a fire-and-forget POST. Fixed, like the sibling
      // authed scenario: the page shows nothing either way.
      await b.sleep(3000);

      const rows = await getServerAnswers(token);
      assert(Array.isArray(rows), `GET /compass/answers answered with ${JSON.stringify(rows).slice(0, 120)}`);

      const saved = rows.filter((r) => r?.write_in_text === TEXT);
      assert(
        saved.length === 1,
        `answered "${topic}" in the user's own words, but the server has ${saved.length} row(s) ` +
          `carrying that text out of ${rows.length}. The POST sends write_in_text alongside the ` +
          `half-step value; a row saved without it strands the value with nothing to display.`
      );
      assert(
        !Number.isInteger(saved[0].value),
        `the server stored ${saved[0].value} for the write-in — a whole number means it was ` +
          `filed as one of the pre-written stances, and the placement was lost.`
      );

      return `write-in persisted server-side at ${saved[0].value} with its text`;
    },
  },

  {
    name: "authed-orientation-round-trip",
    sharedAccount: true,
    // The whole chain for a spoke flipped by hand while signed in: a real
    // gesture in the page -> PUT /compass/orientation -> a row on the account ->
    // the same spokes drawn that way on the next load.
    //
    // Why it needs a browser. Both halves are unit-tested either side of the
    // wire (orientationWriter's per-topic coalescing here, the route and its
    // service in EV-Accounts), and both passed throughout the week orientation
    // was a per-browser accident: one person's compass drawn one way in Compass
    // and the other way in Essentials, with the stances identical. What no unit
    // test on either side can see is the join — the client naming topics the
    // server stores, and the next load reading them back. That join is this.
    //
    // The write is fire-and-forget by design: nothing on screen reports a failed
    // orientation save, because one Stance Max carries up to sixty spokes and
    // sixty error toasts for one click is worse than silence. So a break here is
    // invisible to the person until their next device.
    async run(b, baseUrl) {
      const creds = loadCredentials();
      if (!creds) throw new Skip("no SMOKE_EMAIL / SMOKE_PASSWORD available");
      const token = await loginOnce(creds);
      const topics = await fetchTopics(baseUrl, 8);
      const eight = topics.slice(0, 8);
      const titleById = new Map(eight.map((t) => [t.id, t.short_title]));

      // Clears answers AND orientation: the DELETE route does both on purpose,
      // so there is no orientation reset to call and none should be written.
      await resetServerAnswers(token);
      const before = await getServerOrientation(token);
      assert(
        Array.isArray(before) && before.length === 0,
        `the account still holds ${Array.isArray(before) ? before.length : "?"} orientation ` +
          `row(s) after a reset, so a stale row could stand in for the one this run means to ` +
          `write. DELETE /compass/answers/me clears orientation in its own try/catch and lets ` +
          `the 200 stand if that clear throws — check the API logs for "clearing spoke ` +
          `orientation failed" before suspecting this scenario.`
      );

      // 🔴 ALTERNATING values, not uniformly low ones, and this is load-bearing.
      // Stance Max flips whatever is DISPLAYING 1-2, and the displayed value is
      // `inverted ? 6 - val : val` over the account's seed. Seed eight low
      // answers and, on an account whose seed happens to flip them, all eight
      // display 4-5, Stance Max changes nothing, and the scenario passes having
      // exercised nothing. Alternating 1 and 5 leaves some spokes displaying
      // 1-2 whichever way the seed falls.
      //
      // One map, written to both the server and the page, so the two cannot
      // drift: Stance Max reads the page's values and the assertions read the
      // server's rows.
      const seededAnswers = Object.fromEntries(
        eight.map((t, i) => [t.short_title, i % 2 === 0 ? 1 : 5])
      );
      for (const t of eight) await putServerAnswer(token, t.id, seededAnswers[t.short_title]);
      await setServerSelectedTopics(token, eight.map((t) => t.id));

      await b.navigate(`${baseUrl}/results`, { settleMs: 4000 });
      // Seed the SAME eight locally, and this is not decoration. CombinedPage
      // opens the calibration overlay from an effect the moment it renders with
      // fewer than three answered topics, and that overlay stays shown even as
      // answers change mid-flow — so an empty first paint covers the chart for
      // the whole load and Stance Max never appears, however well the server
      // hydrate then works.
      await b.evaluate(`(() => {
        localStorage.clear();
        localStorage.setItem('answers', ${JSON.stringify(JSON.stringify(seededAnswers))});
        localStorage.setItem('selectedTopics', ${JSON.stringify(JSON.stringify(eight.map((t) => t.id)))});
        localStorage.setItem('calibration_completed', 'true');
      })()`);
      await navigateSignedIn(b, `${baseUrl}/results`, creds, { settleMs: 12000 });

      // Stance Max only renders once there is a compass to flip.
      await settleUntil(b, `!!document.querySelector('[data-testid="stance-max"]')`, 15000);

      // 🔴 MEASURE THE DELTA, NEVER THE MAP. `invertedSpokes` holds the drawn
      // orientation of EVERY topic in the season, most of it straight from the
      // account's seed — on this account 28 of them read `true` before anything
      // is clicked. An assertion on the map's size therefore passes with the
      // button unwired, which is exactly how the first version of this scenario
      // "passed": 28 spokes flipped, 5 rows stored, and nobody the wiser. Only
      // the spokes whose value CHANGED across the click are the gesture's.
      const readDrawn = () =>
        b.evaluate(`JSON.parse(localStorage.getItem('invertedSpokes') || '{}')`);
      const drawnBefore = await readDrawn();
      await clickTestId(b, "stance-max", { settleMs: 1500 });
      const drawnAfter = await readDrawn();

      const changed = eight
        .map((t) => t.short_title)
        .filter((title) => !!drawnBefore[title] !== !!drawnAfter[title]);
      assert(
        changed.length > 0,
        `Stance Max changed no spoke on screen, so there is no write to follow and the rest ` +
          `of this scenario would pass vacuously. Either the eight seeded answers never ` +
          `reached the page, or every selected spoke was already displaying 3+. The ` +
          `alternating 1/5 seed above exists to make the second impossible — check it first.`
      );

      // Fixed, like the sibling authed scenarios: the PUT is fire-and-forget and
      // the page says nothing either way, so there is no observable condition to
      // poll for. settleUntil would return at once and prove nothing.
      await b.sleep(3500);

      const rows = await getServerOrientation(token);
      assert(
        Array.isArray(rows) && rows.length > 0,
        `Stance Max changed ${changed.length} spoke(s) on screen but the server holds ` +
          `${Array.isArray(rows) ? rows.length : JSON.stringify(rows)} orientation row(s). The ` +
          `PUT is fire-and-forget, so nothing on screen would have reported this — the flip ` +
          `simply would not be there on the next device. A null body means the browser was ` +
          `not actually signed in when it wrote.`
      );

      // The write must name the topics it touched, and ONLY those: a PUT that
      // sent the whole map would revert a flip made in another tab or in
      // Essentials, which is the bug orientationWriter's per-topic rule exists
      // to prevent. Rows for topics outside the eight are not this run's.
      const storedTitles = rows.map((r) => titleById.get(r.topic_id)).filter(Boolean);
      const missing = changed.filter((title) => !storedTitles.includes(title));
      assert(
        missing.length === 0,
        `${missing.length} spoke(s) changed on screen but were never stored: ${missing.join(", ")}. ` +
          `The write names only the topics the gesture changed, so a topic missing here means ` +
          `the gesture's own write dropped it.`
      );

      // Stored values must say what the screen says. `false` is a real stored
      // value — it records "leave this one upright", a genuine thing to say
      // about a spoke the seed flips — while the drawn map keeps only the
      // `true`s, so absence is the match for `false`.
      const disagreed = rows
        .map((r) => ({ row: r, title: titleById.get(r.topic_id) }))
        .filter(({ row, title }) => title && !!drawnAfter[title] !== !!row.inverted);
      assert(
        disagreed.length === 0,
        `the server and the screen disagree about ${disagreed.length} spoke(s): ` +
          disagreed
            .map(({ row, title }) => `${title} drawn=${!!drawnAfter[title]} stored=${row.inverted}`)
            .join(", ") +
          `. A stored value that contradicts the screen is worse than a missing one — the next ` +
          `load draws the spoke the way the person flipped it AWAY from.`
      );

      // The read half. A fresh load must draw what the account holds. This is the
      // direction that was broken when orientation came from the browser's broker
      // cache: a new device had nothing to read and drew every spoke upright.
      // A plain reload, NOT another sign-in: the cookie is already in this profile,
      // and "the next time they open it" is what the read half has to survive. It
      // also keeps the scenario to one login — three per run tripped the API's
      // rate limiter while this was being written.
      await b.navigate(`${baseUrl}/results`, { settleMs: 12000 });
      await settleUntil(b, `!!document.querySelector('[data-testid="stance-max"]')`, 15000);
      const redrawn = await readDrawn();

      const reverted = changed.filter((title) => !!redrawn[title] !== !!drawnAfter[title]);
      assert(
        reverted.length === 0,
        `${reverted.length} of ${changed.length} hand-flipped spoke(s) reverted on reload: ` +
          `${reverted.join(", ")}. The rows are on the server (checked above), so the write half ` +
          `is fine and the READ half is what broke — hydration is not laying the stored flips ` +
          `over the seed. That is the exact shape of the bug that made one person's compass ` +
          `look different in Compass and in Essentials.`
      );

      return `${changed.length} spokes flipped by hand, ${storedTitles.length} stored, all redrawn after reload`;
    },
  },

  {
    name: "lens-round-trip-restores-the-compass",
    // Drives the real chips, because the transitions are what changed: doStartLens
    // records activeLensKey and exitLensMode clears it, replacing an inference over
    // the topic set. Every other lens scenario seeds storage directly and would not
    // notice if the buttons stopped being wired up at all.
    //
    // Clicks by data-testid, not by button text. Text matching finds the "Federal
    // Lens" OFFER card that CombinedPage renders elsewhere on the page, which opens
    // calibration instead of switching lens — measured, not guessed.
    async run(b, baseUrl) {
      const lenses = await (await fetch(`${baseUrl}${API}/lenses`)).json();
      const federal = (Array.isArray(lenses) ? lenses : []).find((l) => l.key === "federal");
      const local = (Array.isArray(lenses) ? lenses : []).find((l) => l.key === "local");
      assert(federal && local, "federal or local lens missing from /compass/lenses");

      const topics = await fetchTopics(baseUrl, 8);
      const lensIds = new Set([...federal.topicIds, ...local.topicIds]);
      const own = topics.filter((t) => !lensIds.has(t.id)).slice(0, 8);
      assert(own.length === 8, "could not find 8 topics outside both lenses");
      const ownIds = own.map((t) => t.id);
      // Answer the lens questions too: switching to a lens with unanswered
      // questions auto-routes to the calibration overlay, which replaces the page.
      const answered = [...own, ...topics.filter((t) => lensIds.has(t.id))];

      await b.navigate(`${baseUrl}/results`, { settleMs: 4000 });
      await b.evaluate(`(() => {
        localStorage.clear();
        sessionStorage.clear();
        const answers = {};
        ${JSON.stringify(answered.map((t) => t.short_title))}.forEach((s, i) => { answers[s] = (i % 5) + 1; });
        localStorage.setItem('answers', JSON.stringify(answers));
        localStorage.setItem('selectedTopics', ${JSON.stringify(JSON.stringify(ownIds))});
        localStorage.setItem('calibration_completed', 'true');
      })()`);
      await b.navigate(`${baseUrl}/results`, { settleMs: 8000 });

      const clickChip = async (key) => {
        const r = await b.evaluate(`(() => {
          const el = document.querySelector('[data-testid="lens-chip-${key}"]');
          if (!el) return 'NOT_FOUND';
          el.click();
          return 'OK';
        })()`);
        assert(r === "OK", `lens chip ${key} not found`);
        await b.sleep(1000);
      };

      await clickChip("federal");
      const inLens = await b.evaluate(`sessionStorage.getItem('activeLensKey')`);
      assert(inLens === "federal", `after clicking Federal, activeLensKey is ${JSON.stringify(inLens)}`);
      const stash = await b.evaluate(`JSON.parse(localStorage.getItem('preLensTopics') || 'null')`);
      assert(
        Array.isArray(stash) && stash.length === 8,
        `entering a lens must stash the real compass; got ${JSON.stringify(stash)}`
      );

      // Lens to lens must NOT re-stash, or the real compass is buried behind two
      // overlays and can never be restored.
      await clickChip("local");
      const stash2 = await b.evaluate(`JSON.parse(localStorage.getItem('preLensTopics') || 'null')`);
      assert(
        JSON.stringify(stash2) === JSON.stringify(stash),
        `lens-to-lens overwrote the stashed compass: ${JSON.stringify(stash2)}`
      );

      await clickChip("my-compass");
      const afterKey = await b.evaluate(`sessionStorage.getItem('activeLensKey')`);
      assert(afterKey === null, `activeLensKey was not cleared on exit (got ${JSON.stringify(afterKey)})`);
      const restored = await b.evaluate(`JSON.parse(localStorage.getItem('selectedTopics') || '[]')`);
      assert(
        restored.length === ownIds.length && restored.every((id) => ownIds.includes(id)),
        `compass was not restored; got ${JSON.stringify(restored)}`
      );
      return "entered a lens, switched lens, and came back to the same compass";
    },
  },

  {
    name: "guest-can-save-a-lens",
    // A guest's lenses live in localStorage and must NOT reach the shared
    // ev-context payload — that is what keeps the broker payload-size question
    // off this feature's critical path, so it is asserted, not assumed.
    async run(b, baseUrl) {
      await b.navigate(`${baseUrl}/results`, { settleMs: 4000 });
      await b.evaluate(`(() => { localStorage.clear(); sessionStorage.clear(); })()`);
      await seedBuiltCompass(b, 8);
      await b.navigate(`${baseUrl}/results`, { settleMs: 8000 });

      // Wait for the button rather than looking once after a fixed settle. It
      // renders only when no lens is active AND the compass's topics are loaded,
      // and the topics come from the production API. On 2026-11-29 (CI run
      // 46279569209) one look at 12s found nothing in a run whose tree passed
      // twice before: the page was still loading. Waiting is not a loosening —
      // if the button never comes, this still fails, and now says why.
      try {
        await b.waitFor(`!!document.querySelector('[data-testid="save-view-as-lens"]')`, {
          timeoutMs: 20000,
          label: "the '+ Save this view' button",
        });
      } catch {
        const state = await b.evaluate(`JSON.stringify({
          activeLensKey: sessionStorage.getItem('activeLensKey'),
          selectedTopics: (JSON.parse(localStorage.getItem('selectedTopics') || '[]') || []).length,
          path: location.pathname,
        })`);
        assert(false, `no '+ Save this view' affordance on the compass after 20s; page state ${state}`);
      }
      await b.evaluate(`document.querySelector('[data-testid="save-view-as-lens"]').click()`);
      await b.sleep(700);

      // A guest lens is stored per-origin in localStorage, and Essentials reads
      // custom lenses only from the authed /compass/my-lenses — so without this
      // note a guest names a lens, sees it confirmed, and then cannot find it in
      // the app it was built for. Asserted here because it is the only automated
      // coverage this repo can give a component: there is no testing-library.
      const guestNote = await b.evaluate(`(() => {
        const el = document.querySelector('[data-testid="lens-guest-note"]');
        return el ? (el.textContent || '').trim() : 'MISSING';
      })()`);
      assert(
        guestNote.includes("Register a free account"),
        `guest lens note missing or reworded: ${JSON.stringify(guestNote)}`
      );

      // React tracks the input's value on the DOM node, so setting .value
      // directly is invisible to it — go through the native setter and fire the
      // event React actually listens for.
      await b.evaluate(`(() => {
        const input = document.querySelector('[data-testid="lens-name-input"]');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, 'Smoke lens');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await b.sleep(300);
      await b.evaluate(`document.querySelector('[data-testid="lens-save-confirm"]').click()`);
      await b.sleep(1500);

      const stored = await b.evaluate(`JSON.parse(localStorage.getItem('customLenses') || '[]')`);
      assert(stored.length === 1, `expected 1 saved lens, got ${stored.length}`);
      assert(/^u_[a-z0-9]{6}$/.test(stored[0].key), `bad lens key ${stored[0].key}`);
      assert(stored[0].name === "Smoke lens", `lens name is ${JSON.stringify(stored[0].name)}`);
      assert(
        stored[0].topicIds.length === 8,
        `lens captured ${stored[0].topicIds.length} topics, expected the compass's 8`
      );

      // Saving a lens must not activate it: the user is still looking at their
      // own compass, which merely happens to match the lens they just saved.
      const activeKey = await b.evaluate(`sessionStorage.getItem('activeLensKey')`);
      assert(activeKey === null, `saving a lens activated it (activeLensKey=${activeKey})`);

      // And the chip is now in the row.
      const chip = await b.evaluate(
        `!!document.querySelector('[data-testid="lens-chip-' + ${JSON.stringify("")} + JSON.parse(localStorage.getItem('customLenses'))[0].key + '"]')`
      );
      assert(chip, "the new lens did not appear in the switcher row");

      return `saved "${stored[0].name}" as ${stored[0].key}`;
    },
  },

  {
    name: "guest-lenses-promote-on-sign-in",
    sharedAccount: true,
    // The whole point of letting guests build lenses: the work has to survive
    // signing in. Promotion is one whole-set PUT, and local storage is cleared
    // only after the server confirms — clearing state that was not confirmed
    // written is how you lose a user's work to one bad response.
    //
    // 🔴 THIS SCENARIO DELETES NOTHING ON THE SERVER, AND THAT IS LOAD-BEARING.
    // It used to call clearServerLenses before and after, purely so that
    // "Promoted lens is on the server" could not pass on last run's leftovers.
    // Each of those clears issued one soft delete per lens the account held, and
    // ev-accounts' nightly `lens durability` check reads EVERY soft delete in a
    // 7-day window and fails when one owner lost more than one lens — it cannot
    // tell this account from a member, because nothing in the data says which is
    // which. Measured 2026-11-25: 9 removal events in the window, every one of
    // them this suite, condition 1 red, and the gate's own self-test blocked
    // because it refuses to run against a red baseline. A tripwire that is red
    // every morning is a tripwire nobody reads.
    //
    // ⚠ RESTORING AFTERWARDS DOES NOT FIX IT. The check counts removal EVENTS in
    // `inform.compass_user_lens_history`, not the lens set as it stands now, so a
    // delete that is immediately undone still counts. The only version of this
    // scenario that does not trip the gate is one that never deletes.
    //
    // ▶ SO THE FIXTURE IS PERMANENT, AND THE SCENARIO PROVES THE REQUEST, NOT THE NAME.
    // `u_smoke1` is created once and kept. What this scenario proves is the part
    // only a browser can prove: on sign-in the app SENT the promotion PUT, the
    // server ANSWERED it 200, and only THEN did the local copy go. It reads that
    // from the browser's own network log, through CDP.
    //
    // 🔴 IT DOES NOT, AND CANNOT, ASSERT THAT THE SERVER'S `u_smoke1` TOOK THE
    // GUEST'S NAME. #157 tried: it planted a guest `u_smoke1` with a per-run name
    // and asserted the server carried it. That can never pass once `u_smoke1`
    // exists, because `mergeLensSets` keeps the SERVER copy on a shared key — on
    // purpose, so a stale browser copy cannot overwrite the account. #157's own
    // run passed only because `u_smoke1` happened to be soft-deleted at that
    // moment; every run after it failed (diagnosed 2026-11-28). Do not put that
    // check back.
    //
    // ▶ "A LOCAL-ONLY GUEST LENS IS APPENDED" IS COVERED BY THE UNIT TESTS, in
    // src/lib/userLenses.test.js (`mergeLensSets`). It cannot be checked against
    // the server here without a new key per run, and new keys pile up on the
    // shared account until it hits the lens cap — while removing them is the
    // soft delete the note above forbids.
    async run(b, baseUrl) {
      const creds = loadCredentials();
      if (!creds) throw new Skip("no SMOKE_EMAIL / SMOKE_PASSWORD available");
      const token = await loginOnce(creds);
      await requireMyLensesApi(token);

      const topics = await fetchTopics(baseUrl, 8);
      const chosen = topics.slice(0, 8).map((t) => t.id);

      await b.navigate(`${baseUrl}/results`, { settleMs: 4000 });
      await b.evaluate(`(() => {
        localStorage.clear();
        sessionStorage.clear();
        localStorage.setItem('selectedTopics', ${JSON.stringify(JSON.stringify(chosen))});
        localStorage.setItem('calibration_completed', 'true');
        localStorage.setItem('customLenses', JSON.stringify([{
          key: 'u_smoke1', name: 'Smoke promotion lens',
          topicIds: JSON.parse(${JSON.stringify(JSON.stringify(chosen))}),
          visibility: 'private',
        }]));
      })()`);

      // Note, inside the page, the moment `customLenses` is removed — by the
      // browser's own clock, so it can be set against the network log's times.
      // Polling from here instead would miss an early clear whenever the server
      // answered between two polls.
      await b.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
        const KEY = '__smoke_customLenses_cleared_at';
        const note = () => { if (!sessionStorage.getItem(KEY)) sessionStorage.setItem(KEY, String(Date.now())); };
        const remove = Storage.prototype.removeItem;
        const clear = Storage.prototype.clear;
        Storage.prototype.removeItem = function (k) {
          if (this === localStorage && k === 'customLenses' && localStorage.getItem(k) !== null) note();
          return remove.apply(this, arguments);
        };
        Storage.prototype.clear = function () {
          if (this === localStorage && localStorage.getItem('customLenses') !== null) note();
          return clear.apply(this, arguments);
        };
      })()` });

      // Record from here, so the log holds the sign-in's traffic and nothing
      // earlier. Then sign in the way every other authed scenario does (the
      // session cookie; see navigateSignedIn). The seeded storage and the
      // injected recorder both survive the hop through the JSON page, and the
      // short settle leaves the waiting to waitFor.
      await b.recordNetwork();
      await navigateSignedIn(b, `${baseUrl}/results`, creds, { settleMs: 2000 });

      const isPromotionPut = (r) => r.method === "PUT" && /\/compass\/my-lenses(\?|$)/.test(r.url);

      let clearedAt = null;
      try {
        clearedAt = Number(
          await b.waitFor(
            `localStorage.getItem('customLenses') === null && sessionStorage.getItem('__smoke_customLenses_cleared_at')`,
            { timeoutMs: 20000, label: "the guest's lens to be cleared after sign-in" }
          )
        );
      } catch {
        // reported below, with what the network log saw
      }
      await b.sleep(500); // let the last CDP events land

      const puts = b.network.filter(isPromotionPut);
      const describe = (list) =>
        JSON.stringify(list.map((r) => ({ status: r.status, failed: r.failed })));

      assert(
        puts.length > 0,
        "no PUT to /compass/my-lenses after sign-in: the app never tried to promote the guest's lens"
      );
      assert(
        clearedAt !== null,
        `the guest's lens was never cleared from local storage within 20s of sign-in; ` +
          `promotion PUTs seen: ${describe(puts)}`
      );
      // Whole milliseconds on both sides. The page's Date.now() is floored to the
      // millisecond and the answer time derived from CDP is not, so a clear in
      // the same millisecond as the answer (…164 against …164.4) read as "before"
      // and failed a correct run (CI run 46279569209). Flooring costs nothing in
      // power: a clear made before the answer is made before the request has had
      // its round trip, hundreds of ms earlier (measured 283 and 358 ms in CI).
      const accepted = puts.find(
        (r) => r.status === 200 && r.answeredWall !== null && Math.floor(r.answeredWall) <= clearedAt
      );
      assert(
        accepted,
        `the local copy was cleared before any promotion PUT was answered 200: cleared at ` +
          `${clearedAt}, PUTs ${JSON.stringify(puts.map((r) => ({ status: r.status, failed: r.failed, sent: Math.round(r.sentWall), answered: r.answeredWall && Math.round(r.answeredWall) })))}`
      );

      // What was sent. Promotion is a merge, a superset of both sides, so it
      // must carry `u_smoke1` and must never ask the server to delete anything —
      // a delete is a removal event, which is what trips `lens durability`.
      let body;
      try {
        body = JSON.parse(accepted.postData || "null");
      } catch {
        body = null;
      }
      assert(body && Array.isArray(body.lenses), `promotion PUT body was unreadable: ${accepted.postData}`);
      assert(
        body.lenses.some((l) => l.key === "u_smoke1"),
        `promotion PUT did not carry u_smoke1; it sent ${JSON.stringify(body.lenses.map((l) => l.key))}`
      );
      assert(
        Array.isArray(body.delete_keys) && body.delete_keys.length === 0,
        `promotion PUT asked the server to delete ${JSON.stringify(body.delete_keys)}`
      );

      // And the account still holds it.
      const server = await getServerLenses(token);
      assert(
        server.some((l) => l.key === "u_smoke1"),
        `u_smoke1 is missing from the server after promotion; got ${JSON.stringify(server.map((l) => l.key))}`
      );

      // Deliberately no cleanup. See the note above the scenario.
      return `promotion PUT answered 200 before the local copy was cleared; u_smoke1 kept for ${creds.email}`;
    },
  },

  {
    name: "guest-can-edit-and-delete-a-lens",
    // Editing is "activate, rearrange, Update" — there is no separate editor. The
    // thing worth pinning is that browsing a lens does NOT rewrite it: leaving
    // with unsaved spoke changes must discard them, or every visit silently
    // redefines the lens the user made.
    async run(b, baseUrl) {
      const topics = await fetchTopics(baseUrl, 8);
      const eight = topics.slice(0, 8).map((t) => t.id);
      const seven = eight.slice(0, 7);

      await b.navigate(`${baseUrl}/results`, { settleMs: 4000 });
      await b.evaluate(`(() => {
        localStorage.clear();
        sessionStorage.clear();
        const answers = {};
        ${JSON.stringify(topics.slice(0, 8).map((t) => t.short_title))}
          .forEach((s, i) => { answers[s] = (i % 5) + 1; });
        localStorage.setItem('answers', JSON.stringify(answers));
        localStorage.setItem('selectedTopics', ${JSON.stringify(JSON.stringify(eight))});
        localStorage.setItem('calibration_completed', 'true');
        localStorage.setItem('customLenses', JSON.stringify([{
          key: 'u_edit01', name: 'Editable', visibility: 'private',
          topicIds: JSON.parse(${JSON.stringify(JSON.stringify(eight))}),
        }]));
      })()`);
      await b.navigate(`${baseUrl}/results`, { settleMs: 8000 });

      // Activate it, then shrink the on-screen spokes WITHOUT pressing Update.
      await clickTestId(b, "lens-chip-u_edit01", { settleMs: 1000 });
      await b.evaluate(`localStorage.setItem('selectedTopics', ${JSON.stringify(JSON.stringify(seven))})`);
      await clickTestId(b, "lens-chip-my-compass", { settleMs: 1000 });

      const untouched = await b.evaluate(`JSON.parse(localStorage.getItem('customLenses'))[0]`);
      assert(
        untouched.topicIds.length === 8,
        `browsing a lens rewrote it: now holds ${untouched.topicIds.length} topics, expected 8`
      );

      // Delete it. window.confirm has to be answered before the click.
      await b.evaluate(`window.confirm = () => true`);
      await clickTestId(b, "lens-chip-u_edit01");
      const del = await b.evaluate(`(() => {
        const el = document.querySelector('[data-testid="lens-delete"]');
        if (!el) return 'NOT_FOUND';
        el.click();
        return 'OK';
      })()`);
      assert(del === "OK", "no Delete action on the active user lens chip");
      await b.sleep(1200);

      const after = await b.evaluate(`JSON.parse(localStorage.getItem('customLenses') || '[]')`);
      assert(after.length === 0, `lens survived deletion: ${JSON.stringify(after)}`);
      const key = await b.evaluate(`sessionStorage.getItem('activeLensKey')`);
      assert(key === null, `deleting the active lens left activeLensKey=${key}`);

      return "unsaved edits discarded, lens deleted, compass restored";
    },
  },

  {
    name: "recalibration-prompt-renders",
    // No topic in the OPEN season is stale today — every answer resolves to the
    // version its season serves, so the API correctly returns no flags. Rather
    // than wait for a season rollover to find out whether this renders, seed a
    // lens that already carries needsRecalibration. The client does not compute
    // staleness; it renders what the server decided, so a seeded flag exercises
    // exactly the code that will run.
    async run(b, baseUrl) {
      const topics = await fetchTopics(baseUrl, 8);
      const eight = topics.slice(0, 8);
      const flagged = eight[2];
      const NOTE = "Rewrote the five options in plainer language.";

      await b.navigate(`${baseUrl}/results`, { settleMs: 4000 });
      await b.evaluate(`(() => {
        localStorage.clear();
        sessionStorage.clear();
        const answers = {};
        ${JSON.stringify(eight.map((t) => t.short_title))}.forEach((s, i) => { answers[s] = (i % 5) + 1; });
        localStorage.setItem('answers', JSON.stringify(answers));
        localStorage.setItem('selectedTopics', ${JSON.stringify(JSON.stringify(eight.map((t) => t.id)))});
        localStorage.setItem('calibration_completed', 'true');
        localStorage.setItem('customLenses', JSON.stringify([{
          key: 'u_flag01', name: 'Flagged', visibility: 'private',
          topicIds: JSON.parse(${JSON.stringify(JSON.stringify(eight.map((t) => t.id)))}),
          needsRecalibration: [{
            topicId: ${JSON.stringify(flagged.id)},
            reason: 'question_revised',
            currentValue: 3,
            publicNote: ${JSON.stringify(NOTE)},
            answeredVersion: 1,
            effectiveVersion: 2,
          }],
        }]));
      })()`);
      await b.navigate(`${baseUrl}/results`, { settleMs: 8000 });

      // The count badge rides on the chip even before the lens is opened. It
      // is something the suite can SEE, so it waits for it rather than
      // trusting the fixed settle above — the README's own rule. One more
      // scenario in the pool was enough to make 8000ms occasionally too
      // short, and the failure then read as a missing badge rather than a
      // slow one, which points at the app instead of at the clock.
      await settleUntil(
        b,
        `!!document.querySelector('[data-testid="lens-flags-u_flag01"]')`,
        6000
      );
      const badge = await b.evaluate(
        `(document.querySelector('[data-testid="lens-flags-u_flag01"]') || {}).textContent || null`
      );
      assert(badge === "1", `expected a "1" flag badge on the chip, got ${JSON.stringify(badge)}`);

      await clickTestId(b, "lens-chip-u_flag01", { settleMs: 1200 });

      const marker = await b.evaluate(`(() => {
        const el = document.querySelector('[data-testid="recalibrate-marker-${flagged.id}"]');
        if (!el) return 'NOT_FOUND';
        el.click();
        return 'OK';
      })()`);
      assert(marker === "OK", `no recalibration marker on the flagged topic "${flagged.short_title}"`);
      await b.sleep(700);

      const text = await b.evaluate(
        `(document.querySelector('[data-testid="recalibration-popover"]') || {}).textContent || ''`
      );
      assert(text.includes("This question was updated"), `popover copy wrong: ${JSON.stringify(text.slice(0, 120))}`);
      assert(
        text.includes(NOTE),
        "publicNote must be rendered verbatim — it is editorial's own wording"
      );

      // Later dismisses for the session, and only for the session.
      await b.evaluate(`document.querySelector('[data-testid="recalibrate-later"]').click()`);
      await b.sleep(600);
      const gone = await b.evaluate(`!document.querySelector('[data-testid="recalibration-popover"]')`);
      assert(gone, "popover did not close on Later");
      const markerGone = await b.evaluate(
        `!document.querySelector('[data-testid="recalibrate-marker-${flagged.id}"]')`
      );
      assert(markerGone, "marker should be dismissed for this session after Later");

      return `flag rendered and dismissed for "${flagged.short_title}"`;
    },
  },

  {
    name: "reviewing-updated-questions-keeps-the-compass",
    // Reviewing questions a season revised must not change WHICH topics are on
    // the compass. The prompt promises "your answers still stand"; the flagged
    // questions here are deliberately ones the user has NOT put on their
    // compass, which is exactly what the off-compass "Review" button offers.
    //
    // The bug: finishing that run replaced selectedTopics with every question
    // reviewed, uncapped. After a season published a batch of revisions, an
    // 8-topic compass came back as all the reviewed questions — the user's own
    // compass silently discarded and the chart rendered unreadably wide.
    //
    // ⚠ READ BEFORE TRUSTING THIS AS A REGRESSION GUARD. It passes against the
    // broken code too. A guest can only be given flags through an active custom
    // lens (mergeFlags takes lensFlags from activeUserLens), and an active lens
    // re-applies its own topicIds to the selection on the next render, which
    // puts the compass back before anything can observe the damage.
    //
    // The unmasked path is a signed-in user, whose flags come from the server
    // (compassFlags) and need no lens — nothing restores the selection there.
    // Reproducing that needs an account with genuinely stale answers, which
    // cannot be seeded from the client. So this scenario pins the invariant and
    // covers the lens path; it is not proof the unlensed path is fixed.
    async run(b, baseUrl) {
      const topics = await fetchTopics(baseUrl, 14);
      const mine = topics.slice(0, 8);          // the compass
      const offCompass = topics.slice(8, 14);   // revised, NOT on the compass
      const myIds = mine.map((t) => t.id);

      await b.navigate(`${baseUrl}/results`, { settleMs: 4000 });
      await b.evaluate(`(() => {
        localStorage.clear();
        sessionStorage.clear();
        const answers = {};
        ${JSON.stringify([...mine, ...offCompass].map((t) => t.short_title))}
          .forEach((s, i) => { answers[s] = (i % 5) + 1; });
        localStorage.setItem('answers', JSON.stringify(answers));
        localStorage.setItem('selectedTopics', ${JSON.stringify(JSON.stringify(myIds))});
        localStorage.setItem('calibration_completed', 'true');
        localStorage.setItem('customLenses', JSON.stringify([{
          key: 'u_offc01', name: 'Off compass', visibility: 'private',
          topicIds: JSON.parse(${JSON.stringify(JSON.stringify(myIds))}),
          needsRecalibration: ${JSON.stringify(
            offCompass.map((t) => ({
              topicId: t.id,
              reason: "question_revised",
              // offCompassFlags sorts on disposition: "reworded" is the
              // "updated, your answer still stands" group behind the Review
              // button. Without it the flag exists but no prompt offers it.
              disposition: "reworded",
              currentValue: 3,
              publicNote: "Wording updated for the new season.",
              answeredVersion: 1,
              effectiveVersion: 2,
            }))
          )},
        }]));
      })()`);
      await b.navigate(`${baseUrl}/results`, { settleMs: 9000 });

      // Lens flags only count while that lens is open (activeUserLens), and a
      // guest has no server flags, so the lens has to be active for the
      // off-compass prompt to exist at all. Its topicIds are the compass, so
      // opening it does not change which topics are selected.
      const chip = await b.evaluate(`(() => {
        const el = document.querySelector('[data-testid="lens-chip-u_offc01"]');
        if (!el) return 'NOT_FOUND';
        el.click();
        return 'OK';
      })()`);
      if (chip !== "OK") throw new Skip("custom lens chip did not render");
      await b.sleep(1500);

      const before = await b.evaluate(
        `JSON.parse(localStorage.getItem('selectedTopics') || '[]')`
      );
      assert(before.length === 8, `setup: expected 8 topics on the compass, got ${before.length}`);

      // The off-compass prompt's own button. Skip rather than fail if this
      // build renders no off-compass group — the flags are server-driven.
      const opened = await clickButtonIfPresent(b, "Review");
      if (!opened) throw new Skip("no off-compass Review prompt rendered");

      await b.waitFor(`${STANCE_BUTTONS}.length > 0`, { label: "recalibration stances" });

      // Answer every revised question, pressing through to the end.
      for (let i = 0; i < offCompass.length; i++) {
        const picked = await b.evaluate(`(() => {
          const btns = ${STANCE_BUTTONS};
          if (!btns.length) return false;
          btns[${i} % btns.length].click();
          return true;
        })()`);
        if (!picked) break;
        await b.sleep(500);
        if (!(await clickButtonIfPresent(b, "Next"))) {
          await clickButtonIfPresent(b, "Finish");
          break;
        }
      }
      await b.sleep(1500);

      const after = await b.evaluate(
        `JSON.parse(localStorage.getItem('selectedTopics') || '[]')`
      );
      const offIds = offCompass.map((t) => t.id);
      assert(
        after.length <= 8,
        `compass grew past the 8-topic cap: ${after.length} topics`
      );
      assert(
        !after.some((id) => offIds.includes(id)),
        "a reviewed off-compass question was added to the compass"
      );
      assert(
        after.length === 8 && myIds.every((id) => after.includes(id)),
        `the compass was replaced by the reviewed questions: ${after.length} topics, ` +
        `${myIds.filter((id) => !after.includes(id)).length} of the original 8 lost`
      );

      return `${offCompass.length} revised questions reviewed, all 8 compass topics intact`;
    },
  },

  {
    name: "review-routes-to-full-calibration-and-asks",
    // Review used to open the overlay over just the flagged questions. Because
    // a reworded question keeps the answer given against the OLD wording, the
    // overlay counted every one as already answered, offered "Finish" on its
    // first screen, and re-answered nothing — so the prompt came back on the
    // next reload and could never be satisfied by using it.
    //
    // Now it hands off to the full calibration page, where the flagged
    // questions are highlighted and actually asked.
    async run(b, baseUrl) {
      const topics = await fetchTopics(baseUrl, 14);
      const mine = topics.slice(0, 8);
      const flagged = topics.slice(8, 11);
      const myIds = mine.map((t) => t.id);

      await b.navigate(`${baseUrl}/results`, { settleMs: 4000 });
      await b.evaluate(`(() => {
        localStorage.clear();
        sessionStorage.clear();
        const answers = {};
        // Every one of them already answered — that is the whole point.
        ${JSON.stringify([...mine, ...flagged].map((t) => t.short_title))}
          .forEach((s, i) => { answers[s] = (i % 5) + 1; });
        localStorage.setItem('answers', JSON.stringify(answers));
        localStorage.setItem('selectedTopics', ${JSON.stringify(JSON.stringify(myIds))});
        localStorage.setItem('calibration_completed', 'true');
        localStorage.setItem('customLenses', JSON.stringify([{
          key: 'u_route01', name: 'Routing', visibility: 'private',
          topicIds: JSON.parse(${JSON.stringify(JSON.stringify(myIds))}),
          needsRecalibration: ${JSON.stringify(
            flagged.map((t) => ({
              topicId: t.id,
              reason: "question_revised",
              disposition: "reworded",
              currentValue: 3,
              publicNote: "Wording updated for the new season.",
              answeredVersion: 1,
              effectiveVersion: 2,
            }))
          )},
        }]));
      })()`);
      await b.navigate(`${baseUrl}/results`, { settleMs: 9000 });

      const chip = await b.evaluate(`(() => {
        const el = document.querySelector('[data-testid="lens-chip-u_route01"]');
        if (!el) return 'NOT_FOUND';
        el.click();
        return 'OK';
      })()`);
      if (chip !== "OK") throw new Skip("custom lens chip did not render");
      await b.sleep(1500);

      const clicked = await b.evaluate(`(() => {
        const el = document.querySelector('[data-testid="off-compass-updated-action"]');
        if (!el) return 'NOT_FOUND';
        el.click();
        return 'OK';
      })()`);
      if (clicked !== "OK") throw new Skip("no off-compass Review prompt rendered");
      // Was a fixed 3s. Waits for /calibrate with its highlights rendered; the
      // assertions below still check the path and the exact count.
      await settleUntil(
        b,
        `window.location.pathname === '/calibrate' && ` +
          `document.querySelectorAll('[data-testid^="recalibrate-pending-"]').length >= ${flagged.length}`,
        8000
      );

      const url = await b.evaluate(`window.location.pathname`);
      assert(url === "/calibrate", `Review should land on /calibrate, got ${url}`);

      // The flagged questions are marked as still owing an answer...
      const pending = await b.evaluate(
        `document.querySelectorAll('[data-testid^="recalibrate-pending-"]').length`
      );
      assert(
        pending === flagged.length,
        `expected ${flagged.length} highlighted questions, got ${pending}`
      );

      // ...and the page is ASKING, not sitting on a completion screen.
      await b.waitFor(`${STANCE_BUTTONS}.length > 0`, { label: "stance options" });
      const fullyCalibrated = await b.evaluate(
        `(document.body.innerText || '').includes('Fully Calibrated')`
      );
      assert(!fullyCalibrated, "landed on the completion screen instead of a question");

      // Answering one retires it from the highlighted set.
      await b.evaluate(`${STANCE_BUTTONS}[0].click()`);
      await b.sleep(1600);
      const after = await b.evaluate(
        `document.querySelectorAll('[data-testid^="recalibrate-pending-"]').length`
      );
      assert(
        after === pending - 1,
        `answering should retire one flag: ${pending} -> ${after}`
      );

      return `Review routed to /calibrate, ${pending} questions highlighted, 1 retired on answer`;
    },
  },

  {
    name: "calibration-page-pins-a-lens-and-explains-changes",
    // Two things the full calibration page gained so it can be the place you
    // re-answer: a lens picker that pins that lens's questions above the
    // library, and an "i" on any question editorial revised, carrying their
    // own note verbatim.
    //
    // The lens here is a saved custom one, because that is the only flag source
    // a guest has — the server stamps answers, and a guest's never were.
    async run(b, baseUrl) {
      const topics = await fetchTopics(baseUrl, 6);
      const lensTopics = topics.slice(0, 4);
      const changed = lensTopics[1];
      const NOTE = "We split this into two questions after reader feedback.";
      const WAS = "Expanding services while keeping current enforcement rules.";
      const NOW = "Expanding services, with no change to enforcement.";

      await b.navigate(`${baseUrl}/results`, { settleMs: 4000 });
      await b.evaluate(`(() => {
        localStorage.clear();
        sessionStorage.clear();
        const answers = {};
        ${JSON.stringify(lensTopics.map((t) => t.short_title))}
          .forEach((s, i) => { answers[s] = (i % 5) + 1; });
        localStorage.setItem('answers', JSON.stringify(answers));
        localStorage.setItem('selectedTopics', ${JSON.stringify(JSON.stringify(lensTopics.map((t) => t.id)))});
        localStorage.setItem('calibration_completed', 'true');
        localStorage.setItem('customLenses', JSON.stringify([{
          key: 'u_pin01', name: 'Pinned Lens', visibility: 'private',
          topicIds: JSON.parse(${JSON.stringify(JSON.stringify(lensTopics.map((t) => t.id)))}),
          needsRecalibration: [{
            topicId: ${JSON.stringify(changed.id)},
            reason: 'question_revised',
            disposition: 'reworded',
            currentValue: 3,
            publicNote: ${JSON.stringify(NOTE)},
            answeredVersion: 1,
            effectiveVersion: 2,
            answeredText: ${JSON.stringify(WAS)},
            effectiveText: ${JSON.stringify(NOW)},
          }],
        }]));
      })()`);

      await b.navigate(`${baseUrl}/calibrate`, { settleMs: 9000 });

      const picker = await b.evaluate(
        `!!document.querySelector('[data-testid="calibration-lens-picker"]')`
      );
      assert(picker, "no lens picker on the calibration page");

      const groupsBefore = await b.evaluate(`(() => {
        const h = [...document.querySelectorAll('aside [data-testid="sidebar-group-title"]')]
          .map(x => (x.textContent || '').trim()).filter(Boolean);
        return h[0] || null;
      })()`);
      assert(
        groupsBefore !== "Pinned Lens",
        "the lens group should only appear once a lens is picked"
      );

      const picked = await b.evaluate(`(() => {
        const el = document.querySelector('[data-testid="calibration-lens-u_pin01"]');
        if (!el) return 'NOT_FOUND';
        el.click();
        return 'OK';
      })()`);
      assert(picked === "OK", "the saved custom lens is missing from the picker");
      await b.sleep(1400);

      const groupsAfter = await b.evaluate(`(() => {
        const h = [...document.querySelectorAll('aside [data-testid="sidebar-group-title"]')]
          .map(x => (x.textContent || '').trim()).filter(Boolean);
        return JSON.stringify(h.slice(0, 3));
      })()`);
      const headers = JSON.parse(groupsAfter);
      assert(headers[0] === "Pinned Lens", `lens group not pinned first: ${groupsAfter}`);
      assert(
        headers.length > 1,
        "the library should still be below the pinned group, not replaced by it"
      );

      // The change note, and editorial's wording rendered verbatim.
      const noteBtn = await b.evaluate(`(() => {
        const el = document.querySelector('[data-testid="change-note-${changed.id}"]');
        if (!el) return 'NOT_FOUND';
        el.click();
        return 'OK';
      })()`);
      assert(noteBtn === "OK", `no change note on the revised question`);
      await b.sleep(800);

      const text = await b.evaluate(
        `(document.querySelector('[data-testid="recalibration-popover"]') || {}).textContent || ''`
      );
      assert(
        text.includes(NOTE),
        `publicNote must render verbatim, got ${JSON.stringify(text.slice(0, 140))}`
      );

      // The words, not the option number. Editorial's note says "option 4" and
      // the reader has no way to know which that is; these two show it.
      const words = await b.evaluate(`JSON.stringify({
        before: (document.querySelector('[data-testid="option-before"]') || {}).textContent || '',
        after: (document.querySelector('[data-testid="option-after"]') || {}).textContent || '',
      })`);
      const shown = JSON.parse(words);
      assert(
        shown.before.includes(WAS),
        `the option they picked is missing, got ${JSON.stringify(shown.before)}`
      );
      assert(
        shown.after.includes(NOW),
        `the replacement wording is missing, got ${JSON.stringify(shown.after)}`
      );

      // The chip wears the lens the way the compass switcher does: its own
      // mark, and its own colour filled in when pinned. A custom lens takes the
      // shared custom teal, #00657C -> rgb(0, 101, 124).
      const chip = await b.evaluate(`(() => {
        const el = document.querySelector('[data-testid="calibration-lens-u_pin01"]');
        if (!el) return JSON.stringify({ missing: true });
        const cs = getComputedStyle(el);
        return JSON.stringify({ icon: !!el.querySelector('svg'), bg: cs.backgroundColor });
      })()`);
      const chipStyle = JSON.parse(chip);
      assert(chipStyle.icon, "the lens chip has no icon");
      assert(
        chipStyle.bg === "rgb(0, 101, 124)",
        `pinned chip should be filled in the lens colour, got ${chipStyle.bg}`
      );

      // Picking a lens must never be mistaken for changing the compass.
      const stillMine = await b.evaluate(
        `JSON.parse(localStorage.getItem('selectedTopics') || '[]').length`
      );
      assert(stillMine === 4, `pinning a lens changed the compass: ${stillMine} topics`);

      return `lens pinned above ${headers.length - 1}+ categories, change note verbatim, compass untouched`;
    },
  },

  {
    name: "the-mark-retires-with-the-answer",
    // The violet "i" used to outlive the thing it was asking for. /calibrate
    // fetches its flags once on mount, and the answer that clears one is
    // written long afterwards, so the mark sat there — undimmable — until a
    // full page reload. Answering quieted the row tint and swapped the circle
    // for a tick, which is exactly why it was easy to miss: the page looked
    // HALF resolved while the mark that says "this needs you" kept shouting.
    //
    // 🔴 THE ROW HIGHLIGHT AND THE MARK HAVE DIFFERENT SOURCES, which is how
    // this got past review-routes-to-full-calibration-and-asks. That one
    // asserts `recalibrate-pending-*`, which comes from `mustReanswer`; the
    // mark comes from mergeFlags() over the PINNED LENS. Counting pendings
    // cannot see this bug, so this scenario counts marks.
    //
    // Four retirement rules, all asserted here because each is a product
    // decision somebody could reasonably reverse by accident:
    //   answering    retires it — the mark goes with the answer
    //   a write-in   retires it — answering in your own words is answering
    //   "Later"      retires it — they came to read what changed, and now have
    //   "Review"     does NOT — that click is on its way to answer, and the
    //                mark must still be there if they change their mind
    async run(b, baseUrl) {
      const topics = await fetchTopics(baseUrl, 6);
      const lensTopics = topics.slice(0, 5);
      // answered / written in / note closed / reviewed but not answered
      const [answerIt, writeIn, closeIt, reviewIt] = lensTopics.slice(1, 5);
      const ids = lensTopics.map((t) => t.id);

      await b.navigate(`${baseUrl}/results`, { settleMs: 4000 });
      await b.evaluate(`(() => {
        localStorage.clear();
        sessionStorage.clear();
        const answers = {};
        ${JSON.stringify(lensTopics.map((t) => t.short_title))}
          .forEach((s, i) => { answers[s] = (i % 5) + 1; });
        localStorage.setItem('answers', JSON.stringify(answers));
        localStorage.setItem('selectedTopics', ${JSON.stringify(JSON.stringify(ids))});
        localStorage.setItem('calibration_completed', 'true');
        localStorage.setItem('customLenses', JSON.stringify([{
          key: 'u_mark01', name: 'Mark Lens', visibility: 'private',
          topicIds: JSON.parse(${JSON.stringify(JSON.stringify(ids))}),
          needsRecalibration: ${JSON.stringify(
            [answerIt, writeIn, closeIt, reviewIt].map((t) => ({
              topicId: t.id,
              reason: "question_revised",
              disposition: "reworded",
              currentValue: 3,
              publicNote: "Wording updated for the new season.",
              answeredVersion: 1,
              effectiveVersion: 2,
            }))
          )},
        }]));
      })()`);

      await b.navigate(`${baseUrl}/calibrate`, { settleMs: 9000 });
      const picked = await b.evaluate(`(() => {
        const el = document.querySelector('[data-testid="calibration-lens-u_mark01"]');
        if (!el) return 'NOT_FOUND';
        el.click();
        return 'OK';
      })()`);
      assert(picked === "OK", "the saved custom lens is missing from the picker");
      await b.waitFor(
        `document.querySelectorAll('[data-testid^="change-note-"]').length > 0`,
        { label: "change-note marks" }
      );

      // 🔴 THE SOLID VIOLET ONES ONLY. A question with a design-diary entry
      // behind it renders the SAME testid wearing the row's muted ink — an
      // invitation to read, not a request for an answer. Matching on the
      // testid alone would count those too, and this scenario would then pass
      // on a page where every flag mark had vanished.
      //
      // DISTINCT, because a pinned lens's questions are listed TWICE: once in
      // the pinned group and again in the library below it, which stays there
      // deliberately. Both rows carry the same testid.
      const marks = `(() => [...new Set(
        [...document.querySelectorAll('[data-testid^="change-note-"]')]
          .filter(el => getComputedStyle(el).backgroundColor === 'rgb(124, 58, 237)')
          .map(el => el.getAttribute('data-testid').replace('change-note-', ''))
      )])()`;

      const before = await b.evaluate(marks);
      assert(
        before.length === 4,
        `expected 4 violet marks for 4 flagged questions, got ${before.length}: ` +
          JSON.stringify(before)
      );

      // Open a flagged question from the sidebar. NOT by `recalibrate-pending-`
      // — that testid hangs off `mustReanswer`, which the Review handoff fills
      // and pinning a lens does not, so it is absent on this path. The row
      // button is the mark's own sibling, which needs no second source.
      const openRow = (id) => `(() => {
        const mark = document.querySelector('[data-testid="change-note-${id}"]');
        if (!mark) return 'NO_MARK';
        const row = mark.parentElement.querySelector('button');
        if (!row) return 'NO_ROW';
        row.click();
        return 'OK';
      })()`;

      // ...and WAIT for the panel to actually be showing it, with `waitFor`
      // rather than `settleUntil`: settleUntil returns SILENTLY on timeout, so
      // a missed switch sails on and answers whichever question was open
      // before — which surfaces three steps later as "the write-in landed on
      // the wrong topic" and sends you hunting in the wrong place.
      //
      // The active row is the only one with a filled background, since nothing
      // on this path owes a re-answer.
      const rowIsActive = (id) => `(() => {
        const mark = document.querySelector('[data-testid="change-note-${id}"]');
        if (!mark) return false;
        return getComputedStyle(mark.parentElement).backgroundColor !== 'rgba(0, 0, 0, 0)';
      })()`;

      // 🔴 AND AFTER EVERY ANSWER, WAIT FOR THE PAGE TO STOP MOVING. Answering
      // starts a settle timer and then AUTO-ADVANCES to the next unanswered
      // question — out of this lens entirely, since the library is full of
      // them. Clicking the next row before that lands gets overridden by it.
      // `write-own-option` is disabled for exactly as long as a pick is
      // settling (`disabled={selectedValue !== null}`), so its enabled state is
      // the honest "the page is done moving" signal.
      const SETTLED = `(() => {
        const el = document.querySelector('[data-testid="write-own-option"]');
        return !!el && !el.disabled;
      })()`;

      // "Review" is on its way to ANSWER the question. Leaving the mark up is
      // deliberate: nothing has been answered yet and the reader may back out.
      await clickTestId(b, `change-note-${reviewIt.id}`);
      await b.waitFor(`!!document.querySelector('[data-testid="recalibration-popover"]')`, {
        label: "the change note",
      });
      await clickTestId(b, "recalibrate-confirm", { settleMs: 1600 });
      const afterReview = await b.evaluate(marks);
      assert(
        afterReview.includes(reviewIt.id),
        `taking "Review" must NOT retire the mark — it is on its way to answer ` +
          `and the reader can still change their mind. Marks: ${JSON.stringify(afterReview)}`
      );

      // Answering retires it, with no reload.
      assert(
        (await b.evaluate(openRow(answerIt.id))) === "OK",
        `could not open ${answerIt.short_title} from the sidebar`
      );
      await b.waitFor(`${STANCE_BUTTONS}.length > 0`, { label: "stance options" });
      await b.waitFor(rowIsActive(answerIt.id), {
        label: `${answerIt.short_title} to be the question on screen`,
      });
      await b.evaluate(`${STANCE_BUTTONS}[0].click()`);
      await settleUntil(b, `!${marks}.includes(${JSON.stringify(answerIt.id)})`, 6000);
      const afterAnswer = await b.evaluate(marks);
      assert(
        !afterAnswer.includes(answerIt.id),
        `the answered question kept its mark: ${JSON.stringify(afterAnswer)}`
      );

      // Answering in the reader's own words is answering. A separate code path:
      // a write-in commits through applyWriteIn, not the stance handler.
      await b.waitFor(SETTLED, { label: "the previous answer to finish settling" });
      assert(
        (await b.evaluate(openRow(writeIn.id))) === "OK",
        `could not open ${writeIn.short_title} from the sidebar`
      );
      await b.waitFor(`${STANCE_BUTTONS}.length > 0`, { label: "stance options" });
      await b.waitFor(rowIsActive(writeIn.id), {
        label: `${writeIn.short_title} to be the question on screen`,
      });
      // 🔴 AND THEN LET THE CHOOSER SETTLE. StanceChooser re-derives its card
      // from the newly active topic in an effect, and that effect CLOSES an
      // open write-in (StanceChooser.jsx:470) — so a card opened in the gap
      // between the row lighting up and the effect running is torn down again,
      // and the scenario fails later as "no write-in card".
      await b.sleep(1500);
      // Not giveWriteInAnswer(): that helper identifies the topic it answered by
      // looking for a NEW key in `answers`, and every question here is already
      // answered — which is the whole premise of a recalibration flag. So the
      // same three steps, checked against the stored write-in instead.
      const WRITE_IN_TEXT = "Mark retirement, in my own words";
      await clickTestId(b, "write-own-option");
      await b.waitFor(`!!document.querySelector('[data-testid="write-in-card"]')`, {
        label: "write-in card",
      });
      await typeIntoWriteIn(b, WRITE_IN_TEXT);
      await placeWriteIn(b, 0, { overshootPx: -24 });

      const written = await writeInState(b);
      assert(
        written.writeIns[writeIn.short_title] === WRITE_IN_TEXT,
        `the write-in did not land on ${writeIn.short_title}. Stored write-ins: ` +
          JSON.stringify(written.writeIns)
      );
      assert(
        !Number.isInteger(written.answers[writeIn.short_title]),
        `a write-in answer must be a half-step between rungs, got ` +
          `${JSON.stringify(written.answers[writeIn.short_title])}`
      );
      await settleUntil(b, `!${marks}.includes(${JSON.stringify(writeIn.id)})`, 6000);
      const afterWriteIn = await b.evaluate(marks);
      assert(
        !afterWriteIn.includes(writeIn.id),
        `a write-in did not retire the mark: ${JSON.stringify(afterWriteIn)}`
      );

      // Closing the note is the other way of being done with it.
      await clickTestId(b, `change-note-${closeIt.id}`);
      await b.waitFor(`!!document.querySelector('[data-testid="recalibration-popover"]')`, {
        label: "the change note",
      });
      await clickTestId(b, "recalibrate-later", { settleMs: 1600 });
      const afterClose = await b.evaluate(marks);
      assert(
        !afterClose.includes(closeIt.id),
        `closing the note did not retire the mark: ${JSON.stringify(afterClose)}`
      );

      // Exactly the one that was only reviewed is left.
      assert(
        afterClose.length === 1 && afterClose[0] === reviewIt.id,
        `expected only the reviewed-not-answered mark to survive, got ` +
          JSON.stringify(afterClose)
      );

      // 🔴 AND NO CROWD FIGURE, EVER. "You're with N of the M officials who
      // answered" was removed because telling somebody how many officials
      // agree with the answer they just gave rewards the answer for being
      // popular. Building it after the click stopped it anchoring the choice;
      // it never stopped it being a reward. Asserted here because this is the
      // scenario that clicks a stance and then reads the page.
      const text = await b.evaluate(`document.body.innerText || ''`);
      assert(
        !/officials who answered/i.test(text) && !/you're with \d/i.test(text),
        `a crowd-agreement line is back on the page after answering`
      );
      assert(
        !(await b.evaluate(`!!document.querySelector('[data-testid="answer-reveal"]')`)),
        "the answer-reveal slot is back in the DOM"
      );

      return `4 marks -> 1: answer, write-in and "Later" each retired one, "Review" kept its own`;
    },
  },

  {
    name: "the-question-explains-itself",
    // Three things the question panel gained, all of which fail SILENTLY —
    // a missing line looks like a design choice, not a bug — so each is
    // asserted on the real rendered page rather than trusted.
    //
    //   guidance        the line saying what the question tells apart (CC_0231)
    //   flip explainer  why the options are not in the same order for everyone
    //   lens rings      each lens chip's own fraction, not the global 23%
    async run(b, baseUrl) {
      const topics = await fetchTopics(baseUrl, 3);

      // The guidance seed covers every promoted topic, so a page with none at
      // all means the API stopped sending it — which is the regression this
      // scenario is for, and must not pass as "no topic happened to have one".
      const withGuidance = topics.filter((t) => t && t.guidance);
      if (withGuidance.length === 0) {
        throw new Error("no promoted topic carries guidance — CC_0231 is not reaching /compass/topics");
      }

      await b.navigate(`${baseUrl}/results`, { settleMs: 4000 });
      await b.evaluate(`(() => { localStorage.clear(); sessionStorage.clear(); })()`);
      await b.navigate(`${baseUrl}/calibrate`, { settleMs: 9000 });
      await b.waitFor(`${STANCE_BUTTONS}.length > 0`, { label: "stance options" });

      const shown = await b.evaluate(`(() => {
        const el = document.querySelector('[data-testid="topic-guidance"]');
        return JSON.stringify({ present: !!el, text: el ? (el.textContent || '').trim() : null });
      })()`);
      const g = JSON.parse(shown);
      assert(g.present, "no guidance line under the question");
      // The slot it replaced rendered the short_title — the heading again, in
      // grey. A guidance that merely echoes the heading has not fixed anything.
      const heading = await b.evaluate(
        `(() => { const h = document.querySelector('main h2'); return h ? (h.textContent||'').trim() : ''; })()`
      );
      assert(g.text && g.text.length > 20, `guidance is too short to be a sentence: ${g.text}`);
      assert(g.text !== heading, "guidance is just the heading repeated");

      // The explainer behind Flip. "Flip stance order" says what the control
      // does to the list and nothing about why the order varies between people,
      // which is the part that costs trust when a voter notices it.
      const opened = await b.evaluate(`(() => {
        const btn = document.querySelector('[data-testid="flip-explainer-open"]');
        if (!btn) return 'NO_BUTTON';
        btn.click();
        return 'OK';
      })()`);
      assert(opened === "OK", "no 'i' beside the Flip control");
      await b.sleep(600);
      const explainer = await b.evaluate(`(() => {
        const el = document.querySelector('[data-testid="flip-explainer"]');
        return JSON.stringify({ present: !!el, text: el ? (el.textContent || '') : '' });
      })()`);
      const ex = JSON.parse(explainer);
      assert(ex.present, "the Flip explainer did not open");
      assert(/order/i.test(ex.text), "the Flip explainer never mentions the order");
      await b.evaluate(`document.querySelector('[data-testid="flip-explainer-close"]').click()`);
      await b.sleep(400);
      const closed = await b.evaluate(`!document.querySelector('[data-testid="flip-explainer"]')`);
      assert(closed, "the Flip explainer would not close");

      // Each lens chip carries its own progress ring. A chip with no svg means
      // lensProgress found nothing served and the fraction silently vanished.
      // ⚠ `button[...]`, NOT `[data-testid^="calibration-lens-"]` ALONE. The
      // picker's own container is `calibration-lens-picker`, which matches that
      // prefix — so the bare selector counted the wrapper as a chip. It passed
      // the ring check (the wrapper contains the chips' svgs) and failed the
      // title check by exactly one, which reads like a real lens with no
      // fraction and is not.
      const rings = await b.evaluate(`(() => {
        const chips = [...document.querySelectorAll('button[data-testid^="calibration-lens-"]')]
          .filter(el => el.getAttribute('data-testid') !== 'calibration-lens-all');
        return JSON.stringify({
          chips: chips.length,
          withRing: chips.filter(c => c.querySelector('svg circle')).length,
          titled: chips.filter(c => /\\d+ of \\d+ answered/.test(c.getAttribute('title') || '')).length,
        });
      })()`);
      const r = JSON.parse(rings);
      if (r.chips === 0) throw new Skip("no lenses served to this guest");
      assert(r.withRing === r.chips, `${r.chips - r.withRing} of ${r.chips} lens chips have no progress ring`);
      // The ring is aria-hidden, so the fraction has to reach a screen reader
      // some other way or the information is sighted-only.
      assert(r.titled === r.chips, `${r.chips - r.titled} lens chips state no fraction in their title`);

      return `guidance + flip explainer + ${r.chips} lens rings`;
    },
  },

  {
    name: "finishing-calibration-stays-on-the-page",
    // Answering the last question used to replace the whole page with a "Fully
    // Calibrated" screen whose only exits were the Library and the compass — so
    // the moment you completed the set, the tool you were using to refine it
    // was taken away. The completion is now a banner over the same page.
    //
    // Drives the real last answer rather than asserting on state: the takeover
    // was a render branch, and only a real click proves the branch is gone.
    async run(b, baseUrl) {
      // The sidebar is built from the CATEGORIES, so seeding from /topics alone
      // can leave a second gap behind and the run never reaches its last answer.
      // At least one: `last` below is topics[topics.length - 1], so an empty list
      // would reach the page as undefined even when categories supplied the three.
      const topics = await fetchTopics(baseUrl, 1);
      const categories = await (await fetch(`${baseUrl}${API}/categories`)).json();
      const everything = [
        ...topics,
        ...(Array.isArray(categories) ? categories : []).flatMap((c) => c.topics || []),
      ].filter((t) => t && t.short_title);
      if (everything.length < 3) throw new Skip("needs at least 3 topics");

      const last = topics[topics.length - 1];
      const preAnswered = everything.filter((t) => t.short_title !== last.short_title);

      await b.navigate(`${baseUrl}/results`, { settleMs: 4000 });
      await b.evaluate(`(() => {
        localStorage.clear();
        sessionStorage.clear();
        const answers = {};
        ${JSON.stringify(preAnswered.map((t) => t.short_title))}
          .forEach((s, i) => { answers[s] = (i % 5) + 1; });
        localStorage.setItem('answers', JSON.stringify(answers));
        localStorage.setItem('selectedTopics', ${JSON.stringify(JSON.stringify(topics.slice(0, 8).map((t) => t.id)))});
      })()`);

      // Every question but one answered, so the page opens on the gap.
      await b.navigate(`${baseUrl}/calibrate`, { settleMs: 9000 });
      const opensOnGap = await b.evaluate(
        `(document.body.innerText || '').includes(${JSON.stringify(last.short_title)})`
      );
      await b.waitFor(`${STANCE_BUTTONS}.length > 0`, { label: "stance options" });

      await b.evaluate(`${STANCE_BUTTONS}[0].click()`);
      await b.sleep(1800);

      const after = await b.evaluate(`JSON.stringify({
        path: location.pathname,
        banner: !!document.querySelector('[data-testid="calibration-complete-banner"]'),
        stances: document.querySelectorAll('[data-testid="stance-option"]').length,
        sidebar: document.querySelectorAll('aside [data-testid="sidebar-group-title"]').length,
        takeover: (document.body.innerText || '').includes('Fully Calibrated'),
        completed: localStorage.getItem('calibration_completed'),
      })`);
      const s = JSON.parse(after);

      assert(s.path === "/calibrate", `finishing navigated away to ${s.path}`);
      assert(!s.takeover, "the full-page completion screen is back");
      assert(s.banner, "no completion banner after the last answer");
      assert(s.stances > 0, "the question panel went away on completion");
      assert(s.sidebar > 0, "the sidebar went away on completion");
      // The banner is presentation; the flag downstream screens read is not.
      assert(s.completed === "true", "calibration_completed was not written");

      return `completed in place: banner up, ${s.stances} stances and ${s.sidebar} groups still on screen${opensOnGap ? "" : " (opened off-gap)"}`;
    },
  },

  {
    name: "compare-links-reach-essentials",
    // Comparing happens on Essentials now (#111), so these links are the whole
    // compare feature from this side. Both are plain hrefs a build can quietly
    // break (a wrong Essentials address, a dropped fragment) while every page
    // still renders. ev-qa follows them on the live sites daily; this catches
    // a break before merge.
    async run(b, baseUrl) {
      await b.navigate(`${baseUrl}/results`, { settleMs: 5000 });
      const seeded = await seedBuiltCompass(b, 8);
      assert(seeded === 8, `seeding failed, got ${seeded} answers`);

      const pols = await (await fetch(`${baseUrl}${API}/politicians`)).json();
      const pol = (Array.isArray(pols) ? pols : []).find((p) => p.is_active);
      assert(pol, "no active politician from /compass/politicians");
      // A saved comparison is the one way the compare panel still opens on desktop.
      await b.evaluate(`localStorage.setItem('comparePolitician', ${JSON.stringify(JSON.stringify(pol))})`);
      await b.navigate(`${baseUrl}/results`, { settleMs: 8000 });

      const hrefOf = (text) => b.evaluate(`(() => {
        const a = [...document.querySelectorAll('a')]
          .find(x => (x.textContent || '').trim().startsWith(${JSON.stringify(text)}));
        return a ? a.href : null;
      })()`);

      await b.waitFor(`[...document.querySelectorAll('a')].some(a => (a.textContent || '').includes('Compare on Essentials'))`,
        { label: "Compare on Essentials link" });
      const cta = await hrefOf("Compare on Essentials");
      assert(
        cta && new URL(cta).origin === ESSENTIALS_ORIGIN,
        `"Compare on Essentials" links to ${JSON.stringify(cta)}, not ${ESSENTIALS_ORIGIN}`
      );

      await b.waitFor(`[...document.querySelectorAll('a')].some(a => (a.textContent || '').includes('View full profile on Essentials'))`,
        { label: "compare panel's Essentials link" });
      const profile = await hrefOf("View full profile on Essentials");
      assert(
        profile && profile.startsWith(`${ESSENTIALS_ORIGIN}/politician/${pol.id}#`),
        `compare panel links to ${JSON.stringify(profile)}, not ${ESSENTIALS_ORIGIN}/politician/${pol.id}#…`
      );
      const fragment = new URL(profile).hash;
      assert(/^#compass=.+/.test(fragment), `compare link carries no compass: ${JSON.stringify(fragment)}`);

      return `both links reach ${ESSENTIALS_ORIGIN}; profile link carries the compass`;
    },
  },

  {
    name: "calibrate-param-opens-the-named-lens",
    // Essentials has linked here as /?calibrate=<key>&return=<url> since the
    // Federal Lens shipped, and this app never read the param — App.jsx parsed
    // only `return`, so the "Calibrate this lens" CTA landed on a generic
    // Compass with nothing selected.
    //
    // Two things can silently break this and neither shows up in a unit test:
    //   1. HelpGuard sends an uncalibrated visitor from / to /results with a
    //      <Navigate>, which DROPS the query string — and an uncalibrated
    //      visitor is exactly who this link is usually for.
    //   2. CalibrationOverlay computes its opening step ONCE on mount. If the
    //      generic auto-route fires first, the lens topics are ignored and the
    //      user gets the welcome screen instead of the lens's questions.
    // Both are asserted below by driving a real fresh arrival.
    async run(b, baseUrl) {
      const lenses = await (await fetch(`${baseUrl}${API}/lenses`)).json();
      const federal = (Array.isArray(lenses) ? lenses : []).find((l) => l.key === "federal");
      assert(federal, "federal lens missing from /compass/lenses");

      const topics = await fetchTopics(baseUrl, 1);
      const federalTitles = topics
        .filter((t) => federal.topicIds.includes(t.id))
        .map((t) => t.short_title);
      assert(federalTitles.length > 0, "no federal lens topics resolved against /topics");

      const RETURN = "https://essentials.empowered.vote/me";

      // A brand new visitor: nothing calibrated, so HelpGuard WILL redirect.
      await b.navigate(`${baseUrl}/results`, { settleMs: 3000 });
      await b.evaluate(`(() => { localStorage.clear(); sessionStorage.clear(); })()`);

      await b.navigate(
        `${baseUrl}/?calibrate=federal&return=${encodeURIComponent(RETURN)}`,
        { settleMs: 9000 }
      );

      // The param is consumed out of the URL so a refresh does not replay it...
      const search = await b.evaluate(`window.location.search`);
      assert(!search.includes("calibrate="), `?calibrate= was not stripped: ${JSON.stringify(search)}`);

      // ...while `return` still reached ReturnBanner. Rewriting the whole query
      // would consume it before that component mounts and silently kill the way
      // back to Essentials — the one thing this link must not break.
      const storedReturn = await b.evaluate(`sessionStorage.getItem('essentials_return_url')`);
      assert(storedReturn === RETURN, `return url lost: ${JSON.stringify(storedReturn)}`);

      // The named lens is applied, not just calibrated.
      const key = await b.evaluate(`sessionStorage.getItem('activeLensKey')`);
      assert(key === "federal", `activeLensKey after a ?calibrate= arrival is ${JSON.stringify(key)}`);

      // Straight to questions. A fresh guest normally lands on the welcome
      // screen ("calibrate your compass" / "Start with Local Lens") — seeing it
      // here means the generic auto-route won the race and the lens was lost.
      const welcome = await b.evaluate(
        `document.body.innerText.includes('calibrate your compass')`
      );
      assert(!welcome, "generic calibration welcome screen won the race; the lens was ignored");

      const sawStances = await b.waitFor(`${STANCE_BUTTONS}.length > 0`, { label: "stance buttons" });
      assert(sawStances, "?calibrate= arrival never reached a question");

      // And the questions it is asking belong to the lens.
      const picked = await b.evaluate(`(() => {
        const btns = ${STANCE_BUTTONS};
        if (!btns.length) return false;
        btns[0].click();
        return true;
      })()`);
      assert(picked, "no stance buttons to answer");
      await b.sleep(900);

      const answers = await b.evaluate(`JSON.parse(localStorage.getItem('answers') || '{}')`);
      const answered = Object.keys(answers);
      assert(answered.length > 0, "answering the first question recorded nothing");
      const strays = answered.filter((t) => !federalTitles.includes(t));
      assert(
        strays.length === 0,
        `calibration asked questions outside the lens: ${strays.join(", ")}`
      );

      return `federal lens applied and calibrating, return url preserved`;
    },
  },

  {
    name: "the-journal-outlives-the-flag-that-used-to-carry-it",
    // Phase 2 of the topic journal. Two halves, and the first runs whether or
    // not anything has been published yet.
    //
    // 🔴 HALF ONE IS THE DEPLOY CHECK. compassAdmin.ts gates PATH-LESSLY, so a
    // public router mounted after it answers 401 to everybody — which is how
    // the journal routes shipped live and broken for an hour. An unknown
    // /api/compass/* path answers 401 rather than 404 for the same reason, so
    // "the endpoint is 401" is easy to misread as "not deployed yet". This
    // asserts the index answers 200 with an array, from a real browser, against
    // the real API.
    //
    // Half two needs content. While the table is empty it SKIPS rather than
    // passing quietly, because a check that cannot fail is not coverage.
    async run(b, baseUrl) {
      // The dev proxy's first request can lose a race with its own startup —
      // this check is the only one that opens with a bare fetch, so it is the
      // only one that ever sees it. Retried on a THROWN error only: a status is
      // an answer, and retrying a 401 would hide the thing being asserted.
      let res;
      for (let attempt = 0; ; attempt++) {
        try {
          res = await fetch(`${baseUrl}${API}/journal/index`);
          break;
        } catch (err) {
          if (attempt === 2) throw err;
          await b.sleep(500);
        }
      }
      assert(
        res.status === 200,
        `/compass/journal/index answered ${res.status} — a 401 here means the ` +
        `router is mounted after compassAdminRouter's path-less auth gate, not ` +
        `that it is undeployed`
      );
      const index = await res.json();
      assert(Array.isArray(index), `/compass/journal/index did not return an array`);

      const withEntries = index.filter((r) => r?.topicId && r.entryCount > 0);
      if (withEntries.length === 0) {
        throw new Skip("the index answers, but nothing is published to open yet");
      }

      const topics = await fetchTopics(baseUrl, 5);
      const subject = topics.find((t) => t.id === withEntries[0].topicId);
      if (!subject) throw new Skip("the topic with entries is not in the open season");
      const others = topics.filter((t) => t.id !== subject.id).slice(0, 4);
      if (others.length < 4) throw new Skip("needs at least 5 topics");

      // Arrive with a compass that answers everything EXCEPT the topic with a
      // thread. No flag anywhere — the point is that the ⓘ no longer needs one.
      await b.navigate(`${baseUrl}/results`, { settleMs: 4000 });
      const seed = (answered) => `(() => {
        localStorage.clear();
        sessionStorage.clear();
        const answers = {};
        ${JSON.stringify(others.map((t) => t.short_title))}
          .forEach((s, i) => { answers[s] = (i % 5) + 1; });
        if (${answered}) answers[${JSON.stringify(subject.short_title)}] = 3;
        localStorage.setItem('answers', JSON.stringify(answers));
        localStorage.setItem('selectedTopics', ${JSON.stringify(
          JSON.stringify(others.map((t) => t.id))
        )});
        localStorage.setItem('calibration_completed', 'true');
      })()`;

      // 🔴 THE INITIAL-BUILD EXCLUSION. Change history must not reach somebody
      // who has not answered the question — Chris's ruling, and the half of the
      // rule that used to hold by accident because a flag needs a stored answer.
      await b.evaluate(seed(false));
      await b.navigate(`${baseUrl}/calibrate`, { settleMs: 9000 });
      const premature = await b.evaluate(
        `!!document.querySelector('[data-testid="change-note-${subject.id}"]')`
      );
      assert(
        !premature,
        `an ⓘ appeared on "${subject.short_title}", which this reader has not ` +
        `answered — the initial-build exclusion is not holding`
      );

      // Same reader, same question, now answered. The thread is the thing that
      // used to disappear at exactly this moment.
      await b.evaluate(seed(true));
      await b.navigate(`${baseUrl}/calibrate`, { settleMs: 9000 });
      const opened = await b.evaluate(`(() => {
        const el = document.querySelector('[data-testid="change-note-${subject.id}"]');
        if (!el) return 'NOT_FOUND';
        el.click();
        return 'OK';
      })()`);
      assert(
        opened === "OK",
        `no ⓘ on "${subject.short_title}" after answering it, though the index ` +
        `reports ${withEntries[0].entryCount} published entr(y/ies)`
      );
      await b.sleep(1200);

      const thread = await b.evaluate(`(() => {
        const el = document.querySelector('[data-testid="topic-thread"]');
        return el ? el.textContent : null;
      })()`);
      assert(thread, "the ⓘ opened but no thread rendered");
      const rendered = await b.evaluate(
        `document.querySelectorAll('[data-testid^="journal-entry-"]').length`
      );
      assert(rendered > 0, "the thread rendered with no entries in it");

      // No flag was seeded, so the panel must offer nothing that changes an
      // answer — only a way out.
      const action = await b.evaluate(
        `!!document.querySelector('[data-testid="recalibrate-confirm"]')`
      );
      assert(!action, "an unflagged question offered a Recalibrate action");

      return `${rendered} entr(y/ies) on "${subject.short_title}", and none before it was answered`;
    },
  },
];

// --------------------------------------------------------------------- runner

const args = process.argv.slice(2);
const only = args.find((a) => a.startsWith("--only="))?.split("=")[1];
const selected = only ? scenarios.filter((s) => s.name === only) : scenarios;

if (only && selected.length === 0) {
  console.error(`No scenario named "${only}". Available: ${scenarios.map((s) => s.name).join(", ")}`);
  process.exit(2);
}

// Collect the profiles of runs that never got to clean up after themselves —
// a Ctrl-C, a killed CI job, a machine that slept mid-scenario. Age-gated, so
// a second copy of the suite running right now is left alone.
const swept = sweepStaleProfiles();
if (swept.removed > 0) {
  const mb = (swept.bytes / (1024 * 1024)).toFixed(0);
  console.log(`Swept ${swept.removed} stale Chrome profile(s) from earlier runs (~${mb} MB)`);
}

console.log("Starting dev server...");
const server = await startDevServer({ port: Number(process.env.SMOKE_PORT) || 5199 });
console.log(`Dev server up at ${server.baseUrl}\n`);

// ------------------------------------------------------------- concurrency
//
// Scenarios run SMOKE_CONCURRENCY at a time (default 3). Each one already gets
// its own Chrome, its own fresh profile and its own debug port, so they share
// nothing but the dev server — and the live API and broker, which serve many
// real users at once anyway. Most of a scenario's time is spent waiting on
// fixed settle delays, not CPU, which is why running several at once pays.
//
// 🔴 EXCEPT the `sharedAccount` scenarios. They sign in to ONE test account and
// delete and rewrite its server-side answers and lenses, so two at once would
// trample each other. They run one after another in a single lane, which takes
// one worker slot alongside the guest scenarios. A guest scenario never touches
// the account, so nothing else needs to wait for them.
//
// Each scenario's lines are buffered and printed together when it finishes, so
// output stays one block per scenario instead of interleaving.

const concurrency = Math.max(1, Number(process.env.SMOKE_CONCURRENCY) || 3);
const results = [];
// Ports are fixed per scenario up front, so concurrent launches never collide.
const portOf = new Map(selected.map((s, i) => [s, 9400 + i]));

async function runScenario(scenario) {
  // A fresh browser profile per scenario: the ev-context broker keeps state in
  // its own origin's storage, so sharing a profile lets scenarios bleed together.
  const lines = [];
  const started = Date.now();
  let browser;
  try {
    browser = await launch({ port: portOf.get(scenario) });
    const detail = await scenario.run(browser, server.baseUrl);
    assert(
      browser.pageErrors.length === 0,
      `uncaught page error: ${browser.pageErrors[0]}`
    );
    const ms = Date.now() - started;
    results.push({ name: scenario.name, ok: true });
    lines.push(`PASS  ${scenario.name} (${(ms / 1000).toFixed(1)}s) — ${detail}`);
    if (browser.consoleErrors.length) {
      lines.push(`      note: ${browser.consoleErrors.length} console error(s), e.g. ${browser.consoleErrors[0].slice(0, 120)}`);
    }
  } catch (err) {
    if (err instanceof Skip) {
      results.push({ name: scenario.name, skipped: true });
      lines.push(`SKIP  ${scenario.name} — ${err.message}`);
    } else {
      const ms = Date.now() - started;
      results.push({ name: scenario.name, ok: false, err });
      lines.push(`FAIL  ${scenario.name} (${(ms / 1000).toFixed(1)}s) — ${err.message}`);
      if (browser?.pageErrors.length) {
        lines.push(`      page errors: ${browser.pageErrors.slice(0, 3).join(" | ")}`);
      }
    }
  } finally {
    await browser?.close();
  }
  console.log(lines.join("\n"));
}

// One job per guest scenario, plus one job that runs every shared-account
// scenario in order. The account lane goes first: it is the longest single job
// when credentials are present, so starting it early keeps it off the tail.
const accountLane = selected.filter((s) => s.sharedAccount);
const jobs = [
  ...(accountLane.length
    ? [async () => { for (const s of accountLane) await runScenario(s); }]
    : []),
  ...selected.filter((s) => !s.sharedAccount).map((s) => () => runScenario(s)),
];

const suiteStarted = Date.now();
let next = 0;
await Promise.all(
  Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    while (next < jobs.length) await jobs[next++]();
  })
);
const suiteSeconds = ((Date.now() - suiteStarted) / 1000).toFixed(0);

await server.stop();

// Every browser is dead by here, so the profiles a scenario could not release
// in time will let go now. Waiting costs nothing: the run is over.
const stuck = await removePendingProfiles();
if (stuck.length) {
  console.warn(
    `\n⚠ ${stuck.length} Chrome profile(s) could not be removed and are left in the ` +
      `temp directory:\n  ${stuck.join("\n  ")}\n  The next run sweeps anything over two hours old.`
  );
}

const skipped = results.filter((r) => r.skipped);
const failed = results.filter((r) => !r.ok && !r.skipped);
const ran = results.length - skipped.length;
console.log(
  `\n${ran - failed.length}/${ran} scenarios passed` +
    (skipped.length ? ` (${skipped.length} skipped)` : "") +
    ` in ${suiteSeconds}s, ${concurrency} at a time`
);
if (failed.length) console.log(`Failed: ${failed.map((r) => r.name).join(", ")}`);
process.exit(failed.length ? 1 : 0);
