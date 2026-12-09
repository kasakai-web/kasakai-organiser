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
    load().then(() => { if (result) setNotice(RESULTS[result] || RESULTS.error); });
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
            Get a private forum in the KasaKai Discord server where every game you run or co-organise
            is a post that updates itself: players, waitlist, money collected and check-ins. You&apos;re
            @mentioned only when something needs you.
          </p>
          <p className="op-lock-note">
            Only you and the KasaKai team can see your forum. Connecting adds you to the KasaKai server.
            {status.locked && " Reconnecting brings back your forum and its history."}
          </p>
          <div className="op-discord-actions">
            <button type="button" className="op-discord-btn" onClick={connect} disabled={busy !== null || !status.available}>
              {busy === "connect" ? "Opening Discord…" : status.locked ? "Reconnect Discord" : "Connect Discord"}
            </button>
          </div>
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
                Open my forum
              </a>
            )}
          </div>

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
