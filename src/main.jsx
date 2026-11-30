import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { PostHogProvider } from "posthog-js/react";
import { init, getClient } from "@empoweredvote/analytics";
import { AppErrorBoundary } from "@empoweredvote/analytics/react";
import { CompassProvider } from "./components/CompassContext.jsx";
import { ThemeProvider } from "./ThemeProvider.jsx";
import "./index.css";
import App from "./App.jsx";

// Shared analytics: app + environment auto-stamped, key env-gated (unset locally
// = no-op), exception capture + noise filter built in. See @empoweredvote/analytics.
// NOTE: the deployed env MUST set VITE_POSTHOG_KEY, else analytics is a no-op.
init({
  app: "compass",
  key: import.meta.env.VITE_POSTHOG_KEY,
  captureDeadClicks: true,
});

const root = createRoot(document.getElementById("root"));

// Local development only: the local copy of the sign-in page (security audit
// F6-04). The real sign-in page never sends anyone back to localhost, so in dev
// "Sign in" (/login) opens this page instead. `import.meta.env.DEV` is false in
// a build, so the build drops this branch and never contains the page.
if (import.meta.env.DEV && window.location.pathname === "/dev-sign-in") {
  import("@empoweredvote/ev-ui/dev-sign-in").then(({ DevSignIn }) => {
    root.render(<DevSignIn />);
  });
} else root.render(
  <PostHogProvider client={getClient()}>
    <AppErrorBoundary>
      <BrowserRouter basename={import.meta.env.VITE_BASENAME || "/"}>
        <ThemeProvider>
          <CompassProvider>
            <StrictMode>
              <App />
            </StrictMode>
          </CompassProvider>
        </ThemeProvider>
      </BrowserRouter>
    </AppErrorBoundary>
  </PostHogProvider>
);
