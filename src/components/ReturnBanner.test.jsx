import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";

// The banner only needs the fragment builder from CompassContext; the real module pulls in
// the whole compass.
vi.mock("./CompassContext", () => ({ serializeCompassFragment: () => "#compass=ANSWERS" }));

import ReturnBanner from "./ReturnBanner";
import { RETURN_URL_KEY } from "../lib/returnUrl";

let container;
let root;

function arriveWith(search) {
  window.history.replaceState(null, "", "/" + search);
}
function render(el) {
  act(() => { root.render(el); });
}
const bannerShown = () => container.textContent.includes("Return to profile");

describe("ReturnBanner", () => {
  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    sessionStorage.clear();
    arriveWith("");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("shows for an Essentials address and strips ?return= from the address bar", () => {
    arriveWith("?return=" + encodeURIComponent("https://essentials.empowered.vote/results"));
    render(<ReturnBanner />);
    expect(bannerShown()).toBe(true);
    expect(window.location.search).toBe("");
    expect(sessionStorage.getItem(RETURN_URL_KEY)).toBe("https://essentials.empowered.vote/results");
  });

  it.each([
    ["an outside site", "https://evil.example/collect"],
    ["a script address", "javascript:alert(document.domain)//"],
  ])("does not show for %s, stores nothing, and still strips ?return=", (_label, bad) => {
    arriveWith("?return=" + encodeURIComponent(bad));
    render(<ReturnBanner />);
    expect(bannerShown()).toBe(false);
    expect(sessionStorage.getItem(RETURN_URL_KEY)).toBeNull();
    expect(window.location.search).toBe("");
  });

  it("does not show for a bad address left in storage by an older build", () => {
    sessionStorage.setItem(RETURN_URL_KEY, "https://evil.example/");
    render(<ReturnBanner />);
    expect(bannerShown()).toBe(false);
  });
});
