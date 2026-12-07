# Spoke orientation, phase 2: a hand flip is a setting

**Date:** 2026-12-06
**Repos:** EV-CompassV2 (client), EV-Accounts (API + migration), essentials-transition (second client)
**Status:** design, awaiting approval

## Intent and why

Half the spokes on a compass are drawn inverted — ring 5 nearest the centre — chosen by a
deterministic coin flip. That is deliberate and purely visual: a compass drawn all one way round
is a compass that takes a political side. Clicking a spoke label flips it by hand.

Today that hand flip does not survive a reload. `CompassContext` re-seeds the whole orientation
map from `shouldFlip(userId, topicId)` once per session, and four other paths (Quiz, Full
Calibration, the calibration overlay, the overlay's topic-pick step) re-seed again whenever they
run. The flip is real until the next load, then gone.

Phase 1 (CompassV2 #176, essentials #292, both live 2026-12-07) fixed a different thing: the
orientation *seed* was a per-browser guest id, so one account looked different in every browser
and a guest demo re-oriented the owner's compass. That is fixed. This is the follow-up it named.

**The ruling this design rests on:** a hand flip is a *setting* — how this person wants their
compass drawn from here on — not an arrangement of the current answer. So it gets its own
record, outliving any one season's answers.

## Goals

- A spoke flipped by hand stays flipped: across reloads, across devices, across browsers, and
  across a season rollover.
- Shipping it changes nobody's compass on day one. Every existing account keeps the exact
  orientation it has now.
- A re-seed (calibration, Quiz, Full Calibration, sign-in) never undoes a stored flip.
- A lens showing 8 spokes never disturbs the orientation of the other thirty-odd.
- Compass and Essentials draw the same account's compass the same way round, with no broker
  cache involved.

## Non-goals

- A signed-out flip reaching the server. Guests stay in `localStorage`; their orientation is
  written to the server only at the moment they sign up (see "Promotion and Restore").
- Removing or changing `inform.compass_responses.inverted`. It stays exactly as it is: dead data
  nothing reads. Dropping it is a separate cleanup.
- Sharing or showing anyone else's orientation. Orientation is per account, read by its owner.
- Analytics on flips.
- Keyboard access to the flip affordance (it is pointer-only; that is an `ev-ui` change, still
  open from #177).

## Anti-goals — this has failed even if it works

- **Everyone's compass drawn the same way round.** The random inversion exists to stop any
  direction on the chart reading as left or right. A backfill that writes a uniform value, or a
  bug that makes stored orientation fall back to "not inverted", re-introduces exactly the bias
  the feature prevents. No mass write to existing rows, ever.
- **A forged audit entry.** `inform.compass_change_history` is a full audit log of answer
  changes. Nothing in this work may write to it.
- **A flip made in one tab reverted by another.** Phase 1 and essentials #292 were both that bug
  class. Writes here name the topics they touch and no others.

## Constraints found in the code

1. `postAnswerSchema` (`EV-Accounts backend/src/routes/compass.ts:80`) declares
   `inverted: z.boolean().optional().default(false)`, and `upsert_compass_answer` sets
   `inverted = EXCLUDED.inverted` on conflict. Every ordinary answer write therefore stomps that
   column to `false`. All 462 rows in prod read `false`. The column cannot be made to mean
   anything without changing both — which is why orientation is not stored there.
2. `upsert_compass_answer` **always** inserts a `compass_change_history` row. So "re-POST the
   unchanged answer to save a flip" would forge an audit entry with `old_value = new_value`.
   Orientation needs its own write path.
3. `inform.compass_responses` is unique on `(user_id, topic_id, season_id)`. Anything stored on
   an answer row is re-randomised when the next season's answers are written. The orientation
   record is season-less by design.
4. The client's orientation map is keyed by `short_title`; the API speaks `topic_id`. Translation
   needs `topics` loaded, so hydration waits on it, exactly as the answer hydration does.
5. `seedInversions()` *deletes* topics that should not be flipped rather than leaving them alone
   (so a stale `true` from an old seed cannot survive). Any stored override must therefore be
   applied *after* seeding, not merged into `prev`.
6. Flipping is only reachable on an answered spoke: in `ev-ui`'s chart, a click on an unanswered
   spoke's hitbox calls `onReplaceTopic`, not `onToggleInversion`.

## Approaches considered

**A — per-topic override rows (chosen).** A new table holds one row per spoke the owner flipped
by hand. No row means the seed decides. The client lays stored rows over the seeded map per
topic.
*Why it won:* nothing to backfill, so day one changes no existing compass; writes name only the
topics they touch, so no cross-tab revert; season-less, so flips outlive a rollover.
*Cost:* a table and two routes.

**B — one JSONB record per user**, the whole orientation map written whole.
*Rejected:* every flip rewrites the entire map, and a stale tab pushing its copy back would
revert flips made elsewhere — the exact bug class of #176 and essentials #292.

**C — materialise the full seeded map** as rows at first sign-in, retiring `shouldFlip`.
*Rejected:* needs a real backfill across prod, ~40 rows per account, and the seed still has to
exist for topics added later. It buys only protection against a hash change nobody is planning.

**D — the `inverted` column on the answer row.** Rejected by the ruling above and by constraints
1–3.

### Refinement to A, decided while writing this up

The write endpoint takes a small **array** of `{topic_id, inverted}` rather than a single topic,
so the overlay's "Stance Max" / "Stance Min" buttons — which flip every picked spoke at once —
land in one request instead of forty. It still writes only the topics it was given, so it keeps
A's no-revert property.

## Decisions taken

- **A stored row wins absolutely.** It stores `inverted` as a true/false value, not "flipped
  relative to the seed". Flipping a spoke back to the way the seed had it stores `false` and
  keeps the row; there is no delete-on-match special case.
- **Promotion preserves what is on screen** (ruled 2026-12-07) — see "Promotion and Restore"
  below. Either way the answer POST stops sending `inverted`; the column itself stays.
- **Essentials is in scope** (ruled 2026-12-07) — see "Essentials" below.
- **One write path in the client.** A new `toggleSpokeOrientation(shortTitle)` on the compass
  context updates state, records the override, and (when signed in) writes through. All five
  current `onToggleInversion` call sites and both Stance Max/Min handlers go through it, instead
  of each calling `setInvertedSpokes` with its own inline updater.
- **Overrides survive every re-seed.** They live in their own state on the context, applied after
  `seedInversions()`, so `initRandomInversions()` — called by Quiz, Full Calibration and the
  calibration overlay — cannot undo one.
- **Reset clears them, server-side.** The clear happens inside the backend's reset path, beside
  the answers delete, not as an extra call from `Layout.jsx`. Reset Compass is admin-only today
  and the same handler serves the admin `?full=true` path; putting the clear on the server means
  every reset path clears orientation and no future caller has to remember. *(My call.)*
- **A stored flip outlives the topic leaving the compass.** `handleFinish` and
  `handleExitDuringAnswer` prune the orientation of topics left unanswered; that prune stays
  local and no row is deleted, so a topic that returns to the compass comes back flipped the way
  its owner last set it. That follows from the ruling that a flip is a setting, and it is why
  there is no per-topic DELETE route. *(My call.)*
- **A failed write is silent to the user, not to the console.** The flip is optimistic: state and
  `localStorage` update immediately, the request does not block, and a failure means the flip
  reverts on the next load. No toast. It does `console.warn`, because the batch paths can carry
  sixty spokes at once and a silent total loss is the one failure nobody would report. *(My
  call.)*
- **A failed read leaves the seeded compass alone.** If `GET /compass/orientation` fails the
  compass draws from the seed, exactly as it does today — no retry loop, no empty map written
  over anything. *(My call.)*
- **Repeat flips of one spoke are coalesced.** The client keeps the latest intended value per
  topic and sends it once the in-flight write for that topic settles, so two quick flips cannot
  land out of order and leave the server holding the older value. *(My call.)*
- **Nothing visible changes**, so there is no before/after design artifact for this one — the
  chart draws exactly what it drew before, it just still draws it that way tomorrow.

## The shape

### Database (EV-Accounts, `backend/migrations/CC_xxxx_compass_spoke_orientation.sql`)

```
inform.compass_spoke_orientation
  owner_id    uuid not null references public.users(id) on delete cascade
  topic_id    uuid not null
  inverted    boolean not null
  created_at  timestamptz not null default now()
  updated_at  timestamptz not null default now()
  unique (owner_id, topic_id)
  index on (owner_id)
```

- **No season column.** That is the point of the table; see constraint 3.
- **No FK on `topic_id`**, matching `inform.compass_user_lenses` (migration 1849): a retired
  topic's orientation row is harmless, and a cascade here would delete rows for a reason that has
  nothing to do with orientation. Existence is checked at write time in the route.
- **RLS enabled, no policies, no grants** — same as `compass_user_lenses` and
  `compass_lenses`. The table is unreachable from PostgREST by design; the only path in is the
  backend's service-role pool, where owner scoping is the route's `owner_id` predicate.
- Additive and idempotent (`create table if not exists`, guarded constraint adds), like 1849.
- **Take the next free `CC_` number at the time of writing**, after `git fetch --all`, and say
  out loud which number was free and what the highest existing one was. `CC_0600` was the highest
  on `origin/master` when this was written; do not trust that figure, check it.
  `backend/scripts/check-migration-numbers.test.ts` guards this.

### API (EV-Accounts, `backend/src/routes/compass.ts` + a small service module)

- `GET /compass/orientation` → `[{ topic_id, inverted }]` for the caller. Signed out: `200 null`,
  following the precedent of `POST /compass/answers`.
- `PUT /compass/orientation` with `{ items: [{ topic_id, inverted }] }` — zod-validated, uuid +
  boolean, `max(100)` on the array (the ceiling `batchAnswersSchema` uses), and the client chunks
  at 100. **Not 50:** full calibration sets `pickedTopics` to every topic, Season 2 asks 60, and
  Stance Max/Min writes that whole list — a 50 cap would 422 and, with a silent write path, drop
  all sixty flips without a trace. Upserts on `(owner_id, topic_id)`. Writes nothing for topics
  not named. Signed out: `200 null`.
- No delete route. The clear happens inside the backend's existing reset path (the handler that
  serves `DELETE /compass/answers/me`, including its admin `?full=true` branch), so every reset
  clears orientation without a second call from the client.
- Topic existence validated against `inform.compass_topics_promoted`, the same set
  `upsert_compass_answer` validates against, so orientation cannot be stored for a topic the open
  season does not ask. An unknown topic id is skipped rather than failing the whole request — a
  retired topic in a stale client map must not block the flips beside it.
- Service layer alongside `compassUserLensService.ts`, tested the way
  `compassService.test.ts` is.

### Client (EV-CompassV2)

- `src/lib/spokeOrientation.js` — `seedInversions(seed, topicsArray, prev, overrides)` gains the
  fourth argument and applies it last, per constraint 5. Unit tests for: an override survives a
  re-seed that would have deleted it; an override survives a re-seed that would have set it; a
  topic outside `topicsArray` is untouched.
- `src/components/CompassContext.jsx`
  - new `orientationOverrides` state + ref, keyed by `short_title`;
  - hydration effect: `GET /compass/orientation` once, gated on `isLoggedIn && userId &&
    topics.length > 0`, mapped `topic_id → short_title` through `topics`, applied over the
    current map;
  - `initRandomInversions()` passes `orientationOverridesRef.current` into `seedInversions`;
  - `toggleSpokeOrientation(shortTitle)` exported on the context value;
  - `clearCompassEverywhere()` clears the overrides too.
- Call sites that switch to `toggleSpokeOrientation`: `CalibrationOverlay.jsx:2519` and `:2671`,
  `CombinedPage.jsx:2088` and `:2167`, `Quiz.jsx:551`, **and `FullCalibration.jsx:589`**
  (`handleFlip`, wired to the Flip button at `:1150`) — a sixth hand-flip path that writes
  `setInvertedSpokes` directly rather than through `onToggleInversion`. Miss it and the whole
  Full Calibration screen silently fails the goal. Plus `handleStanceMax`/`handleStanceMin`
  (`CalibrationOverlay.jsx:1445`, `:1464`), writing their batch in one `PUT`.
- `Layout.jsx` Reset Compass: no client change; the clear happens server-side (see Decisions).

### Promotion and Restore

A guest's orientation map is **seed plus flips, indistinguishable** — and because
`seedInversions()` deletes rather than stores `false`, it holds only the `true` entries. So
"carry the guest's flips up" has no literal reading. **Ruling: preserve what is on screen.**

At promotion (`CombinedPage.jsx` `compassPromoteWriter`, ~line 346), after the answers are
written: for each answered topic, compare the orientation the guest is looking at against
`shouldFlip(newUserId, topicId)` — the seed the account will now be drawn with — and `PUT` a row
only where the two differ. Roughly half the answered topics get a row; the compass looks
identical through signup.

Why this does not trip the "everyone drawn the same way round" anti-goal: the rows are derived
per account from a map that is already an even mix, so the distribution stays even. It is the
account's own guest session, not a stranger's demo, and it happens once at account creation —
not on every sign-in from every browser, which is what phase 1 fixed.

The same rule applies verbatim to Restore Stances (`Layout.jsx:87`, `:209`), whose snapshot is
the identical seed-plus-flips shape: write the diff against the account seed in one `PUT`
alongside the answer re-POSTs it already does, or the restored orientation reverts on the next
load.

### Essentials (essentials-transition)

Essentials draws the same compass but **has no seed of its own**: it takes `invertedSpokes`
wholesale from the ev-context broker slice CompassV2 publishes (`src/contexts/CompassContext.jsx`
around `:224`, `:270` via `carryInversion()`, and `:534`). Two consequences:

- A flip would be durable in Compass and only accidentally honoured here, whenever the broker
  cache happened to be fresh.
- Already true today, and worth fixing while we are here: an authed Essentials user whose browser
  has no broker data — a new device, cache cleared — gets `{}` and sees every spoke drawn the
  same way round. That is the bias the inversion exists to prevent.

So Essentials gets both halves: the seed and the overrides.

- Port `spokeOrientation.js` into `essentials-transition` as an **exact copy** (`shouldFlip`,
  `inversionSeed`, `seedInversions`), seeded from the same user id, so both apps compute the same
  orientation from nothing.
- Hydrate `GET /compass/orientation` for the authed user and lay it over the seeded map, exactly
  as CompassV2 does. The broker slice stops being the source of orientation and becomes what it
  should have been: a cache.
- **Not shared through `@empoweredvote/ev-ui`.** A change to the hash in a published package
  would re-orient every compass on the next version bump, and the two apps would move at
  different times — the guarantee here is that they agree, so they must change together or not at
  all. The duplication is protected instead by a frozen-vector test (below).

Essentials does not write orientation: flipping is a Compass affordance. If that changes later,
the `PUT` is already there.

### Tests

- Client: the `spokeOrientation` unit tests above; a `CompassContext` test that a stored override
  survives both the sign-in re-seed and a subsequent `initRandomInversions`; a test that one
  flip writes through exactly once and names only its own topic.
- Client: a promotion test that the compass drawn before signup is drawn the same way after.
- Backend: service tests for upsert-and-read, unknown-topic skipping, and owner scoping (one
  account cannot read or write another's rows). A 60-item `PUT` must succeed.
- **Frozen-vector test in both client repos.** The same table of `(seed, topicId) → bool`
  pairs, asserted against each copy of `shouldFlip`. This is what keeps the duplicated module
  honest: if either copy drifts, that repo's test fails rather than everyone's compass quietly
  re-orienting in one app and not the other.
- The repo's smoke suite is the sync check — run it with `--only` while iterating, in full at
  the gate. Chrome profiles are expensive on this machine.

## Left to the builder

- Whether the orientation service gets its own file or joins `compassService.ts`.
- Exact zod schema wording and error codes, following the existing routes in `compass.ts`.
- Whether the client hydration effect merges into the existing answer-hydration effect or stands
  alone (it has the same gate; standing alone is probably clearer).
- Naming of the context method and the override state.
- Whether `PUT` returns the written rows or `204`.
