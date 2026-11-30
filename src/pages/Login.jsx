import { useEffect } from "react";
import { loginUrl } from "../lib/auth";

function Login() {
  useEffect(() => {
    const returnTo = new URLSearchParams(window.location.search).get("return")
      || window.location.origin + "/results";
    // The real sign-in page in production; the local copy (/dev-sign-in) in
    // dev, because the real one never sends anyone back to localhost.
    window.location.replace(loginUrl(returnTo));
  }, []);
  return null;
}

export default Login;
