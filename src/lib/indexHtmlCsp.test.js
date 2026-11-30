// Security audit 2026-12, F6-03. The compass's Content-Security-Policy forbids inline
// scripts, so index.html must load every script from a file. These tests fail on the old
// index.html, which carried the Maze loader and the theme resolver inline.
import { describe, it, expect, beforeEach } from "vitest";
import indexHtml from "../../index.html?raw";
import themeInit from "../../public/theme-init.js?raw";
import mazeLoader from "../../public/maze-loader.js?raw";

const doc = () => new DOMParser().parseFromString(indexHtml, "text/html");

describe("index.html has no inline script (CSP script-src 'self')", () => {
  it("every <script> has a src and no body", () => {
    const scripts = [...doc().querySelectorAll("script")];
    expect(scripts.length).toBeGreaterThan(0);
    for (const s of scripts) {
      expect(s.getAttribute("src"), s.outerHTML.slice(0, 80)).toBeTruthy();
      expect(s.textContent.trim()).toBe("");
    }
  });

  it("no inline event handler attributes (onload=, onclick=, ...)", () => {
    for (const el of doc().querySelectorAll("*")) {
      for (const a of el.getAttributeNames()) expect(a.startsWith("on"), `${el.tagName} ${a}`).toBe(false);
    }
  });

  it("the theme resolver runs as a plain blocking script in <head>, before the app", () => {
    const head = [...doc().head.querySelectorAll("script")].map((s) => s.outerHTML);
    const theme = head.find((h) => h.includes('src="/theme-init.js"'));
    expect(theme).toBeTruthy();
    // No async/defer/module: it must run before first paint, or a light-mode visitor sees a dark flash.
    expect(theme).not.toMatch(/async|defer|type="module"/);
    expect(head.some((h) => h.includes('src="/maze-loader.js"'))).toBe(true);
  });
});

describe("theme-init.js still resolves the theme before paint", () => {
  const run = () => new Function(themeInit)();
  const clearCookie = () => { document.cookie = "ev_theme=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT"; };

  beforeEach(() => {
    document.documentElement.className = "";
    localStorage.clear();
    clearCookie();
  });

  it("defaults to dark when the visitor never chose", () => {
    run();
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("honours a light choice from the cross-app cookie", () => {
    document.cookie = "ev_theme=light; path=/";
    run();
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("honours the legacy compass_dark_mode=false setting", () => {
    localStorage.setItem("compass_dark_mode", "false");
    run();
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });
});

it("maze-loader.js still loads the Maze snippet", () => {
  expect(mazeLoader).toContain("https://snippet.maze.co/maze-universal-loader.js");
});
