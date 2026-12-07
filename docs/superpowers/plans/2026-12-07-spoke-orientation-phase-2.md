# Spoke Orientation Phase 2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A spoke flipped by hand stays flipped — across reloads, devices, browsers, season rollovers, and both apps that draw the compass.

**Architecture:** Orientation moves out of the dead `inform.compass_responses.inverted` column and into a new season-less table, `inform.compass_spoke_orientation`, holding one row per spoke its owner flipped by hand. No row means the deterministic seed (`shouldFlip(userId, topicId)`) decides, so nothing is backfilled and no existing compass changes. Both clients compute the seed locally and lay the stored rows over it per topic.

**Tech Stack:** Express + zod + `pg` pool (EV-Accounts), React 18 + Vite + Vitest (EV-CompassV2, essentials-transition), Supabase Postgres.

**Spec:** `docs/superpowers/specs/2026-12-06-spoke-orientation-phase-2-design.md` (in EV-CompassV2)

## Global Constraints

- **Execution:** subagent-driven (chosen 2026-12-07) — a fresh subagent per task, a fresh reviewer between tasks, one whole-branch review at the end.
- Three repos, three branches, three PRs. `git fetch --all` first in each.
  - `C:\EV-CompassV2` — branch from **local `main`**, not `origin/main`. Local main carries this plan and its spec in three unpushed commits (`377d700`, `76857c6`, `41ace57`); branching from `origin/main` deletes both files out of the working tree. They ride along in this repo's PR.
  - `C:\EV-Accounts` — from `origin/master`.
  - `C:\essentials-transition` — from `origin/main`.
- **Migration number:** take the next free `CC_` number after fetching, and say out loud in the PR which number was free and what the highest existing one was. `CC_0600` was the highest on `origin/master` when the spec was written — do not trust that figure. `npm run check:migrations` must pass.
- **Nothing in this work may write to `inform.compass_change_history`.** It is a full audit log of answer changes; an orientation write is not an answer change.
- **No mass UPDATE of existing rows, ever.** A uniform orientation re-introduces the left/right bias the random inversion exists to prevent.
- **`inform.compass_responses.inverted` is not touched** — not dropped, not re-typed, not backfilled. Clients stop sending it; the column stays.
- Every SQL statement in the new service carries `WHERE owner_id = $1`. That predicate is the enforcement; RLS is not (`ev_api` bypasses it).
- **Always seed from the FULL topic list, never from the displayed subset.** `seedInversions` only computes entries for the topics it is handed, so seeding from the selected 8 (or from a lens, or from a comparison's best-match subset) and then drawing a wider set leaves the extras upright — every one of them the same way round, which is the bias this mechanism exists to prevent. Orientation is a pure function of `(userId, topicId)`, so covering all ~60 costs nothing and stores nothing.
- `shouldFlip` and `inversionSeed` must stay byte-identical across EV-CompassV2 and essentials-transition. The frozen-vector tests (Tasks 4 and 9) use the **same table of values** in both repos.
- Batch cap is **100** items per `PUT`, client chunks at 100. Not 50: Season 2 asks 60 questions and Stance Max writes all of them.
- Smoke runs are expensive on this machine (~208MB per Chrome profile, disk ~96% full). Iterate with `--only`; run the full suite once at the gate.
- Commits end with `Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>`; PR bodies end with `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.

## Review Focus

1. **The orientation read fails** (offline, 500, empty array) — the compass draws from the seed exactly as it does today, and no empty map is written over anything. *Test in Task 6.*
2. **A stored row names a topic this season does not ask** (retired, or a stale client map) — the client ignores it without crashing; the server skips it and still writes the valid items beside it. *Tests in Tasks 2 and 6.*
3. **Two quick flips of the same spoke** — the server ends holding the value the user last chose, not whichever request happened to land second. *Test in Task 5.*
4. **A 60-item batch** (Stance Max in full calibration, Season 2) — `200`, not a `422` that silently drops every flip. *Test in Task 3.*
5. **A signed-out flip** — stays in `localStorage` and makes no network call at all. *Test in Task 6.*
6. **A spoke drawn that the user never selected** — a lens topic, or a comparison topic chosen because the official answered it. It is oriented from the seed like any other, identically in both apps, and never defaults upright. *Tests in Tasks 6 and 10.*

---

## Task 1: The table

**Repo:** EV-Accounts

**Files:**
- Create: `backend/migrations/CC_<next>_compass_spoke_orientation.sql`

**Interfaces:**
- Produces: `inform.compass_spoke_orientation (owner_id uuid, topic_id uuid, inverted boolean, created_at timestamptz, updated_at timestamptz)`, unique on `(owner_id, topic_id)`.

- [ ] **Step 1: Find the next free migration number**

Run: `cd /c/EV-Accounts && git fetch --all && git ls-tree -r --name-only origin/master | grep -oE "CC_[0-9]{4}" | sort -u | tail -3`
Record the highest and the number you take.

- [ ] **Step 2: Write the migration**

Modelled on `backend/migrations/1849_compass_user_lenses.sql`. Additive and idempotent (`create table if not exists`, guarded constraint adds).

```sql
create table if not exists inform.compass_spoke_orientation (
  owner_id   uuid        not null references public.users(id) on delete cascade,
  topic_id   uuid        not null,
  inverted   boolean     not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (owner_id, topic_id)
);
create index if not exists compass_spoke_orientation_owner_idx
  on inform.compass_spoke_orientation (owner_id);
alter table inform.compass_spoke_orientation enable row level security;
grant select, insert, update, delete on inform.compass_spoke_orientation to ev_api;
```

The header comment must state, in the house style of 1849: that there is **no season column and that is the point** (`inform.compass_responses` is unique on `(user_id, topic_id, season_id)`, so anything stored on an answer row is re-randomised at the next rollover); that there is **no FK on `topic_id`**, matching 1849, because a retired topic's orientation row is harmless and a cascade here would delete rows for a reason unrelated to orientation; and that protection is the route's `owner_id` predicate plus the absence of any `anon`/`authenticated` grant, **not** RLS, since `ev_api` bypasses it.

Add a `comment on table` saying the same in two sentences.

- [ ] **Step 3: Verify numbering**

Run: `cd /c/EV-Accounts/backend && npm run check:migrations`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add backend/migrations/CC_<next>_compass_spoke_orientation.sql
git commit -m "feat(compass): a table for spoke orientation, season-less by design"
```

---

## Task 2: The service

**Repo:** EV-Accounts

**Files:**
- Create: `backend/src/lib/compassSpokeOrientationService.ts`
- Test: `backend/src/lib/compassSpokeOrientationService.test.ts`

**Interfaces:**
- Consumes: the table from Task 1; `pool` from `./db.js`; `getPromotedTopics()` from `./compassService.js`.
- Produces:
  ```ts
  export interface SpokeOrientation { topicId: string; inverted: boolean }
  export async function getSpokeOrientation(ownerId: string): Promise<SpokeOrientation[]>
  export async function putSpokeOrientation(ownerId: string, items: SpokeOrientation[]): Promise<SpokeOrientation[]>
  export async function clearSpokeOrientation(ownerId: string): Promise<number>
  ```
  `putSpokeOrientation` returns the rows it actually wrote. `clearSpokeOrientation` returns the row count deleted.

- [ ] **Step 1: Write the failing tests**

`backend/src/lib/compassSpokeOrientationService.test.ts`, mocking the pool the way `compassService.test.ts` does:

```ts
const { mockQuery } = vi.hoisted(() => ({ mockQuery: vi.fn() }));
vi.mock('./db.js', () => ({ pool: { query: mockQuery } }));
```

Tests:
- `getSpokeOrientation` scopes by owner: the SQL contains `owner_id = $1` and `ownerId` is the first parameter.
- `getSpokeOrientation` maps rows to `{ topicId, inverted }`.
- `putSpokeOrientation` upserts: the SQL contains `on conflict (owner_id, topic_id) do update` and sets `updated_at`.
- **`putSpokeOrientation` skips a topic the open season does not ask** and still writes the valid ones beside it — given two items where only one id is promoted, the returned array holds one item and the written parameters name only that id. (Review Focus 2.)
- `putSpokeOrientation` with an empty item list writes nothing and returns `[]`.
- `clearSpokeOrientation` scopes by owner and returns the deleted count.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd /c/EV-Accounts/backend && npx vitest run src/lib/compassSpokeOrientationService.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the service**

Validate ids against `getPromotedTopics()` — the same set `upsert_compass_answer` validates against — and **skip** unknown ids rather than failing the request: a retired topic in a stale client map must not block the flips beside it. Write all surviving items in one parameterised statement (`unnest` of two arrays, or a multi-row `VALUES`); do not loop one query per item.

The file header must say why this table is not `compass_responses.inverted`: that column is stomped to `false` by every answer write (`postAnswerSchema` defaults it, `upsert_compass_answer` sets it on conflict), and that RPC always writes a `compass_change_history` row, so a flip has no honest write to ride along with.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd /c/EV-Accounts/backend && npx vitest run src/lib/compassSpokeOrientationService.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/src/lib/compassSpokeOrientationService.ts backend/src/lib/compassSpokeOrientationService.test.ts
git commit -m "feat(compass): read and write spoke orientation, owner-scoped"
```

---

## Task 3: The routes, and the reset clear

**Repo:** EV-Accounts

**Files:**
- Modify: `backend/src/routes/compass.ts` (schemas near `:80`; routes beside `POST /answers` at `:1098`; the reset path that serves `DELETE /answers/me` at `:412-440`)
- Test: `backend/src/routes/compass.orientation.test.ts`

**Interfaces:**
- Consumes: `getSpokeOrientation`, `putSpokeOrientation`, `clearSpokeOrientation` from Task 2.
- Produces: `GET /api/compass/orientation` → `[{ topic_id, inverted }]`; `PUT /api/compass/orientation` with `{ items: [{ topic_id, inverted }] }` → the written rows; both `200 null` when signed out.

- [ ] **Step 1: Write the failing tests**

`backend/src/routes/compass.orientation.test.ts`, with the supertest + `vi.mock('../middleware/auth.js')` harness from `backend/src/routes/account.patchMe.test.ts`, mocking the Task 2 service:

- `GET /compass/orientation` returns the service's rows as `{ topic_id, inverted }`.
- `GET` and `PUT` signed out (no `userId` on the request) return `200` with a `null` body, following `POST /answers`.
- `PUT` with a non-uuid `topic_id` returns `422` with `code: 'VALIDATION_ERROR'`.
- **`PUT` with 60 items returns `200`** and passes all 60 to the service. (Review Focus 4.)
- `PUT` with 101 items returns `422`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd /c/EV-Accounts/backend && npx vitest run src/routes/compass.orientation.test.ts`
Expected: FAIL — route not registered (404).

- [ ] **Step 3: Add the schema and the two routes**

```ts
const putOrientationSchema = z.object({
  items: z.array(z.object({
    topic_id: z.string().uuid(),
    inverted: z.boolean(),
  })).max(100),
});
```

Both routes use `optionalAuth` and open with the `if (!authReq.userId) { res.status(200).json(null); return; }` line `POST /answers` uses. Error handling copies the surrounding routes.

Leave a comment on `max(100)` naming the reason: full calibration's Stance Max writes every picked topic, Season 2 asks 60, and the client write path is deliberately silent — a cap below the season's question count would discard the whole batch invisibly.

- [ ] **Step 4: Wire the clear into the reset path**

In the handler serving `DELETE /compass/answers/me` (`:412-440`, including its admin `?full=true` branch), call `clearSpokeOrientation(userId)` beside the answers delete. Comment: this lives on the server so every reset path clears orientation and no future caller has to remember.

Add a test: a reset request calls `clearSpokeOrientation` with the caller's id.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `cd /c/EV-Accounts/backend && npx vitest run src/routes/compass.orientation.test.ts && npm run typecheck`
Expected: PASS, no type errors.

- [ ] **Step 6: Commit and open the PR**

```bash
git add backend/src/routes/compass.ts backend/src/routes/compass.orientation.test.ts
git commit -m "feat(compass): GET/PUT orientation, and reset clears it server-side"
```

PR body states the migration number taken and the highest number found.

---

## Task 4: Overrides beat the seed

**Repo:** EV-CompassV2

**Files:**
- Modify: `src/lib/spokeOrientation.js`
- Test: `src/lib/spokeOrientation.test.js`

**Interfaces:**
- Produces:
  ```js
  seedInversions(seed, topicsArray, prev, overrides)  // overrides: { [short_title]: boolean }
  orientationDiff(seed, topicsArray, currentMap)      // → [{ topicId, inverted }]
  ```
  `overrides` is optional; omitting it keeps today's behaviour exactly. `orientationDiff` returns one entry per topic in `topicsArray` whose orientation in `currentMap` differs from `shouldFlip(seed, topic.id)`.

- [ ] **Step 1: Write the failing tests**

In `src/lib/spokeOrientation.test.js`:
- An override of `true` survives a re-seed that would have deleted the topic.
- An override of `false` survives a re-seed that would have set the topic.
- A topic outside `topicsArray` is untouched, override or not (a lens shows 8 spokes; the other thirty-odd must not move).
- `seedInversions(seed, topics, prev)` with no fourth argument behaves exactly as before.
- `orientationDiff` returns only the topics that differ from the seed, as `{ topicId, inverted }`.
- `orientationDiff` on a map that matches the seed everywhere returns `[]`.
- **Frozen vectors:** a hard-coded table of at least 10 `(seed, topicId) → boolean` pairs, asserted against `shouldFlip`. Head the table with a comment saying it is duplicated verbatim in essentials-transition's copy and that a change here that is not made there re-orients one app and not the other.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd /c/EV-CompassV2 && npx vitest run src/lib/spokeOrientation.test.js`
Expected: FAIL on the override and diff tests.

- [ ] **Step 3: Implement**

`overrides` is applied after the seeding loop, per topic, because `seedInversions` *deletes* non-flipped topics rather than leaving them alone — merging into `prev` would be undone by that delete.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd /c/EV-CompassV2 && npx vitest run src/lib/spokeOrientation.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/spokeOrientation.js src/lib/spokeOrientation.test.js
git commit -m "feat(compass): a stored orientation beats the seed, per topic"
```

---

## Task 5: The write path

**Repo:** EV-CompassV2

**Files:**
- Create: `src/lib/orientationWriter.js`
- Test: `src/lib/orientationWriter.test.js`

**Interfaces:**
- Produces:
  ```js
  export function makeOrientationWriter(put)  // put(items) → Promise
  // → { write(items) }   items: [{ topicId, inverted }]
  ```
  `write` coalesces per topic: while a write naming a topic is in flight, the latest intended value for that topic is held and sent once that request settles. Chunks at 100 items. Never throws; a rejected `put` is swallowed after a `console.warn`.

- [ ] **Step 1: Write the failing tests**

- One `write` of one item calls `put` once with that item.
- **Two writes of the same topic while the first is in flight: `put` is called twice, and the second call carries the value from the second `write`.** (Review Focus 3.)
- Three rapid writes of the same topic collapse to one follow-up call carrying the last value.
- Writes naming different topics while one is in flight are not held up by it.
- 150 items in one `write` produce two `put` calls, of 100 and 50.
- A rejected `put` does not reject `write` and logs through `console.warn`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd /c/EV-CompassV2 && npx vitest run src/lib/orientationWriter.test.js`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

Keep a `Map` of topicId → latest intended value for topics with a write in flight, and a single in-flight promise chain. The file header states why this exists: a flip is fire-and-forget, so two quick flips of one spoke would otherwise race and leave the server holding the older value — which the user only discovers on their next load.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd /c/EV-CompassV2 && npx vitest run src/lib/orientationWriter.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/orientationWriter.js src/lib/orientationWriter.test.js
git commit -m "feat(compass): coalesce orientation writes per spoke"
```

---

## Task 6: The context

**Repo:** EV-CompassV2

**Files:**
- Modify: `src/components/CompassContext.jsx` (state near `:126`; `initRandomInversions` at `:195`; `clearCompassEverywhere` at `:171`; new hydration effect beside the answer hydration at `:369`; context value at `:917`)
- Test: `src/components/CompassContext.orientation.test.jsx` (extend)

**Interfaces:**
- Consumes: `seedInversions(seed, topics, prev, overrides)` and `orientationDiff` (Task 4); `makeOrientationWriter` (Task 5); `GET`/`PUT /compass/orientation` (Task 3).
- Produces, on the context value:
  ```js
  toggleSpokeOrientation(shortTitle)        // flip one spoke
  setSpokeOrientations(partialMap)          // { [short_title]: boolean }, for batches
  ```
  Both update state, `localStorage`, the override map, and (signed in only) the server.
- **Key conversion lives here.** The client speaks `{ topicId }` throughout (Tasks 4 and 5); the
  `put` function this task hands to `makeOrientationWriter` is what maps it to the API's
  `{ topic_id, inverted }` and resolves `short_title → topic_id` through `topics`.

- [ ] **Step 1: Write the failing tests**

Extending the existing harness in `CompassContext.orientation.test.jsx` (its `apiFetch` mock gains a `/compass/orientation` branch):
- A stored override arrives from `GET /compass/orientation` and survives the sign-in re-seed.
- A stored override survives a later `initRandomInversions(topics)` call.
- `toggleSpokeOrientation` writes through exactly once, naming only its own topic.
- **`GET /compass/orientation` failing leaves the seeded map untouched** and writes nothing. (Review Focus 1.)
- **A stored row for a topic id not in `topics` is ignored** without throwing. (Review Focus 2.)
- **Signed out, `toggleSpokeOrientation` makes no `apiFetch` call** and still updates state and `localStorage`. (Review Focus 5.)
- `clearCompassEverywhere()` empties the overrides too.
- **Orientation covers every topic, not the selected ones** — after sign-in, a topic outside `selectedTopics` carries the same orientation `shouldFlip` gives it, so a lens or a comparison can draw it without it coming out upright. (Review Focus 6.)

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd /c/EV-CompassV2 && npx vitest run src/components/CompassContext.orientation.test.jsx`
Expected: FAIL — `toggleSpokeOrientation is not a function`.

- [ ] **Step 3: Implement**

- `orientationOverrides` state keyed by `short_title`, plus a ref, so `initRandomInversions` (a stable callback handed to pages) reads the current value without re-creating itself.
- `initRandomInversions` passes `orientationOverridesRef.current` as the fourth argument to `seedInversions`.
- A hydration effect gated on `isLoggedIn && userId && topics.length > 0`, running once, mapping `topic_id → short_title` through `topics` and dropping ids it cannot map.
- `setSpokeOrientations(partialMap)` updates `invertedSpokes`, the overrides, and queues the write; `toggleSpokeOrientation` is a one-key call into it.
- Keep the existing comment block at `:357` honest: it currently says durable flips are "the follow-up, not this fix". Replace it with what is now true.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd /c/EV-CompassV2 && npx vitest run src/components/CompassContext.orientation.test.jsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/components/CompassContext.jsx src/components/CompassContext.orientation.test.jsx
git commit -m "feat(compass): hydrate stored spoke orientation and write flips through"
```

---

## Task 7: Every hand flip goes through one door

**Repo:** EV-CompassV2

**Files:**
- Modify: `src/components/CalibrationOverlay.jsx:2519`, `:2671`, and the Stance Max/Min handlers `:1445`, `:1464`
- Modify: `src/pages/CombinedPage.jsx:2088`, `:2167`
- Modify: `src/pages/Quiz.jsx:551`
- Modify: `src/pages/FullCalibration.jsx:589` (`handleFlip`, wired to the Flip button at `:1150`)

**Interfaces:**
- Consumes: `toggleSpokeOrientation`, `setSpokeOrientations` (Task 6).

- [ ] **Step 1: Replace the six hand-flip call sites**

Each currently calls `setInvertedSpokes` with its own inline updater; each becomes `toggleSpokeOrientation(topic)`. `FullCalibration.jsx:589` is the one that does not go through `onToggleInversion` — it is a hand flip all the same, and missing it fails the goal on that entire screen.

- [ ] **Step 2: Convert Stance Max and Stance Min to one batched write**

`handleStanceMax` / `handleStanceMin` build a map of every picked topic's intended orientation and make **one** `setSpokeOrientations(map)` call, not one per topic.

- [ ] **Step 3: Leave the pruning calls alone**

`handleFinish` (`:1324`) and `handleExitDuringAnswer` (`:1359`) prune the orientation of topics left unanswered. These stay local `setInvertedSpokes` calls and delete no stored row: a flip is a setting, so a topic that returns to the compass comes back the way its owner last set it. Add a one-line comment at each saying so.

- [ ] **Step 4: Verify**

Run: `cd /c/EV-CompassV2 && npm test && npm run lint`
Expected: PASS. Then `grep -rn "setInvertedSpokes((prev) => ({ ...prev" src` returns only the two pruning sites.

- [ ] **Step 5: Commit**

```bash
git commit -am "feat(compass): every hand flip persists, from all six screens"
```

---

## Task 8: Signup and Restore keep what is on screen

**Repo:** EV-CompassV2

**Files:**
- Modify: `src/pages/CombinedPage.jsx` (`compassPromoteWriter`, ~`:346`)
- Modify: `src/components/Layout.jsx` (Restore Stances, `:87`, `:209`)
- Test: `src/pages/CombinedPage.promoteOrientation.test.jsx`

**Interfaces:**
- Consumes: `orientationDiff(seed, topicsArray, currentMap)` (Task 4); `PUT /compass/orientation` (Task 3).

- [ ] **Step 1: Write the failing test**

`src/pages/CombinedPage.promoteOrientation.test.jsx`, or a unit test of an extracted helper if mounting the page is unreasonable:
- Promotion writes an orientation row for exactly the answered topics whose on-screen orientation differs from `shouldFlip(newUserId, topicId)` — so the compass drawn before signup is drawn the same way after.
- Promotion sends no `inverted` field on the answer `POST`.
- A guest with no flips at all still produces the rows needed to keep the picture identical (the guest map is seed-plus-flips and the seeds differ).

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd /c/EV-CompassV2 && npx vitest run src/pages/CombinedPage.promoteOrientation.test.jsx`
Expected: FAIL.

- [ ] **Step 3: Implement in `compassPromoteWriter`**

Drop `inverted` from the answer POST body. After the answers are written, compute `orientationDiff(String(userId), answeredTopics, inv)` and `PUT` the result.

Comment the reasoning the spec gives: a guest's map is seed-plus-flips and holds only the `true`s, so "carry the flips up" has no literal reading; preserving the picture means writing the diff against the new account's seed. It does not flatten anything — the mix stays even, it is the account's own session, and it happens once at account creation.

- [ ] **Step 4: Do the same for Restore Stances**

`snapshot.invertedSpokes` is the identical seed-plus-flips shape. Write its diff against the account seed in one `PUT`, alongside the answer re-POSTs the handler already does, or the restored orientation reverts on the next load.

- [ ] **Step 5: Verify**

Run: `cd /c/EV-CompassV2 && npm test && npm run lint`
Expected: PASS.

- [ ] **Step 6: Commit and open the PR**

```bash
git commit -am "feat(compass): signup and restore keep the compass you were looking at"
```

---

## Task 9: Essentials gets a seed of its own

**Repo:** essentials-transition

**Files:**
- Create: `src/lib/spokeOrientation.js` (exact copy of EV-CompassV2's, post-Task 4)
- Test: `src/lib/spokeOrientation.test.js`

**Interfaces:**
- Produces: `inversionSeed`, `shouldFlip`, `seedInversions` — identical signatures and identical output to EV-CompassV2's copy.

- [ ] **Step 1: Copy the module**

Copy `src/lib/spokeOrientation.js` from EV-CompassV2 verbatim, then add a header paragraph: this file is duplicated, not shared, because a change to the hash in a published package would re-orient every compass on the next version bump and the two apps would take it at different times. The guarantee is that they agree, so they change together or not at all. The frozen-vector test in each repo is what enforces it.

- [ ] **Step 2: Write the frozen-vector test**

The **same table of pairs** as EV-CompassV2's Task 4 test, asserted against this copy, plus the `seedInversions` override tests.

- [ ] **Step 3: Run**

Run: `cd /c/essentials-transition && npx vitest run src/lib/spokeOrientation.test.js`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/lib/spokeOrientation.js src/lib/spokeOrientation.test.js
git commit -m "feat(compass): Essentials computes spoke orientation itself"
```

---

## Task 10: Essentials draws it the same way

**Repo:** essentials-transition

**Files:**
- Modify: `src/lib/compass.js` (new fetch beside `fetchUserAnswers` at `:89`)
- Modify: `src/contexts/CompassContext.jsx` (the authed-api branch, where `inverted = carryInversion(sharedSeen, loadGuestCompass())`)
- Test: `src/lib/compass.test.js` (extend)

**Interfaces:**
- Consumes: Task 9's module; `GET /compass/orientation` (Task 3).
- Produces: `export async function fetchSpokeOrientation()` → `[{ topic_id, inverted }]`, `[]` on any failure.

- [ ] **Step 1: Write the failing tests**

In `src/lib/compass.test.js`:
- `fetchSpokeOrientation` returns the rows on `200`.
- It returns `[]` on a failed request, like `fetchUserAnswers` does.
- **A topic the user never selected — the shape a comparison produces when the official has answered a different set — is oriented from the seed, and matches what EV-CompassV2's `shouldFlip` gives for the same `(userId, topicId)`.** Assert against the frozen vectors, not against a second implementation. (Review Focus 6.)

- [ ] **Step 2: Run to verify they fail**

Run: `cd /c/essentials-transition && npx vitest run src/lib/compass.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement the fetch and rewire the authed branch**

In the authed-api branch, replace `inverted = carryInversion(sharedSeen, loadGuestCompass())` with the seed laid under the stored overrides: `seedInversions(inversionSeed({ isLoggedIn: true, userId: authedUser.id }), topics, {}, overrides)`, where `overrides` is the fetched rows mapped `topic_id → short_title`. On a failed fetch the seed alone stands.

`topics` here is the **full** list from `sharedTopics()` (the same value passed to `setAllTopics`), never the user's selected set or a lens's. Comparison views draw whichever topics the official has answered, which is routinely not the user's chosen eight; seeding narrow would leave every one of those extras upright. This is the global constraint, and it is the reason this task's third test exists.

The guest branches keep `carryInversion` — guests have no account seed and this app does not calibrate.

Comment what this fixes beyond phase 2: an authed user whose browser has no broker data (new device, cleared cache) used to get `{}` here and see every spoke drawn the same way round — the exact bias the inversion exists to prevent.

- [ ] **Step 4: Verify**

Run: `cd /c/essentials-transition && npm test && npm run lint`
Expected: PASS.

- [ ] **Step 5: Commit and open the PR**

```bash
git commit -am "fix(compass): Essentials seeds orientation and honours stored flips"
```

---

## Gate

- [ ] All three PRs green.
- [ ] Migration applied, number reported in the PR.
- [ ] `cd /c/EV-CompassV2 && npm run smoke` once, in full.
- [ ] Manual check on the deployed apps, signed in: flip a spoke in Compass, reload — still flipped. Open Essentials — same way round. Sign in on a second browser — same way round.
