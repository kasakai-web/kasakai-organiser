"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { clearSession, getSession } from "@/utils/api";

// organiser.kasakai.in is a tool, not a brochure: the root goes straight to the
// organiser's dashboard when they are signed in, and to the login page when not
// (which itself returns them to the dashboard once they sign in).
//
// Decided in the browser because the session lives in localStorage — the
// server cannot see it. A token whose `exp` has passed counts as signed out, so
// an organiser coming back after a month lands on login rather than on a
// dashboard that flashes and then bounces them there.
const tokenExpired = (token: string): boolean => {
  try {
    const payload = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return typeof payload.exp === "number" && payload.exp * 1000 <= Date.now();
  } catch {
    return false; // unreadable: let the dashboard's own guard decide
  }
};

export default function Home() {
  const router = useRouter();

  useEffect(() => {
    const { token, role, userId } = getSession();
    const isOrganiser = role === "organiser" || role === "organizer";
    if (token && userId && isOrganiser && !tokenExpired(token)) {
      router.replace(`/dashboard/organizer/${userId}`);
    } else {
      // An expired session would otherwise send login straight back to the
      // dashboard, which would then bounce to login again.
      if (token) clearSession();
      router.replace("/login");
    }
  }, [router]);

  return (
    <div style={{ minHeight: "100dvh", display: "flex", alignItems: "center", justifyContent: "center", color: "#888", fontSize: 14 }}>
      Loading…
    </div>
  );
}
