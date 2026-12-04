import { useEffect } from "react";
import { stashCalibrateKey } from "./lib/calibrateParam";
import { Routes, Route, Navigate, useLocation } from "react-router";
import { pageview, pageleave, identify } from "@empoweredvote/analytics";
import Login from "./pages/Login";
import Register from "./pages/Register";
import Home from "./pages/Home";
import ProtectedRoute from "./components/ProtectedRoute";
import AdminRoute from "./components/AdminRoute";
import Unauthorized from "./pages/Unauthorized";
import { Quiz } from "./pages/Quiz";
import BuildCompass from "./pages/BuildCompass";
import Layout from "./components/Layout";
import { CompassProvider, useCompass } from "./components/CompassContext";
import AdminDashboard from "./components/admin/AdminDashboard";
import HowItWorks from "./pages/HowItWorks";
import FullCalibration from "./pages/FullCalibration";
import CombinedPage from "./pages/CombinedPage";
import { storeReturnUrl } from "./lib/returnUrl";

// Routes that should bypass the calibration guard
const GUARD_BYPASS = ["/help", "/how-it-works", "/login", "/register", "/admin", "/401", "/results", "/library", "/calibrate"];

function HelpGuard({ children }) {
  const location = useLocation();
  const calibrationDone =
    localStorage.getItem("calibration_completed") === "true" ||
    localStorage.getItem("calibration_skipped") === "true";
  const isBypass = GUARD_BYPASS.some(
    (path) => location.pathname === path || location.pathname.startsWith("/admin")
  );

  if (!calibrationDone && !isBypass) {
    // Preserve ?return= param in sessionStorage before redirect strips it
    const params = new URLSearchParams(window.location.search);
    const returnUrl = params.get("return");
    if (returnUrl) {
      storeReturnUrl(returnUrl); // checked: lib/returnUrl.js
    }
    // Same for ?calibrate=, and for the same reason. This redirect unmounts the
    // route before CombinedPage renders, so the lens-arrival handler there never
    // sees the URL — and an uncalibrated visitor is precisely who the Essentials
    // "Calibrate this lens" link is usually for, so without this the common case
    // is the broken one.
    stashCalibrateKey(window.location.search);
    return <Navigate to="/results" replace />;
  }

  return children;
}

function PostHogPageview() {
  const location = useLocation();
  useEffect(() => {
    pageview();
    return () => pageleave();
  }, [location.pathname]);
  return null;
}

function App() {
  const { compassVersion, analyticsId, isLoggedIn } = useCompass();

  // Identify logged-in users so PostHog can stitch cross-app journeys. With
  // analyticsId, never the account id (ev-cto P10-02). No analyticsId = no identify.
  useEffect(() => {
    if (isLoggedIn && analyticsId) {
      identify(analyticsId);
    }
  }, [isLoggedIn, analyticsId]);
  return (
    <>
      <PostHogPageview />
      <Routes>
        {/* Public routes that bypass the help guard */}
        <Route path="/login" element={<Login />} />
        <Route path="/register" element={<Register />} />
        <Route path="/help" element={<Navigate to="/how-it-works" replace />} />
        <Route path="/how-it-works" element={<HowItWorks />} />
        <Route path="/401" element={<Unauthorized />} />

        {/* Protected admin route */}
        <Route
          path="/admin"
          element={
            <ProtectedRoute>
              <AdminRoute>
                <Layout>
                  <AdminDashboard />
                </Layout>
              </AdminRoute>
            </ProtectedRoute>
          }
        />

        {/* Guest-accessible routes guarded by HelpGuard */}
        <Route
          path="/"
          element={
            <HelpGuard>
              <Layout><CombinedPage key={compassVersion} /></Layout>
            </HelpGuard>
          }
        />
        <Route
          path="/library"
          element={<Navigate to="/results" replace />}
        />
        <Route
          path="/quiz"
          element={
            <HelpGuard>
              <Quiz />
            </HelpGuard>
          }
        />
        <Route
          path="/build"
          element={
            <HelpGuard>
              <Layout><BuildCompass /></Layout>
            </HelpGuard>
          }
        />
        <Route
          path="/results"
          element={
            <HelpGuard>
              <Layout><CombinedPage key={compassVersion} /></Layout>
            </HelpGuard>
          }
        />
        <Route path="/calibrate" element={<FullCalibration />} />

        <Route
          path="/home"
          element={
            <ProtectedRoute>
              <HelpGuard>
                <Home />
              </HelpGuard>
            </ProtectedRoute>
          }
        />
      </Routes>
    </>
  );
}

export default App;
