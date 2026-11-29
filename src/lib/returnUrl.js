/**
 * The "?return=" address — where "Return to profile" sends the visitor.
 *
 * 🔴 THIS VALUE COMES FROM THE ADDRESS BAR, SO ANYONE CAN WRITE IT. ReturnBanner navigates to
 * `returnUrl + "#compass=<the visitor's answers>"`. Unchecked, a link to the real compass could
 * name any site and that site would receive the answers; a `javascript:` value would be run by
 * the browser inside this page. (ev-cto security audit 2026-12, finding F6-01.)
 *
 * So a return address is used only if it is an https address on empowered.vote or one of its
 * subdomains — the same rule the accounts app applies to `?redirect=`
 * (ev-accounts app/src/lib/redirect.ts). Anything else is dropped, never repaired.
 *
 * Every read goes through this file. Do not read `?return=` or the storage key directly.
 */
export const RETURN_URL_KEY = "essentials_return_url";

const TRUSTED_HOST = "empowered.vote";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

/**
 * @param {unknown} raw
 * @param {{ allowLocal?: boolean }} [opts] allowLocal admits http(s)://localhost for local
 *   development. It defaults to Vite's DEV flag, which is false in a production build.
 * @returns {string} the address unchanged, or "" when it must not be used
 */
export function safeReturnUrl(raw, { allowLocal = import.meta.env.DEV } = {}) {
  if (typeof raw !== "string" || raw === "") return "";
  let url;
  try {
    url = new URL(raw); // no base: a relative or protocol-relative value throws
  } catch {
    return "";
  }
  // The URL parser forgives things a reader would not (leading spaces, backslashes, mixed
  // case). Only an address that is already in its plain form is accepted, so what was checked
  // is exactly what will be navigated to.
  if (!raw.startsWith(`${url.protocol}//${url.host}`)) return "";
  if (url.username || url.password) return "";
  const host = url.hostname;
  if (url.protocol === "https:" && (host === TRUSTED_HOST || host.endsWith(`.${TRUSTED_HOST}`))) return raw;
  if (allowLocal && (url.protocol === "http:" || url.protocol === "https:") && LOCAL_HOSTS.has(host)) return raw;
  return "";
}

/** Save a return address if it is safe. Returns what was saved, or "". A bad value changes nothing. */
export function storeReturnUrl(raw) {
  const safe = safeReturnUrl(raw);
  if (safe) sessionStorage.setItem(RETURN_URL_KEY, safe);
  return safe;
}

/** The saved return address, checked again on the way out. A bad saved value is removed. */
export function readStoredReturnUrl() {
  const stored = sessionStorage.getItem(RETURN_URL_KEY);
  if (!stored) return "";
  const safe = safeReturnUrl(stored);
  if (!safe) sessionStorage.removeItem(RETURN_URL_KEY);
  return safe;
}
