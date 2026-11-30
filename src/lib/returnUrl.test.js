import { describe, it, expect, beforeEach } from "vitest";
import { safeReturnUrl, storeReturnUrl, readStoredReturnUrl, RETURN_URL_KEY } from "./returnUrl";
import { EV_APP_ORIGINS } from "./evAppOrigins";

describe("safeReturnUrl", () => {
  it.each([
    "https://essentials.empowered.vote/results?q=1",
    "https://essentials.empowered.vote/politician/abc#top",
    "https://empowered.vote/",
    "https://alpha.empowered.vote/essentials",
  ])("keeps an https EV address: %s", (url) => {
    expect(safeReturnUrl(url)).toBe(url);
  });

  // The banner does `window.location.href = returnUrl + "#compass=<answers>"`. Anything this
  // function lets through receives the visitor's compass answers, and a javascript: value is
  // run by the browser inside this page. So everything that is not an https EV address is
  // dropped, not repaired.
  it.each([
    ["an outside site", "https://evil.example/collect"],
    ["a script address", "javascript:alert(document.domain)//"],
    ["a script address in mixed case", "JaVaScRiPt:alert(1)"],
    ["a script address with leading space", "  javascript:alert(1)"],
    ["a data address", "data:text/html,<script>alert(1)</script>"],
    ["plain http on an EV host", "http://essentials.empowered.vote/results"],
    ["a lookalike host that only ends with the letters", "https://notempowered.vote/"],
    // F6-02 (founder decision 2026-11-29): only EV's apps, named one by one.
    ["framer.empowered.vote, which Framer hosts, not EV", "https://framer.empowered.vote/"],
    ["an EV subdomain that is not on the named list", "https://new-thing.empowered.vote/"],
    ["a deep subdomain", "https://a.b.empowered.vote/"],
    ["a listed host on another port", "https://essentials.empowered.vote:8443/results"],
    ["an EV name used as a subdomain of another site", "https://essentials.empowered.vote.evil.example/"],
    ["an EV name in the user part", "https://essentials.empowered.vote@evil.example/"],
    ["a protocol-relative address", "//evil.example/"],
    ["a relative path", "/results"],
    ["a backslash trick", "https:\\\\evil.example/"],
    ["empty", ""],
    ["null", null],
    ["undefined", undefined],
    ["a non-string", 42],
  ])("drops %s", (_label, url) => {
    expect(safeReturnUrl(url)).toBe("");
  });
});

describe("safeReturnUrl and localhost", () => {
  it("keeps localhost when local addresses are allowed (development)", () => {
    expect(safeReturnUrl("http://localhost:5173/results", { allowLocal: true })).toBe("http://localhost:5173/results");
  });
  it("drops localhost when they are not (a production build)", () => {
    expect(safeReturnUrl("http://localhost:5173/results", { allowLocal: false })).toBe("");
    expect(safeReturnUrl("http://127.0.0.1:5173/", { allowLocal: false })).toBe("");
  });
  it("never keeps an outside site, whatever the setting", () => {
    expect(safeReturnUrl("https://evil.example/", { allowLocal: true })).toBe("");
    expect(safeReturnUrl("http://localhost.evil.example/", { allowLocal: true })).toBe("");
  });
});

describe("storeReturnUrl / readStoredReturnUrl", () => {
  beforeEach(() => sessionStorage.clear());

  it("stores and returns a good address", () => {
    expect(storeReturnUrl("https://essentials.empowered.vote/results")).toBe("https://essentials.empowered.vote/results");
    expect(readStoredReturnUrl()).toBe("https://essentials.empowered.vote/results");
  });

  it("does not store a bad address", () => {
    expect(storeReturnUrl("https://evil.example/")).toBe("");
    expect(sessionStorage.getItem(RETURN_URL_KEY)).toBeNull();
  });

  it("does not let a bad address replace a good one already stored", () => {
    storeReturnUrl("https://essentials.empowered.vote/results");
    storeReturnUrl("javascript:alert(1)");
    expect(readStoredReturnUrl()).toBe("https://essentials.empowered.vote/results");
  });

  // A value saved by an older build, or written by hand, was never checked.
  it("refuses and clears a bad address that is already in storage", () => {
    sessionStorage.setItem(RETURN_URL_KEY, "https://evil.example/");
    expect(readStoredReturnUrl()).toBe("");
    expect(sessionStorage.getItem(RETURN_URL_KEY)).toBeNull();
  });
});

describe("the named list (F6-02)", () => {
  it("keeps an address on every listed app", () => {
    expect(EV_APP_ORIGINS.length).toBeGreaterThan(20);
    for (const origin of EV_APP_ORIGINS) expect(safeReturnUrl(`${origin}/x`)).toBe(`${origin}/x`);
  });

  it("names https origins only, with no path, port or wildcard", () => {
    for (const origin of EV_APP_ORIGINS) {
      expect(origin).toMatch(/^https:\/\/([a-z0-9-]+\.)?empowered\.vote$/);
    }
    expect(EV_APP_ORIGINS).not.toContain("https://framer.empowered.vote");
  });
});
