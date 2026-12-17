"use client";

// The "Discord" card on the organiser's profile (DISCORD_INTEGRATION_PLAN.md §11).
//
// Connect Discord is an OAuth round trip: the backend hands back Discord's
// consent URL, the browser goes there, and Discord sends it to the backend's
// callback, which links the account, adds the organiser to the KasaKai server,
// makes their private forum, and redirects back HERE with `?discord=<result>`.
// That result is read once on mount, shown, and stripped from the URL.
//
// Everything the card shows comes from GET /organisers/me/discord; nothing is
// derived here.

import React, { useCallback, useEffect, useRef, useState } from "react";
import { buildApiUrl, getAuthHeaders } from "@/utils/api";

type Mentions = "action" | "all" | "none";

type DiscordStatus = {
  available: boolean;
  connected: boolean;
  username: string | null;
  avatarUrl: string | null;
  connectedAt: string | null;
  inGuild: boolean;
  locked: boolean;
  forumUrl: string | null;
  mentions: Mentions;
  lastError: string | null;
};

// What each `?discord=` result means, in the organiser's words.
const RESULTS: Record<string, { tone: "ok" | "warn" | "error"; text: string }> = {
  connected: { tone: "ok", text: "Discord connected. Your private forum is ready in the KasaKai server." },
  connected_no_join: { tone: "warn", text: "Discord is linked and your forum is ready, but we couldn't add you to the KasaKai server. See below." },
  denied: { tone: "warn", text: "Discord wasn't connected: you cancelled on Discord." },
  taken: { tone: "error", text: "That Discord account is already linked to another KasaKai organiser." },
  suspended: { tone: "error", text: "Your KasaKai account is suspended, so Discord can't be connected. Please contact KasaKai." },
  expired: { tone: "error", text: "That Discord link expired or was already used. Please try again." },
  error: { tone: "error", text: "Something went wrong connecting Discord. Please try again." },
};

// ── First-time setup ─────────────────────────────────────────────────────────
// Most organisers have never used Discord. "Connect" alone sends them to a
// website asking for an account they don't have, and only later to an app
// store. So someone new to Discord is walked through it in the order that
// works on a phone: get the app, make the account IN the app, then connect.
// Where they got to is remembered on this device, so coming back from the app
// store or the app picks up at the same step.

type Setup = { path: "has" | "new" | null; step: 1 | 2 | 3 };
const SETUP_KEY = "kk-discord-setup";
const NO_SETUP: Setup = { path: null, step: 1 };

function loadSetup(): Setup {
  if (typeof window === "undefined") return NO_SETUP;
  try {
    const v = JSON.parse(window.localStorage.getItem(SETUP_KEY) || "null");
    if (v && (v.path === "has" || v.path === "new") && [1, 2, 3].includes(v.step)) return v;
  } catch { /* ignore */ }
  return NO_SETUP;
}
function saveSetup(v: Setup) {
  try {
    if (v.path) window.localStorage.setItem(SETUP_KEY, JSON.stringify(v));
    else window.localStorage.removeItem(SETUP_KEY);
  } catch { /* ignore */ }
}

const STORE = {
  android: { label: "Get it on Google Play", url: "https://play.google.com/store/apps/details?id=com.discord" },
  ios: { label: "Download on the App Store", url: "https://apps.apple.com/app/id985746746" },
  desktop: { label: "Download Discord", url: "https://discord.com/download" },
};

// Only called while rendering a loaded status, which never happens on the server.
function platform(): keyof typeof STORE {
  if (typeof navigator === "undefined") return "desktop";
  const ua = navigator.userAgent || "";
  if (/android/i.test(ua)) return "android";
  if (/iphone|ipad|ipod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "ios";
  return "desktop";
}

const MENTION_OPTIONS: { value: Mentions; label: string; desc: string }[] = [
  { value: "action", label: "Action needed", desc: "Join requests, check-in decisions, games that need completing" },
  { value: "all", label: "Everything", desc: "Also confirmations, cancellations and other updates" },
  { value: "none", label: "None", desc: "Posts still update; you're never @mentioned" },
];

// The backend's lastError is for support; this is what the organiser can do.
function errorAdvice(err: string): string {
  if (err.startsWith("join_failed")) {
    return err.includes("100 Discord servers")
      ? "You're in 100 Discord servers, the most Discord allows. Leave one, then press Rejoin."
      : "We couldn't add you to the KasaKai server. Press Rejoin to try again.";
  }
  if (err.startsWith("forum")) return "Your forum couldn't be set up yet. We'll keep trying; if this stays, contact KasaKai support.";
  return "Something is wrong with your Discord link. Try Rejoin, or contact KasaKai support.";
}

export function DiscordCard() {
  const [status, setStatus] = useState<DiscordStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState<null | "connect" | "disconnect" | "mentions">(null);
  const [notice, setNotice] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [setup, setSetupState] = useState<Setup>(loadSetup);
  const setSetup = (v: Setup) => { setSetupState(v); saveSetup(v); };

  const load = useCallback(async () => {
    try {
      const res = await fetch(buildApiUrl("/organisers/me/discord"), { headers: getAuthHeaders() });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.message || "Failed");
      setStatus(json.data);
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    }
  }, []);

  // The callback's result: once per mount, then gone from the URL so a reload
  // doesn't repeat it.
  const resultRead = useRef(false);
  useEffect(() => {
    if (resultRead.current) return;
    resultRead.current = true;
    const params = new URLSearchParams(window.location.search);
    const result = params.get("discord");
    if (result) {
      params.delete("discord");
      const qs = params.toString();
      window.history.replaceState(null, "", `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`);
    }
    // The notice is shown with the status it describes, once that has loaded.
    load().then(() => {
      if (!result) return;
      setNotice(RESULTS[result] || RESULTS.error);
      if (result === "connected" || result === "connected_no_join") { setSetupState(NO_SETUP); saveSetup(NO_SETUP); }
    });
  }, [load]);

  const connect = async () => {
    setBusy("connect");
    setNotice(null);
    try {
      const res = await fetch(buildApiUrl("/organisers/me/discord/connect"), { headers: getAuthHeaders() });
      const json = await res.json();
      if (!res.ok || !json.data?.url) throw new Error(json.message || "Couldn't start the Discord connection.");
      window.location.assign(json.data.url);
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Couldn't start the Discord connection." });
      setBusy(null);
    }
  };

  const disconnect = async () => {
    setBusy("disconnect");
    try {
      const res = await fetch(buildApiUrl("/organisers/me/discord"), { method: "DELETE", headers: getAuthHeaders() });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.message || "Couldn't disconnect.");
      setStatus(json.data);
      setNotice({ tone: "ok", text: "Discord disconnected. Your forum is kept: reconnect any time to get it back." });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Couldn't disconnect." });
    } finally {
      setBusy(null);
      setConfirmDisconnect(false);
    }
  };

  const setMentions = async (mentions: Mentions) => {
    if (!status || status.mentions === mentions) return;
    const prev = status;
    setStatus({ ...status, mentions });
    setBusy("mentions");
    try {
      const res = await fetch(buildApiUrl("/organisers/me/discord"), {
        method: "PATCH",
        headers: getAuthHeaders(),
        body: JSON.stringify({ mentions }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.message || "Couldn't save.");
      setStatus(json.data);
    } catch (err) {
      setStatus(prev);
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Couldn't save." });
    } finally {
      setBusy(null);
    }
  };

  // Not set up on this server (no bot, no OAuth, no server registered): the
  // card is not shown at all rather than offering a button that cannot work.
  if (!loadFailed && status && !status.available && !status.connected) return null;

  return (
    <div className="op-card">
      <div className="op-card-header">
        <div className="op-card-icon">💬</div>
        <div>
          <h3 className="op-card-title">Discord</h3>
          <p className="op-card-desc">Your games as live posts in a private Discord forum</p>
        </div>
      </div>

      {notice && <div className={`op-discord-notice ${notice.tone}`}>{notice.text}</div>}

      {loadFailed && (
        <div className="op-discord-row">
          <span className="op-notif-desc">Couldn&apos;t load your Discord status.</span>
          <button type="button" className="op-photo-btn" onClick={load}>Retry</button>
        </div>
      )}

      {!status && !loadFailed && <p className="op-notif-desc">Loading…</p>}

      {status && !status.connected && (
        <>
          <p className="op-discord-blurb">
            Get a private Discord forum where every game you run or co-organise is a post that updates
            itself: players joining and leaving, teams, money collected and check-ins. Discord pings your
            phone only when something needs you.
          </p>
          <p className="op-lock-note">
            Only you and the KasaKai team can see your forum.
            {status.locked && " Reconnecting brings back your forum and its history."}
          </p>

          {/* Reconnecting, or chose "I have Discord": straight to Connect. */}
          {(status.locked || setup.path === "has") && (
            <ConnectStep busy={busy} available={status.available} locked={status.locked} onConnect={connect}
              onBack={status.locked ? undefined : () => setSetup(NO_SETUP)} />
          )}

          {!status.locked && setup.path === null && (
            <div className="op-discord-section">
              <div className="op-label">Do you already use Discord?</div>
              <div className="op-discord-choices two">
                <button type="button" className="op-discord-choice" onClick={() => setSetup({ path: "has", step: 3 })}>
                  <span className="op-notif-label">Yes, I have Discord</span>
                  <span className="op-notif-desc">Connect your account in one step</span>
                </button>
                <button type="button" className="op-discord-choice" onClick={() => setSetup({ path: "new", step: 1 })}>
                  <span className="op-notif-label">No, I&apos;m new to Discord</span>
                  <span className="op-notif-desc">We&apos;ll walk you through it: about 5 minutes</span>
                </button>
              </div>
            </div>
          )}

          {!status.locked && setup.path === "new" && (
            <ol className="op-discord-steps">
              <li className={setup.step === 1 ? "on" : setup.step > 1 ? "done" : ""}>
                <div className="op-discord-step-head">
                  <span className="op-discord-step-num">{setup.step > 1 ? "✓" : "1"}</span>
                  <span className="op-notif-label">Get the Discord app</span>
                </div>
                {setup.step === 1 && (
                  <div className="op-discord-step-body">
                    <p className="op-notif-desc">It&apos;s free. Install it, then come back to this page.</p>
                    <div className="op-discord-actions">
                      <a className="op-discord-btn" href={STORE[platform()].url} target="_blank" rel="noopener noreferrer">
                        {STORE[platform()].label}
                      </a>
                      <button type="button" className="op-photo-btn" onClick={() => setSetup({ path: "new", step: 2 })}>
                        I have the app
                      </button>
                    </div>
                  </div>
                )}
              </li>
              <li className={setup.step === 2 ? "on" : setup.step > 2 ? "done" : ""}>
                <div className="op-discord-step-head">
                  <span className="op-discord-step-num">{setup.step > 2 ? "✓" : "2"}</span>
                  <span className="op-notif-label">Create your Discord account in the app</span>
                </div>
                {setup.step === 2 && (
                  <div className="op-discord-step-body">
                    <p className="op-notif-desc">
                      Open Discord and tap <b>Register</b>. Use your email, choose a username and password, and
                      confirm the email Discord sends you. Keep the email and password handy: you&apos;ll use them
                      once more in the next step.
                    </p>
                    <div className="op-discord-actions">
                      <button type="button" className="op-discord-btn" onClick={() => setSetup({ path: "new", step: 3 })}>
                        Done, my account is ready
                      </button>
                      <button type="button" className="op-photo-btn" onClick={() => setSetup({ path: "new", step: 1 })}>
                        Back
                      </button>
                    </div>
                  </div>
                )}
              </li>
              <li className={setup.step === 3 ? "on" : ""}>
                <div className="op-discord-step-head">
                  <span className="op-discord-step-num">3</span>
                  <span className="op-notif-label">Connect it to KasaKai</span>
                </div>
                {setup.step === 3 && (
                  <div className="op-discord-step-body">
                    <ConnectStep busy={busy} available={status.available} locked={false} onConnect={connect}
                      onBack={() => setSetup({ path: "new", step: 2 })} />
                  </div>
                )}
              </li>
            </ol>
          )}

          {!status.locked && setup.path === "new" && (
            <button type="button" className="op-discord-link" onClick={() => setSetup({ path: "has", step: 3 })}>
              I already have Discord, skip to connecting
            </button>
          )}
        </>
      )}

      {status && status.connected && (
        <>
          <div className="op-discord-row">
            <div className="op-discord-who">
              {status.avatarUrl
                // eslint-disable-next-line @next/next/no-img-element
                ? <img src={status.avatarUrl} alt="" className="op-discord-avatar" />
                : <span className="op-discord-avatar placeholder">💬</span>}
              <div>
                <div className="op-notif-label">Connected as {status.username || "your Discord account"}</div>
                <div className="op-notif-desc">
                  {status.inGuild ? "In the KasaKai server" : "Not in the KasaKai server"}
                </div>
              </div>
            </div>
            {status.forumUrl && status.inGuild && (
              <a className="op-discord-btn" href={status.forumUrl} target="_blank" rel="noopener noreferrer">
                Open my games in Discord
              </a>
            )}
          </div>
          {status.inGuild && (
            <p className="op-lock-note">
              On your phone this opens the Discord app. Your games are in your own forum; allow Discord
              notifications on your phone so its pings reach you.
            </p>
          )}

          {(status.lastError || !status.inGuild) && (
            <div className="op-discord-notice warn">
              {status.lastError ? errorAdvice(status.lastError) : "You left the KasaKai server, so your forum is out of reach."}
              <div className="op-discord-actions">
                <button type="button" className="op-photo-btn" onClick={connect} disabled={busy !== null}>
                  {busy === "connect" ? "Opening Discord…" : "Rejoin"}
                </button>
              </div>
            </div>
          )}

          <div className="op-discord-section">
            <div className="op-label">When to @mention me</div>
            <div className="op-discord-choices" role="radiogroup" aria-label="When to mention me on Discord">
              {MENTION_OPTIONS.map((o) => (
                <button
                  key={o.value}
                  type="button"
                  role="radio"
                  aria-checked={status.mentions === o.value}
                  className={`op-discord-choice ${status.mentions === o.value ? "on" : ""}`}
                  onClick={() => setMentions(o.value)}
                  disabled={busy !== null}
                >
                  <span className="op-notif-label">{o.label}</span>
                  <span className="op-notif-desc">{o.desc}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="op-discord-actions">
            {confirmDisconnect ? (
              <>
                <span className="op-notif-desc">
                  You&apos;ll lose access to your forum and posts stop updating. It&apos;s kept, so reconnecting brings it back.
                </span>
                <button type="button" className="op-discord-danger" onClick={disconnect} disabled={busy !== null}>
                  {busy === "disconnect" ? "Disconnecting…" : "Yes, disconnect"}
                </button>
                <button type="button" className="op-photo-btn" onClick={() => setConfirmDisconnect(false)} disabled={busy !== null}>
                  Keep it
                </button>
              </>
            ) : (
              <button type="button" className="op-discord-danger" onClick={() => setConfirmDisconnect(true)} disabled={busy !== null}>
                Disconnect
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

// The Connect button, with what to expect on the other side: the one place a
// first-timer gets lost is Discord asking them to log in again in the browser.
function ConnectStep({ busy, available, locked, onConnect, onBack }: {
  busy: string | null;
  available: boolean;
  locked: boolean;
  onConnect: () => void;
  onBack?: () => void;
}) {
  return (
    <div className="op-discord-section">
      <p className="op-notif-desc">
        Discord opens and may ask you to log in with your Discord email and password. Then tap{" "}
        <b>Authorise</b>, and you&apos;re brought straight back here. We add you to the KasaKai server and set
        up your forum.
      </p>
      <div className="op-discord-actions">
        <button type="button" className="op-discord-btn" onClick={onConnect} disabled={busy !== null || !available}>
          {busy === "connect" ? "Opening Discord…" : locked ? "Reconnect Discord" : "Connect Discord"}
        </button>
        {onBack && (
          <button type="button" className="op-photo-btn" onClick={onBack} disabled={busy !== null}>
            Back
          </button>
        )}
      </div>
    </div>
  );
}
