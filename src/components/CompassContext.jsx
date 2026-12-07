// CompassContext.jsx
import { createContext, useContext, useState, useEffect, useRef, useCallback } from "react";
import { initAuth, session, getToken, apiFetch, publicFetch, clearToken } from '../lib/auth';
import { evContext } from '@empoweredvote/ev-ui';
import { LENSES, normalizeApiLens } from '../lib/lenses';
import { shouldSyncCompass, compassToPublish, buildSharedAnswers } from '../lib/compassSync';
import { inversionSeed, seedInversions } from '../lib/spokeOrientation';
import { makeOrientationWriter } from '../lib/orientationWriter';
import {
  readGuestLenses, writeGuestLenses, clearGuestLenses,
  mergeLensSets, regenerateConflictingKeys, toPutPayload,
} from '../lib/userLenses';

function safeParse(str, fallback) {
  try {
    return str ? JSON.parse(str) : fallback;
  } catch {
    return fallback;
  }
}

function getOrCreateGuestId() {
  let id = localStorage.getItem("guestId");
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem("guestId", id);
  }
  return id;
}

// Identity-preserving comparisons. The subscribe callback uses these to skip
// state updates that would change nothing: a fresh object from the broker still
// has a new identity, which re-runs the write effect and re-publishes — so a
// no-op update bounces back and forth between tabs and can resurrect state
// another tab just cleared.
function sameObject(a, b) {
  if (a === b) return true;
  const ak = Object.keys(a);
  if (ak.length !== Object.keys(b).length) return false;
  return ak.every((k) => a[k] === b[k]);
}

function sameArray(a, b) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}


// Upper bound on answers published to the shared broker slice: the user's 8
// compass topics plus, when a lens overlay is active, that lens's 8. The cap
// exists because payload size was blamed for a TDZ crash in ev-ui; see
// smoke/README.md for what is and is not established about that.
const MAX_SHARED_ANSWERS = 16;

/**
 * One PUT of spoke orientations.
 *
 * ONE OF TWO PLACES where the client's camelCase `{ topicId, inverted }`
 * becomes the API's `{ topic_id, inverted }` — the other is the awaited write
 * in lib/preserveOrientation.js, which signup promotion and the admin Restore
 * go through. This is the live-flip path. Change the wire shape and both have
 * to move. `short_title -> topic_id` is resolved one step earlier, in
 * setSpokeOrientations, so the writer coalesces per topic on the id the server
 * stores rather than on a display key — see orientationWriter.
 *
 * `keepalive` so a flip made on the way out of the page still lands: the request
 * survives the document being torn down. It only saves what is already on the
 * wire — a value the writer is holding behind an in-flight request is still lost
 * — and the 64KB keepalive body limit is far above a 100-item chunk of uuids.
 *
 * Rejects on a non-OK response so the writer logs it. A failed orientation write
 * is deliberately silent to the user (see the spec): the batch paths carry sixty
 * spokes, and a toast for each would be worse than the thing it reports.
 */
function putOrientation(items) {
  return apiFetch('/compass/orientation', {
    method: 'PUT',
    keepalive: true,
    body: JSON.stringify({
      items: items.map(({ topicId, inverted }) => ({ topic_id: topicId, inverted: !!inverted })),
    }),
  }).then((res) => {
    if (!res || !res.ok) {
      throw new Error(`orientation write failed (${res ? res.status : 'no response'})`);
    }
    return res;
  });
}

const CompassContext = createContext();

export function CompassProvider({ children }) {
  const [topics, setTopics] = useState([]);
  const [categories, setCategories] = useState([]);
  const [catLoaded, setCatLoaded] = useState(false);
  const [topicsLoaded, setTopicsLoaded] = useState(false);
  const [topicsError, setTopicsError] = useState(false);
  const [showPrevAnswers, setShowPrevAnswers] = useState();
  const [selectedTopics, setSelected] = useState(
    () => safeParse(localStorage.getItem("selectedTopics"), [])
  );
  // Compass lenses — live source of truth is GET /compass/lenses; constants are
  // the offline fallback until the fetch resolves.
  const [lenses, setLenses] = useState(LENSES);

  // Which lens is currently being viewed; null means "the user's own compass".
  //
  // 🔴 THIS REPLACES AN INFERENCE, AND THE INFERENCE WAS THE BUG. Activation used
  // to be derived by testing whether every selected topic belonged to some lens
  // (isLensTopicSet / lensIsActive). That works only while lenses are curated sets
  // of topics the user did not choose. A USER lens is built from the user's own
  // topics, so "save my compass as a lens" makes the user's compass match a lens
  // by definition — and the derived answer becomes "a lens is active" while they
  // are looking at their own compass. Everything downstream then treats the real
  // compass as a disposable view: it is not persisted, and a stale preLensTopics
  // goes out as `s`. That is the #68/#71 silent-non-persistence bug, structural.
  //
  // sessionStorage, not localStorage: a lens is a per-tab view choice, and two
  // tabs may legitimately show different lenses. It survives a reload so that a
  // refresh inside a lens does not silently reinterpret the topic set.
  const [activeLensKey, setActiveLensKeyState] = useState(
    () => sessionStorage.getItem("activeLensKey") || null
  );
  const setActiveLensKey = useCallback((key) => {
    setActiveLensKeyState(key);
    if (key) sessionStorage.setItem("activeLensKey", key);
    else sessionStorage.removeItem("activeLensKey");
  }, []);

  // The user's own lenses. Guests keep them in localStorage and they never enter
  // the shared ev-context payload — that is deliberate, and it is what keeps the
  // broker payload-size question off this feature's critical path. Signed-in
  // users read them from the API, which also carries needsRecalibration; a guest
  // cannot have that, because staleness is computed from the revision an answer
  // was stamped against and only the server knows it.
  const [userLenses, setUserLenses] = useState(() => readGuestLenses());
  // Whether refreshUserLenses has settled at least once. Guest lenses are read
  // synchronously above, so this only ever gates on the authed fetch.
  const [userLensesLoaded, setUserLensesLoaded] = useState(false);
  /**
   * Whether `userLenses` is the account's real set, or merely the last thing we
   * managed to read.
   *
   * 🔴 SETTLED IS NOT THE SAME AS KNOWN, AND CONFLATING THEM COST TWO LENSES.
   * `userLensesLoaded` means the fetch stopped. This means it stopped by
   * succeeding. A write may only go out when this is true, because a PUT says
   * what the whole set should be — and a client that does not know the set has
   * nothing it can honestly say about it.
   *
   * A ref and not state: it gates a write at the moment the write happens, and
   * nothing renders differently because of it.
   */
  const lensSetKnown = useRef(false);
  const [answers, setAnswers] = useState(
    () => safeParse(localStorage.getItem("answers"), {})
  );
  const [writeIns, setWriteIns] = useState(
    () => safeParse(localStorage.getItem("writeIns"), {})
  );
  const [compareAnswers, setCompareAnswers] = useState({});
  const [invertedSpokes, setInvertedSpokesRaw] = useState(
    () => safeParse(localStorage.getItem("invertedSpokes"), {})
  );

  // Spokes this person flipped BY HAND, `{ [short_title]: boolean }`.
  //
  // The seed is a coin flip on (userId, topicId), so re-seeding is the only way
  // to draw a compass that is still half the other way round — and re-seeding is
  // exactly what used to throw a hand flip away. These are laid over the seed on
  // every re-seed, so a flip outlives calibration, a reload, another device and
  // a season rollover. They are read from the account at sign-in and written
  // back the moment one changes.
  //
  // Unlike `invertedSpokes`, this map DOES hold `false`: the key means "the
  // person said so", and saying "leave this one upright" is a real thing to say
  // about a spoke the seed flips. Absence means "no opinion — use the seed".
  const [orientationOverrides, setOrientationOverrides] = useState({});
  // Read inside initRandomInversions, which is a stable callback handed to three
  // screens as a mount-effect dependency. State would give it a new identity
  // every time an override changed and re-run the seeding mid-calibration; the
  // ref lets it see the current overrides without ever changing identity.
  const orientationOverridesRef = useRef(orientationOverrides);
  orientationOverridesRef.current = orientationOverrides;

  // One writer per provider: it is what keeps two quick flips of the same spoke
  // from landing out of order (see lib/orientationWriter.js).
  const orientationWriterRef = useRef(null);
  if (orientationWriterRef.current === null) {
    orientationWriterRef.current = makeOrientationWriter(putOrientation);
  }

  const [isLoggedIn, setIsLoggedIn] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [username, setUsername] = useState(null);
  const [userId, setUserId] = useState(null);
  // PostHog identify() id: /account/me analytics_id, an HMAC of the account id.
  // Never pass userId to analytics (ev-cto P10-02).
  const [analyticsId, setAnalyticsId] = useState(null);
  const [authChecking, setAuthChecking] = useState(true);
  // Incremented by Restore Stances and Reset Compass to force CombinedPage to
  // remount and re-initialize its local calibration state from localStorage.
  const [compassVersion, setCompassVersion] = useState(0);

  // Timestamp of the last explicit "clear my compass" this browser performed.
  //
  // The published payload cannot express a reset on its own: `a` only carries
  // the topics on the compass (8 max, deliberately — a radar chart with 44 axes
  // is unreadable), so an empty payload is indistinguishable from a tab that
  // simply has not hydrated yet. Special-casing `s: []` + `a: {}` as "clear"
  // would let a freshly-loaded tab wipe a populated one.
  //
  // An explicit timestamp removes the ambiguity. Only a real reset sets it, so
  // a tab that has never cleared can never wipe another. Consumers that do not
  // know the field simply ignore it.
  const [clearedAt, setClearedAt] = useState(
    () => Number(localStorage.getItem("compassClearedAt")) || 0
  );
  useEffect(() => {
    if (clearedAt > 0) localStorage.setItem("compassClearedAt", String(clearedAt));
  }, [clearedAt]);

  // Persistence lives in the effect below, not here — see the note on that
  // effect for why writing inside the updater was a bug.
  const setInvertedSpokes = useCallback((updater) => {
    setInvertedSpokesRaw((prev) =>
      typeof updater === "function" ? updater(prev) : updater
    );
  }, []);

  // Clear this compass and tell every other tab/subdomain to do the same.
  // Use this instead of clearing the slices by hand: without the timestamp the
  // reset stays local and other tabs push their copy straight back.
  const clearCompassEverywhere = useCallback(() => {
    setAnswers({});
    setWriteIns({});
    setInvertedSpokesRaw({});
    // The hand flips go with the compass. Leaving them would let a flip the
    // user just cleared walk straight back in on the next re-seed, which is the
    // one thing a reset must not do. The eager ref write matters: the next
    // initRandomInversions may run before this render commits.
    setOrientationOverrides({});
    orientationOverridesRef.current = {};
    setSelected([]);
    setClearedAt(Date.now());
  }, []);

  // Who the orientation seed belongs to, read at call time. Refs and not the
  // state itself because initRandomInversions is handed to pages as a stable
  // callback: putting isLoggedIn/userId in its dependency list would give it a
  // new identity the moment auth resolves, and it is a mount-effect dependency
  // on three screens — a new identity re-runs the seeding mid-calibration.
  const isLoggedInRef = useRef(false);
  isLoggedInRef.current = isLoggedIn;
  const userIdRef = useRef(null);
  userIdRef.current = userId;

  // Deterministically invert ~50% of the given topics. The seed is the user id
  // for a signed-in person and the guest id otherwise — see lib/spokeOrientation.
  // Always recomputes for the given topics (the flip is deterministic, so the
  // same account+topic always produces the same result) and explicitly clears
  // topics that should NOT be flipped, so an orientation seeded from an earlier
  // seed cannot survive as a stale `true`.
  //
  // Hand flips are laid over the result, so re-seeding no longer discards them.
  // Read from the ref, not from state: this callback must keep one identity for
  // the whole session (see the ref's declaration).
  const initRandomInversions = useCallback((topicsArray) => {
    const seed = inversionSeed({
      isLoggedIn: isLoggedInRef.current,
      userId: userIdRef.current,
      guestId: getOrCreateGuestId(),
    });
    const overrides = orientationOverridesRef.current;
    setInvertedSpokesRaw((prev) => seedInversions(seed, topicsArray, prev, overrides));
  }, []);

  // Persist answers to localStorage on every change
  useEffect(() => {
    localStorage.setItem("answers", JSON.stringify(answers));
  }, [answers]);

  // Persist invertedSpokes the same way. This used to live inside the two
  // setter wrappers, which meant the two paths that call setInvertedSpokesRaw
  // directly — the cross-tab subscribe and the authed SWR hydrate — updated
  // React state but never localStorage. A spoke orientation arriving from
  // another tab or subdomain silently reverted on the next reload.
  useEffect(() => {
    localStorage.setItem("invertedSpokes", JSON.stringify(invertedSpokes));
  }, [invertedSpokes]);

  // Cache of the full ev-context object so writes don't need a prior get().
  // Seeded on mount, kept fresh by the subscribe callback below.
  // This lets the write effect call evContext.set() directly (one postMessage
  // round-trip) instead of get().then(set()) (two), which is critical because
  // the user may navigate away before a two-step async chain completes.
  const evContextCacheRef = useRef({});

  // Identify this tab's own writes so the subscribe callback below can
  // recognise a STALE echo of one of them (see publishSeqRef) regardless of
  // content — comparing payload content instead (the previous approach) broke
  // down in two ways: the compared shapes didn't actually match (see git
  // history), and even fixed, only the MOST RECENT write's payload was ever
  // remembered, so any earlier write's echo — and Full Calibration fires a new
  // write on every single answer, so several are routinely in flight at
  // once — fell through and got misapplied as if it were a genuine remote
  // change.
  const tabInstanceIdRef = useRef(null);
  if (tabInstanceIdRef.current == null) {
    tabInstanceIdRef.current =
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : `tab-${Date.now()}-${Math.random()}`;
  }
  // Monotonic counter, one increment per guest write. Tagged onto the
  // published payload as `_seq` (echoed back unchanged by the broker) so an
  // echo can be checked against the HIGHEST seq this tab has sent, not just
  // the most recent one's content.
  const publishSeqRef = useRef(0);

  // Preload the broker iframe immediately so it's ready before any write.
  useEffect(() => {
    evContext.preload();
    evContext.get().then((v) => { evContextCacheRef.current = v || {}; }).catch(() => {});
  }, []);

  // Cross-subdomain shared state: write compass to ev-context broker
  // so essentials/readrank/etc. on other subdomains see the same data.
  // Wait until auth is resolved (authChecking=false) before writing —
  // otherwise stale localStorage state gets written while isLoggedIn is
  // still false but the user is actually logged in.
  //
  // Two paths:
  // - Guest: write top-level `compass` slice. Uses the cached ev-context value
  //   (evContextCacheRef) so we only need one postMessage round-trip instead of
  //   two — this prevents the write from being abandoned if the user navigates
  //   away quickly after a change (e.g., removing a spoke then going to essentials).
  // - Authed (260426-mc5): mirror into the userId-stamped `authed.compass`
  //   slice. API remains source of truth; this is the SWR cache. Excludes
  //   `s` (selectedTopics) per D-01 — only answers/writeIns/invertedSpokes.
  useEffect(() => {
    if (authChecking) return;
    // A lens is a local VIEW overlay, not the user's compass. While one is
    // active, `selectedTopics` holds the lens's topics — and publishing those as
    // `s` tells every other app that the lens IS the user's compass. Essentials
    // then draws the lens in its "custom" mode, the mode that means "my compass".
    //
    // Compass already refuses to persist a lens as selected_topic_ids on the
    // server (see the sync effect below); this applies the same rule one layer
    // out. Other apps keep their own lens selection and do not want ours.
    //
    // `activeLensKey` is the FACT. This used to be inferred from the topic set,
    // which cannot survive user lenses — see the state declaration above.
    const lensActive = !!activeLensKey;
    const ownCompass = compassToPublish({
      activeLensKey,
      selectedTopics,
      preLensTopics: lensActive
        ? safeParse(localStorage.getItem("preLensTopics"), null)
        : null,
    });

    // Answers cover the user's compass AND any active lens, so a lens the user
    // just calibrated here still renders in another app that chose that lens
    // independently. Still capped — this is a projection, not the full answer
    // set — but the scope is now "what a consumer could plausibly draw".
    const answerScope = lensActive
      ? [...new Set([...ownCompass, ...selectedTopics])]
      : selectedTopics;
    // `n` rides along so a consumer can tell a SCOPED payload from a TRUNCATED
    // one. Publishing fewer answers than the user has is normal; the cap
    // silently discarding topics that were in scope is not, and until now
    // nothing downstream could tell the two apart.
    const { a: evAnswers, n: scopedAnswerCount } = buildSharedAnswers({
      answerScope, topics, answers, cap: MAX_SHARED_ANSWERS,
    });
    if (isLoggedIn) {
      if (!userId) return;
      evContext.setAuthedSlice(userId, {
        compass: { a: evAnswers, n: scopedAnswerCount, i: invertedSpokes, w: writeIns },
      }).catch(() => {});
      return;
    }
    const seq = ++publishSeqRef.current;
    const compass = {
      a: evAnswers, n: scopedAnswerCount, s: ownCompass, i: invertedSpokes, w: writeIns,
      _origin: tabInstanceIdRef.current, _seq: seq,
      ...(clearedAt > 0 ? { clearedAt } : {}),
    };
    const next = { ...evContextCacheRef.current, compass };
    evContextCacheRef.current = next;
    evContext.set(next).catch(() => {});
  }, [authChecking, isLoggedIn, userId, answers, selectedTopics, invertedSpokes, writeIns, topics, clearedAt, activeLensKey]);

  // Authed SWR hydrate (260426-mc5): when we learn the userId, read the
  // authed slice and seed local state. The /compass/answers fetch elsewhere
  // will still run and replace this silently. Idempotent React state updates
  // make a stale cache hit safe — API always wins on conflict.
  const authedHydratedRef = useRef(false);
  useEffect(() => {
    if (!isLoggedIn || !userId) return;
    if (authedHydratedRef.current) return;
    authedHydratedRef.current = true;
    evContext.getAuthedSlice(userId).then((slice) => {
      const c = slice && slice.compass;
      if (!c || typeof c !== 'object') return;
      // Only hydrate from cache when local state is empty — if localStorage already
      // has answers (e.g. after a Restore Stances flow), the cache may be stale
      // (the pre-reload setAuthedSlice write races with the reload and often loses).
      // The write effect will push the correct local data to ev-context momentarily.
      if (c.a && typeof c.a === 'object' && Object.keys(answersRef.current).length === 0) setAnswers(c.a);
      // Orientation is NOT hydrated from the cache any more. It is a pure
      // function of the account (see the re-seed effect below), so a cached
      // map can only ever be a worse answer than the one we can compute —
      // and the cache is per-browser, so hydrating it is how one browser's
      // guest session used to decide an account's orientation.
      if (c.w && typeof c.w === 'object' && Object.keys(writeInsRef.current).length === 0) setWriteIns(c.w);
    }).catch(() => {});
  }, [isLoggedIn, userId]);

  // Re-seed spoke orientation from the ACCOUNT once we know who this is.
  //
  // Without this the seed change is cosmetic: localStorage still holds the map
  // a guest session on this browser produced — a demo, a shared laptop, an
  // older signed-out visit — and the main compass never calls
  // initRandomInversions, so nothing else would ever replace it. It runs once
  // per session and is deterministic, so a reload lands on the same compass.
  //
  // A spoke flipped by hand used to die here: this re-seed, and the one every
  // calibration screen runs, recomputed the map from the coin flip and threw the
  // flip away. It no longer does — hand flips live in `orientationOverrides`,
  // are laid over the seed by initRandomInversions, and are read back from the
  // account below. The flip is stored on its own table, NOT on the answer row:
  // `inform.compass_responses` is unique on (user_id, topic_id, season_id), so
  // anything kept there is re-randomised at the next season rollover.
  //
  // `topics` and not `selectedTopics`: orientation must cover every topic the
  // app can draw. A lens, or a comparison picking topics the official answered,
  // draws spokes the user never selected — and a topic with no entry is drawn
  // upright, so seeding the eight on screen would leave every other spoke the
  // same way round. That is the bias the coin flip exists to prevent. It costs
  // nothing: the flip is a pure function of (userId, topicId) and stores nothing.
  const orientationSeededRef = useRef(false);
  useEffect(() => {
    if (!isLoggedIn || !userId) return;
    if (topics.length === 0) return;
    if (orientationSeededRef.current) return;
    orientationSeededRef.current = true;
    initRandomInversions(topics);
  }, [isLoggedIn, userId, topics, initRandomInversions]);

  // 🔴 THE OVERRIDES BELONG TO ONE COMPASS AND MUST LEAVE WITH IT.
  //
  // Signing out does not reload the page. THERE ARE TWO LOGOUT PATHS AND THEY DO
  // NOT DO THE SAME THING: Layout's own logout clears `invertedSpokes` in state
  // AND in localStorage, so the write effect cannot republish the previous
  // user's orientation into the guest ev-context slice; the cross-app logout
  // poll at the bottom of this file only sets `isLoggedIn` false and leaves the
  // drawn map standing. So do not read "the map is already empty" into anything
  // below — this effect has to hold on the path where it is not.
  //
  // The override map would walk through both regardless: it is not on the
  // context value, so Layout cannot clear it, and the next initRandomInversions
  // (opening Calibration or the Quiz as a guest) would lay the signed-out
  // account's hand flips over the guest seed, persist them and publish them.
  // That is the phase-1 leak reappearing through a new door.
  //
  // Keyed on the compass's OWNER, not on `userId` alone, because neither logout
  // path nulls `userId` — both only set `isLoggedIn` false. One effect covers
  // sign-out, sign-in and an account switch within one page session, and Layout
  // stays untouched.
  //
  // It resets the hydration guard too: without that, a second account signing in
  // on the same page would never read its own stored rows. And it tells the
  // writer to forget what it is holding, so a flip queued behind an in-flight
  // request does not go out after the account that made it has gone.
  const orientationOwner = isLoggedIn && userId ? String(userId) : null;
  const orientationHydratedRef = useRef(false);
  useEffect(() => {
    orientationHydratedRef.current = false;
    orientationOverridesRef.current = {};
    setOrientationOverrides({});
    orientationWriterRef.current.reset();
  }, [orientationOwner]);

  // Read the account's hand flips and lay them over the seeded map. Runs once,
  // and only once topics are loaded, because a stored row names a topic id and
  // the client's orientation map is keyed by short_title.
  //
  // 🔴 A FAILED READ LEAVES THE SEEDED MAP EXACTLY AS IT IS. No retry, no empty
  // map written over anything: with the server unreachable the compass draws
  // from the seed, which is precisely how it drew before this feature existed.
  // The alternative — treating "could not read" as "no flips" and clearing — is
  // how a network blip would silently un-flip every spoke the user had set.
  //
  // 🔴 AND A READ THAT IS STILL IN THE AIR AT SIGN-OUT IS ABANDONED. `userId`
  // and the seed below are captured from the render that started the request.
  // Sign out while it is on the wire — a few hundred ms after load, or any time
  // on a slow link — and the owner reset above fires first, then this `.then`
  // would write the signed-out account's overrides AND a map re-seeded from its
  // user id into what is now a guest session. The persist effect puts that in
  // localStorage and the ev-context effect republishes it into the guest slice:
  // the phase-1 leak, through a door the owner reset cannot see. So the effect
  // keyed on `orientationOwner` cancels its own read, and `cancelled` is
  // re-checked after the `await` as well as before it.
  useEffect(() => {
    if (!isLoggedIn || !userId) return;
    if (topics.length === 0) return;
    if (orientationHydratedRef.current) return;
    orientationHydratedRef.current = true;

    let cancelled = false;
    let settled = false;
    apiFetch('/compass/orientation').then(async (res) => {
      if (cancelled) return;
      if (!res || !res.ok) return;
      const rows = await res.json();
      // Parsing the body is another turn of the loop: the owner can change
      // between the response landing and the JSON being read.
      if (cancelled) return;
      if (!Array.isArray(rows) || rows.length === 0) return;

      // Ids the client cannot name are dropped, not guessed at: a retired topic,
      // or a season this build does not ask. The row stays on the server (a flip
      // is a setting, so a topic that comes back comes back as its owner set it)
      // and simply has nothing to apply to here.
      const shortTitleById = new Map(topics.map((t) => [t.id, t.short_title]));
      const stored = {};
      for (const row of rows) {
        const shortTitle = shortTitleById.get(row && row.topic_id);
        if (!shortTitle) continue;
        stored[shortTitle] = !!row.inverted;
      }
      if (Object.keys(stored).length === 0) return;
      // Anything flipped in this session already went to the server and is the
      // newer fact, so it wins over the row this read started before it.
      const overrides = { ...stored, ...orientationOverridesRef.current };

      const seed = inversionSeed({ isLoggedIn: true, userId, guestId: getOrCreateGuestId() });
      orientationOverridesRef.current = overrides;
      setOrientationOverrides(overrides);
      // Re-seed with the overrides rather than patching the current map: the
      // result is identical to what the seeding effect above produced plus the
      // flips, whichever of the two settled first.
      setInvertedSpokesRaw((prev) => seedInversions(seed, topics, prev, overrides));
    }).catch((err) => {
      // Silent to the USER, not to the log — the same bargain the write side
      // makes (lib/orientationWriter.js). Swallowing everything here would also
      // swallow a TypeError in the mapping above, and the only symptom would be
      // a compass quietly drawn from the seed.
      console.warn('Could not load spoke orientation', err);
    }).finally(() => { settled = true; });

    return () => {
      cancelled = true;
      // Cancelling must not become a way to LOSE a read. This effect also
      // re-runs when `topics` changes identity (an admin edit, a retry), and
      // the guard would stop the re-run fetching again — leaving the account
      // drawn from the bare seed for the rest of the session. So a read
      // abandoned before it settled releases the guard; the re-run reads again,
      // and on sign-out the re-run returns at the top anyway.
      if (!settled) orientationHydratedRef.current = false;
    };
    // `orientationOwner` is what this read belongs to. It is derived from
    // isLoggedIn and userId, which are listed too, so it adds no re-runs — it
    // is named so that a later trim of this list cannot quietly take the
    // sign-out cancellation away with it.
  }, [isLoggedIn, userId, topics, orientationOwner]);

  // API answer hydration: fetch /compass/answers from the server once we know
  // both the user is logged in AND topics have loaded (needed to map topic_id
  // back to short_title). Runs once per session.
  //
  // Server answers FILL GAPS: a topic already answered locally keeps its local
  // value (it is either already synced or a newer edit, and replacing it would
  // flash), while every topic the local state does not have is taken from the
  // server. This is strictly additive, so it cannot lose an answer.
  //
  // It used to skip the fetch entirely whenever localStorage held any answer at
  // all. That broke the main onboarding path: calibrate as a guest, then sign
  // in. A returning user on a new device or browser who answered even one
  // question before signing in never loaded their real compass and was shown a
  // plausible but wrong one, with nothing to indicate anything was missing.
  const apiAnswersHydratedRef = useRef(false);
  useEffect(() => {
    if (!isLoggedIn || !userId) return;
    if (topics.length === 0) return;
    if (apiAnswersHydratedRef.current) return;
    apiAnswersHydratedRef.current = true;

    apiFetch('/compass/answers').then(async (res) => {
      if (!res || !res.ok) return;
      const data = await res.json();
      if (!Array.isArray(data) || data.length === 0) return;

      const topicById = new Map(topics.map((t) => [t.id, t]));
      const hydratedAnswers = {};
      const hydratedWriteIns = {};

      for (const row of data) {
        const topic = topicById.get(row.topic_id);
        if (!topic) continue;
        if (row.value != null) hydratedAnswers[topic.short_title] = row.value;
        if (row.write_in_text) hydratedWriteIns[topic.short_title] = row.write_in_text;
      }

      // Apply as a gap-fill against whatever local state holds right now —
      // including anything another effect populated while the fetch was in
      // flight. Local values win; the server supplies the rest.
      const fillGaps = (prev, incoming) => {
        const next = { ...incoming, ...prev };
        return sameObject(prev, next) ? prev : next;
      };
      if (Object.keys(hydratedAnswers).length > 0) {
        setAnswers((prev) => fillGaps(prev, hydratedAnswers));
      }
      if (Object.keys(hydratedWriteIns).length > 0) {
        setWriteIns((prev) => fillGaps(prev, hydratedWriteIns));
      }
    }).catch(() => {});
  }, [isLoggedIn, userId, topics]);

  // Cross-subdomain live receive: when another tab/subdomain updates the
  // shared compass (e.g. user calibrated on essentials), apply it locally
  // so this tab stays in sync without a refresh. Guest only.
  // Guard on !authChecking: during the auth-check window isLoggedIn=false even
  // for logged-in users, so without this guard the subscription fires with stale
  // guest cache data and corrupts selectedTopics before auth resolves.
  useEffect(() => {
    if (isLoggedIn || authChecking) return;
    const unsub = evContext.subscribe((shared) => {
      // Keep the full-state cache up to date so writes can use it without a get().
      if (shared && typeof shared === 'object') evContextCacheRef.current = shared;
      const c = shared && shared.compass;
      if (!c || typeof c !== 'object') return;
      // An explicit reset elsewhere wins outright, and only a real reset can
      // send this — an unhydrated tab publishes no clearedAt at all, so it can
      // never wipe a populated one. Handled before the echo checks because a
      // clear is not a content diff.
      const incomingCleared = Number(c.clearedAt) || 0;
      if (incomingCleared > clearedAtRef.current) {
        setClearedAt(incomingCleared);
        setAnswers({});
        setWriteIns({});
        setInvertedSpokesRaw({});
        // Same reason as clearCompassEverywhere: a surviving override would put
        // a cleared flip straight back on the next re-seed.
        setOrientationOverrides({});
        orientationOverridesRef.current = {};
        setSelected([]);
        return;
      }

      // Skip a STALE echo of one of OUR OWN writes. The broker re-broadcasts
      // every set() back to the tab that made it, and Full Calibration fires a
      // new write on every single answer, so several are routinely still in
      // flight when one of them echoes back. `_seq` is tagged onto every write
      // this tab sends (see the write effect above) and is monotonic, so an
      // echo carrying an older `_seq` than the highest we've sent describes a
      // superseded version of our own state — real, but obsolete the moment a
      // newer write went out. Applying it anyway reverts local state to the
      // past, and because invertedSpokes/etc. are effect dependencies, THAT
      // revert triggers another publish — a self-sustaining ping-pong that
      // surfaced as the Full Calibration Flip button flickering.
      //
      // This used to be done by comparing the echo's JSON against the last
      // published payload, which was broken two ways: the compared shapes
      // didn't line up (so the check never fired), and even fixed it could
      // only ever remember the MOST RECENT write — useless once multiple
      // writes are in flight, which full calibration guarantees. `_seq` +
      // `_origin` identify every one of our own writes individually, not just
      // the last.
      if (c._origin === tabInstanceIdRef.current && (Number(c._seq) || 0) < publishSeqRef.current) {
        return;
      }
      // `a` carries only the topics in the sender's compass (`s`, capped at 8),
      // so it is a partial view. Treat it as authoritative for the topics it
      // declares and leave every other answer untouched: a plain replace deletes
      // answers the sender never had (#65), while a plain merge can never remove
      // one, so a stance cleared on another subdomain would come straight back.
      if (c.a && typeof c.a === 'object') {
        const scope = new Set(
          (Array.isArray(c.s) ? c.s : [])
            .map((id) => topicsRef.current.find((t) => t.id === id)?.short_title)
            .filter(Boolean)
        );
        setAnswers((prev) => {
          const next = {};
          for (const [key, value] of Object.entries(prev)) {
            if (!scope.has(key)) next[key] = value;
          }
          Object.assign(next, c.a);
          return sameObject(prev, next) ? prev : next;
        });
      }
      // Each of these keeps the previous value when nothing actually changed —
      // a new-but-equal object would re-run the write effect and re-publish.
      if (Array.isArray(c.s)) setSelected((prev) => (sameArray(prev, c.s) ? prev : c.s));
      if (c.i && typeof c.i === 'object') {
        setInvertedSpokesRaw((prev) => (sameObject(prev, c.i) ? prev : c.i));
      }
      if (c.w && typeof c.w === 'object') {
        setWriteIns((prev) => (sameObject(prev, c.w) ? prev : c.w));
      }
    });
    return unsub;
  }, [isLoggedIn, authChecking]);

  // Persist writeIns to localStorage on every change
  useEffect(() => {
    localStorage.setItem("writeIns", JSON.stringify(writeIns));
  }, [writeIns]);

  // Check auth state on mount. The access token lives in memory only (audit
  // F6-04): initAuth() asks the httpOnly session cookie only (a `#access_token=`
  // in the address is stripped, never used: audit F6-05), once, shared with
  // every apiFetch/publicFetch. Then verify
  // with /account/me. Uses publicFetch so a stale/expired token falls back to
  // guest mode instead of redirecting.
  // authChecking stays true until ALL code paths (token-present, SSO success,
  // SSO failure) reach the finally block — prevents flash of "Sign in" UI.
  useEffect(() => {
    (async () => {
      try {
        await initAuth();

        // Auth check (runs after potential SSO token injection)
        if (getToken()) {
          let r = await publicFetch('/account/me');
          // A stale token 401s even when the cookie session is still
          // valid. Try a silent refresh, then re-check; if that can't produce a
          // token (terminal or transient), fall back to guest below. The init
          // path never redirects — it degrades silently.
          let refreshed = null;
          if (r.status === 401) {
            refreshed = await session.refresh();
            if (refreshed.status === 'authenticated') r = await publicFetch('/account/me');
          }
          if (r.status === 401) {
            // Only a definite answer signs out. When the session check itself
            // failed (5xx/network, 'unavailable'), keep the token: the page
            // shows guest for now, and nothing is thrown away.
            if (refreshed?.status !== 'unavailable') clearToken();
          } else if (r.ok) {
            const data = await r.json();
            setIsLoggedIn(true);
            setIsAdmin(!!data.is_admin);
            setUsername(data.display_name || null);
            // Capture userId for authed ev-context slice (260426-mc5).
            // /account/me returns the user's id at top level.
            if (data.id) setUserId(data.id);
            if (data.analytics_id) setAnalyticsId(data.analytics_id);
            // Seed help_seen from DB: if user completed onboarding, don't show /help again
            if (data.completed_onboarding) {
              localStorage.setItem("help_seen", "true");
            }
          }
        }
      } catch {
        // Silent — degrade to guest
      } finally {
        setAuthChecking(false);
      }
    })();
  }, []);

  // Refs for current state — used by the subscribe echo-suppression guard
  // so the callback always compares against the latest values without
  // needing to re-register the subscription on every state change.
  const answersRef = useRef(answers);
  answersRef.current = answers;
  const selectedTopicsRef = useRef(selectedTopics);
  selectedTopicsRef.current = selectedTopics;
  const invertedSpokesRef = useRef(invertedSpokes);
  invertedSpokesRef.current = invertedSpokes;
  const writeInsRef = useRef(writeIns);
  writeInsRef.current = writeIns;
  // The subscribe callback is registered once, so it needs a ref to map the
  // sender's topic ids to short_titles against the current topic list.
  const topicsRef = useRef(topics);
  topicsRef.current = topics;
  const clearedAtRef = useRef(clearedAt);
  clearedAtRef.current = clearedAt;

  // ------------------------------------------------------- hand flips
  //
  // The one door every deliberate flip goes through. Three things have to move
  // together or the flip half-takes: the drawn map, the override that makes it
  // survive the next re-seed, and the account's copy. Call sites that reach for
  // setInvertedSpokes directly get the first only — which is the bug this is.
  //
  // `partialMap` is `{ [short_title]: boolean }` and names ONLY the spokes it
  // means to change. Never the whole orientation map: a write that named every
  // topic would revert a flip another tab made a moment ago on some other spoke.
  //
  // Batched because Stance Max/Min set sixty spokes at once, and sixty requests
  // would be sixty chances to half-apply.
  const setSpokeOrientations = useCallback((partialMap) => {
    const entries = Object.entries(partialMap || {}).map(([k, v]) => [k, !!v]);
    if (entries.length === 0) return;

    setInvertedSpokesRaw((prev) => {
      const next = { ...prev };
      for (const [shortTitle, inverted] of entries) {
        // "Not flipped" is the ABSENCE of the key — a stored `false` would
        // survive a re-seed as a key that looks like an answer and is not.
        if (inverted) next[shortTitle] = true;
        else delete next[shortTitle];
      }
      return sameObject(prev, next) ? prev : next;
    });

    // The override map, unlike the drawn map, keeps `false`: it records what the
    // person said, and "leave this one upright" is a real thing to say about a
    // spoke the seed flips. Written to the ref first because initRandomInversions
    // may run before this render commits.
    const nextOverrides = { ...orientationOverridesRef.current };
    for (const [shortTitle, inverted] of entries) nextOverrides[shortTitle] = inverted;
    orientationOverridesRef.current = nextOverrides;
    setOrientationOverrides(nextOverrides);

    // A guest has no account to store this against, so nothing is sent at all —
    // the flip lives in state and localStorage, and signup carries it up (see
    // compassPromoteWriter).
    if (!isLoggedInRef.current || !userIdRef.current) return;

    const idByShortTitle = new Map(topicsRef.current.map((t) => [t.short_title, t.id]));
    const items = [];
    for (const [shortTitle, inverted] of entries) {
      const topicId = idByShortTitle.get(shortTitle);
      // A spoke the loaded topic list cannot name has no id to store against.
      // It still flipped on screen; there is simply nothing to say to the server.
      if (topicId) items.push({ topicId, inverted });
    }
    if (items.length > 0) orientationWriterRef.current.write(items);
  }, []);

  /** Flip one spoke by hand, and keep it flipped. */
  const toggleSpokeOrientation = useCallback((shortTitle) => {
    if (!shortTitle) return;
    const current = !!invertedSpokesRef.current[shortTitle];
    setSpokeOrientations({ [shortTitle]: !current });
  }, [setSpokeOrientations]);

  // Track whether we've loaded server-side selectedTopics
  const serverLoaded = useRef(false);

  const refreshData = async () => {
    try {
      const okJson = async (path) => {
        const r = await publicFetch(path);
        // Without the status check a JSON error body (`{"error": ...}`) parses
        // fine and lands in state as a non-array, so `topics.map` throws later
        // with no hint of where the bad value came from.
        if (!r.ok) throw new Error(`${path} responded ${r.status}`);
        const body = await r.json();
        if (!Array.isArray(body)) throw new Error(`${path} did not return an array`);
        return body;
      };
      const [topicsRes, catsRes] = await Promise.all([
        okJson('/compass/topics'),
        okJson('/compass/categories'),
      ]);
      setTopics(topicsRes);
      setCategories(catsRes);
      setTopicsLoaded(true);
      // Lenses are non-critical — hydrate from the API but never block topics on them.
      publicFetch('/compass/lenses')
        .then((r) => r.json())
        .then((rows) => {
          if (Array.isArray(rows) && rows.length > 0) setLenses(rows.map(normalizeApiLens));
        })
        .catch(() => { /* keep fallback constants */ });
    } catch {
      // Server unreachable — signal error to consumers
      setTopicsError(true);
    }
  };


  // ------------------------------------------------------------------ user lenses

  const refreshUserLenses = useCallback(async () => {
    if (!isLoggedIn) {
      // localStorage IS the authority for a guest, and reading it cannot fail.
      setUserLenses(readGuestLenses());
      lensSetKnown.current = true;
      setUserLensesLoaded(true);
      return;
    }
    try {
      const res = await apiFetch('/compass/my-lenses');
      // 🔴 A FAILED FETCH IS NOT AN EMPTY SET. This line used to read
      // `res ? await res.json() : []`, and `apiFetch` returns null on a transient
      // failure by design — so one network blip told the client the user had no
      // custom lenses. It then kept that belief (the catch never fired) and the
      // user's next save posted a list missing every lens it had forgotten,
      // which the server honoured as a deletion. Nobody deleted anything, and
      // there is no history table. Measured on prod 2026-11-22: three lenses in,
      // a one-lens PUT, one left.
      //
      // A non-array body is the same failure wearing a 200: an error object from
      // a 500 is not a lens list, and `Array.isArray` used to turn it into [].
      if (!res || !res.ok) {
        throw new Error(`loading lenses failed (${res ? res.status : 'no response'})`);
      }
      const data = await res.json();
      if (!Array.isArray(data)) throw new Error('lens list was not a list');
      setUserLenses(data);
      lensSetKnown.current = true;
    } catch (err) {
      // Custom lenses are additive. Their absence must never break the compass —
      // so this leaves `userLenses` exactly as it was rather than emptying it,
      // and records that what is on screen is no longer known to be the truth.
      lensSetKnown.current = false;
      console.error('[compass] could not load custom lenses:', err);
    } finally {
      // Settled, not succeeded. A ?calibrate=u_... arrival has to know when to
      // stop waiting for a lens that may never arrive; without this it can only
      // guess with a timeout, and a failed fetch would leave it guessing forever.
      setUserLensesLoaded(true);
    }
  }, [isLoggedIn]);

  useEffect(() => {
    if (authChecking) return;
    refreshUserLenses();
  }, [authChecking, isLoggedIn, refreshUserLenses]);

  /**
   * Persist the whole lens set, and destroy exactly the lenses named in
   * `deleteKeys`.
   *
   * Whole-set upsert rather than per-lens CRUD because that is how the client
   * holds them: a guest builds lenses with no server round-trip, and sign-in
   * promotes the collection in one request.
   *
   * 🔴 `deleteKeys` IS NOT OPTIONAL POLISH. The server keeps any lens this body
   * does not mention — it used to delete them, which is how a client that had
   * lost track of the set destroyed lenses nobody asked it to. So the one place
   * in the app that means to delete a lens says so here, and every other caller
   * leaves this empty and cannot destroy anything.
   */
  const saveUserLenses = useCallback(async (next, { deleteKeys = [] } = {}) => {
    setUserLenses(next);                       // optimistic — the user just acted
    if (!isLoggedIn) { writeGuestLenses(next); return; }

    // 🔴 DO NOT WRITE A SET YOU DO NOT KNOW. If the last read failed, `next` was
    // computed from a list that may be missing lenses this account holds, and
    // sending it is how they used to be destroyed. Try once to find out; if that
    // still fails, refuse — the user keeps what they just did on screen, and the
    // account keeps what it has.
    if (!lensSetKnown.current) {
      await refreshUserLenses();
      if (!lensSetKnown.current) {
        throw new Error('lens set unknown — refusing to save over it');
      }
    }

    const res = await apiFetch('/compass/my-lenses', {
      method: 'PUT',
      body: JSON.stringify(toPutPayload(next, deleteKeys)),
    });

    if (res && res.status === 409) {
      // The server is holding lenses this body would have destroyed without
      // naming them. Our picture of the account is stale, so throw the picture
      // away and re-read rather than retrying the same claim.
      const body = await res.json().catch(() => ({}));
      if (body.code === 'LENS_DELETE_NOT_ACKNOWLEDGED') {
        lensSetKnown.current = false;
        await refreshUserLenses();
        throw new Error(
          `server holds lenses this save did not account for: ${(body.unacknowledged_keys || []).join(', ')}`
        );
      }
    }
    if (res && res.status === 422) {
      // Should be unreachable: topic ids come from the loaded topic set. If it
      // happens the client holds an id the server has never heard of, which is
      // worth saying loudly rather than showing a generic failure.
      const body = await res.json().catch(() => ({}));
      console.error('[compass] server rejected lens topics:', body.code, body.invalid_ids);
    }
    if (!res || !res.ok) {
      // Keep the local state. Never drop a lens the user just made because one
      // request failed; the next save retries the whole set.
      throw new Error(`saving lenses failed (${res ? res.status : 'no response'})`);
    }
    const saved = await res.json();
    // A 200 from the PUT is the server telling us the set it now holds, which
    // makes it known again even if the read before it had failed.
    if (Array.isArray(saved)) { setUserLenses(saved); lensSetKnown.current = true; }
  }, [isLoggedIn, refreshUserLenses]);

  // Guest -> signed-in: fold whatever this browser holds into the account, once.
  const promotedRef = useRef(false);
  useEffect(() => {
    if (authChecking || !isLoggedIn || promotedRef.current) return;
    const local = readGuestLenses();
    if (local.length === 0) { promotedRef.current = true; return; }
    promotedRef.current = true;

    (async () => {
      try {
        const res = await apiFetch('/compass/my-lenses');
        // 🔴 THE SAME BLANKING BUG, AND THIS COPY WAS THE DANGEROUS ONE. It did
        // `res ? await res.json() : []` too — but this path PUTs on its own,
        // with no user action at all. A browser holding guest lenses signs in,
        // this one GET blips, the merge is seeded with [] instead of the
        // account's real set, and the PUT that follows replaces the account with
        // just the guest's copies. Reading nothing must abort the promotion, not
        // proceed with nothing: the local copy is kept and a later load retries.
        if (!res || !res.ok) {
          throw new Error(`could not read the account's lenses (${res ? res.status : 'no response'})`);
        }
        const server = await res.json();
        if (!Array.isArray(server)) throw new Error('lens list was not a list');
        let merged = mergeLensSets(server, local);

        // A merge is a superset of both sides, so promotion never deletes — and
        // with no delete_keys it now cannot, whatever it believes it read.
        let put = await apiFetch('/compass/my-lenses', {
          method: 'PUT', body: JSON.stringify(toPutPayload(merged)),
        });

        if (put && put.status === 409) {
          // Another account already holds one of these randomly generated keys.
          // Regenerate exactly those and retry ONCE — never loop.
          const body = await put.json().catch(() => ({}));
          merged = regenerateConflictingKeys(merged, body.conflicting_keys);
          put = await apiFetch('/compass/my-lenses', {
            method: 'PUT', body: JSON.stringify(toPutPayload(merged)),
          });
        }
        if (!put || !put.ok) throw new Error(`promotion failed (${put ? put.status : 'no response'})`);

        const saved = await put.json();
        if (Array.isArray(saved)) { setUserLenses(saved); lensSetKnown.current = true; }
        // Only now. Clearing local state that was not confirmed written is how
        // you lose a user's work to one bad response.
        clearGuestLenses();
      } catch (err) {
        console.error('[compass] lens promotion failed; keeping the local copy:', err);
        promotedRef.current = false;           // let a later load try again
      }
    })();
  }, [authChecking, isLoggedIn]);

  const retryLoadTopics = () => {
    setTopicsError(false);
    refreshData();
  };

  // Fetch selected topics from server (called after login, not on mount for guests)
  const refreshSelectedTopics = async () => {
    await initAuth(); // the token is restored asynchronously (audit F6-04)
    if (!getToken()) {
      serverLoaded.current = true;
      return;
    }
    try {
      const res = await apiFetch('/compass/selected-topics');
      if (res && res.ok) {
        const ids = await res.json();
        if (Array.isArray(ids) && ids.length > 0) {
          const capped = ids.slice(0, 8);
          setSelected(capped);
          localStorage.setItem("selectedTopics", JSON.stringify(capped));
        }
      }
    } catch {
      // Offline or token expired — keep localStorage value
    }
    serverLoaded.current = true;
  };

  // On mount: fetch topics/categories; only restore selectedTopics from server if logged in
  useEffect(() => {
    const init = async () => {
      await refreshData();
      setCatLoaded(true);
      await refreshSelectedTopics();
    };
    init().catch(() => {});
  }, []);

  // Filter out stale topic IDs (admin-deleted topics) from selectedTopics
  useEffect(() => {
    if (topics.length === 0) return;
    setSelected((prev) => {
      const validIds = new Set(topics.map((t) => t.id));
      const filtered = prev.filter((id) => validIds.has(id));
      if (filtered.length !== prev.length) {
        // Some topics were removed — update localStorage
        localStorage.setItem("selectedTopics", JSON.stringify(filtered));
        // If count drops below 3, re-trigger calibration
        if (filtered.length < 3) {
          localStorage.removeItem("calibration_completed");
        }
        return filtered;
      }
      return prev;
    });
  }, [topics]);

  // Sync selectedTopics to localStorage + server when it changes
  const syncTimer = useRef(null);
  useEffect(() => {
    localStorage.setItem("selectedTopics", JSON.stringify(selectedTopics));

    // A lens is a VIEW overlay, not the user's chosen compass. Never persist a
    // lens set as selected_topic_ids — doing so clobbers the user's real compass
    // on the server and makes consumers (e.g. essentials) unable to distinguish
    // "my compass" from "the lens". The lens still renders locally; we just leave
    // the server's saved compass untouched while it's active.
    //
    // Reads the explicit key rather than inferring from the topic set. Under the
    // old inference, a user whose compass happened to match a lens stopped having
    // their compass saved at all — silently, and permanently. The rule is a pure
    // function so it can be tested directly; see lib/compassSync.test.js.
    if (!shouldSyncCompass({
      serverLoaded: serverLoaded.current,
      isLoggedIn,
      activeLensKey,
    })) return;

    // Debounce server sync to avoid rapid calls during topic toggling
    clearTimeout(syncTimer.current);
    syncTimer.current = setTimeout(() => {
      apiFetch('/compass/selected-topics', {
        method: "PUT",
        body: JSON.stringify({ topic_ids: selectedTopics }),
      }).catch(() => {});
    }, 500);
  }, [selectedTopics, isLoggedIn, activeLensKey]);

  // Cross-app logout sync — detect ev_session cookie cleared by another app
  useEffect(() => {
    if (!isLoggedIn) return;

    const poll = async () => {
      if (document.visibilityState !== 'visible') return;
      // Also keeps the short-lived in-memory access token fresh from the
      // rotating cookie, so authed calls don't have to bounce through a 401.
      const result = await session.refresh();
      if (result.status === 'signed_out') {
        // Terminal: the shared session ended (logout elsewhere, or the refresh
        // token expired). The holder has already dropped the token. A transient
        // 5xx/network failure is 'unavailable' — ignored, session kept
        // (ev-accounts B5).
        setIsLoggedIn(false);
        setUsername(null);
      }
    };

    const id = setInterval(poll, 60_000);
    return () => clearInterval(id);
  }, [isLoggedIn]);

  return (
    <CompassContext.Provider
      value={{
        topics,
        setTopics,
        categories,
        setCategories,
        selectedTopics,
        setSelectedTopics: setSelected,
        lenses,
        activeLensKey,
        setActiveLensKey,
        userLenses,
        saveUserLenses,
        refreshUserLenses,
        answers,
        setAnswers,
        writeIns,
        setWriteIns,
        compareAnswers,
        setCompareAnswers,
        invertedSpokes,
        setInvertedSpokes,
        // Every DELIBERATE flip goes through these two, never setInvertedSpokes:
        // only these make the flip outlive the next re-seed and reach the
        // account. setInvertedSpokes is for the local-only cases — pruning the
        // orientation of topics that left the compass.
        toggleSpokeOrientation,
        setSpokeOrientations,
        initRandomInversions,
        clearCompassEverywhere,
        showPrevAnswers,
        setShowPrevAnswers,
        refreshData,
        refreshSelectedTopics,
        catLoaded,
        topicsLoaded,
        userLensesLoaded,
        topicsError,
        retryLoadTopics,
        isLoggedIn,
        setIsLoggedIn,
        isAdmin,
        username,
        setUsername,
        userId,
        analyticsId,
        setUserId,
        authChecking,
        compassVersion,
        setCompassVersion,
      }}
    >
      {children}
    </CompassContext.Provider>
  );
}

export const useCompass = () => useContext(CompassContext);

/**
 * Serialize current guest compass state into a URL fragment string.
 * Returns "#compass=BASE64" or "" if no answers exist.
 */
export function serializeCompassFragment() {
  try {
    const answers = JSON.parse(localStorage.getItem("answers") || "{}");
    const selectedTopics = JSON.parse(localStorage.getItem("selectedTopics") || "[]");
    const invertedSpokes = JSON.parse(localStorage.getItem("invertedSpokes") || "{}");
    if (Object.keys(answers).length === 0) return "";
    const payload = { a: answers, s: selectedTopics, i: invertedSpokes };
    return "#compass=" + btoa(JSON.stringify(payload));
  } catch {
    return "";
  }
}
