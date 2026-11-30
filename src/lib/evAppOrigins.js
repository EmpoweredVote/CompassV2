/**
 * EV's own apps, named one by one (security audit F6-02, founder decision 2026-11-29).
 *
 * "Return to profile" may send the visitor, with their compass answers in the address,
 * only to one of these origins. There is no wildcard: a subdomain EV does not host
 * (framer.empowered.vote) or one added later is refused until it is named here.
 *
 * The canonical list is EV_APP_ORIGINS in EmpoweredVote/ev-context index.html (the
 * broker). These copies must match it exactly:
 *   - ev-accounts app/src/lib/evAppOrigins.ts and admin/src/lib/evAppOrigins.ts
 *     (byte-identical; admin/src/lib/redirect.test.ts checks that)
 *   - CompassV2 src/lib/evAppOrigins.js
 *   - the broker's frame-ancestors header in EmpoweredVote/ev-infra render.yaml
 * A new app is added to all of them in the same change.
 */
export const EV_APP_ORIGINS = Object.freeze([
  "https://empowered.vote",
  "https://www.empowered.vote",
  "https://alpha.empowered.vote",
  "https://compass.empowered.vote",
  "https://essentials.empowered.vote",
  "https://profile.empowered.vote",
  "https://app.empowered.vote",
  "https://login.empowered.vote",
  "https://accounts.empowered.vote",
  "https://civicspaces.empowered.vote",
  "https://ctc.empowered.vote",
  "https://badges.empowered.vote",
  "https://listening.empowered.vote",
  "https://quests.empowered.vote",
  "https://fallacyfinders.empowered.vote",
  "https://focusedcommunities.empowered.vote",
  "https://fc.empowered.vote",
  "https://otr.empowered.vote",
  "https://ontherecord.empowered.vote",
  "https://readrank.empowered.vote",
  "https://financials.empowered.vote",
  "https://tt.empowered.vote",
  "https://treasurytracker.empowered.vote",
]);
