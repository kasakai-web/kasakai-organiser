"use client";

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import "./GameCard.css";
import {Lock,Calendar,Star,Clock,MapPin,Users,Trophy,CheckCircle2,Timer,ChevronDown,Pencil,RefreshCw,TriangleAlert,Undo2,CircleCheck,CircleX,CircleCheckBig, UserPlus,History,Award,Repeat,Zap,} from "lucide-react";
import { filledCount } from "@/utils/playerCount";
import type { HostInfo } from "@/utils/hosts";
import { CopyGameLinkButton } from "@/components/dashboard/CopyGameLinkButton";

interface GameCardProps {
  game: any;
  variant?: "upcoming" | "past";
  isMenuOpen: boolean;
  onToggleMenu: () => void;
  onPlayers: () => void;
  onComplete: () => void;
  onEdit?: () => void;
  onConfirm?: () => void;
  onWithdraw?: () => void;
  onCancel?: () => void;
  onSOS?: () => void;
  onSwitch?: () => void;
  onInvite?: () => void;
  onManageCoOrgs?: () => void;
  onTeamHistory?: () => void;
  /** Every SOS this game sent — who, when, and who joined. Read-only. */
  onSosHistory?: () => void;
  /** Ask one of your approved hosts to run this game without playing. */
  onFacilitators?: () => void;
  /** Set when the game was created by a recurring schedule — that schedule's name. */
  seriesName?: string;
}

const getStatusConfig = (status: string) => {
  switch (status?.toLowerCase()) {
    case "confirmed":
      return {
        icon: <CheckCircle2 size={42} />,
        label: "CONFIRMED",
        className: "confirmed",
      };

    case "starting soon":
    case "tentative":
      return {
        icon: <Timer size={42} />,
        label: "STARTING SOON",
        className: "starting-soon",
      };

    case "completed":
      return {
        icon: <CheckCircle2 size={42} />,
        label: "COMPLETED",
        className: "completed",
      };

    case "cancelled":
      return {
        icon: <CircleX size={42} />,
        label: "CANCELLED",
        className: "cancelled",
      };

    default:
      return {
        icon: <Trophy size={42} />,
        label: "OPEN",
        className: "open",
      };
  }
};

// Where a played game stands — the backend's `postGame` (utils/postGameState.js).
// `cta` is the one thing left to do, offered beside Actions so it is never
// buried in the menu.
type PostGameState = "in_progress" | "needs_decision" | "attendance_review" | "ratings_pending" | "done" | "archived";
const POST_GAME_BADGE: Partial<Record<PostGameState, { label: string; className: string; title: string }>> = {
  in_progress:       { label: "Completing soon",    className: "info",      title: "Will be completed automatically 30 minutes after it ends" },
  needs_decision:    { label: "Needs a decision",   className: "attention", title: "Never confirmed, so it was not completed automatically — complete it if it was played, or cancel it to refund the players" },
  attendance_review: { label: "Review attendance",  className: "attention", title: "Attendance has not been confirmed" },
  ratings_pending:   { label: "Ratings pending",    className: "attention", title: "Some players who played have not been rated for this game" },
  done:              { label: "All done",           className: "done",      title: "Attendance confirmed and every player rated" },
};

const KNOWN_FORMATS = ["5v5", "6v6", "7v7", "8v8", "9v9", "11v11"];

const getFormatClass = (format: string) => {
  const key = (format || "").toLowerCase().replace(/\s+/g, "");
  return KNOWN_FORMATS.includes(key) ? `format-${key}` : "format-default";
};

const formatTime = (d: Date) =>
  d
    .toLocaleTimeString("en-IN", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "Asia/Kolkata",
    })
    .toUpperCase();

function GameCard({game,variant = "upcoming",isMenuOpen,onToggleMenu,onPlayers,onEdit,onConfirm,onWithdraw,onCancel,onSwitch,onSOS,onComplete,onInvite,onManageCoOrgs,onTeamHistory,onSosHistory,onFacilitators,seriesName,
}: GameCardProps) {
  const status = getStatusConfig(game.status);
  const isPast = variant === "past";

  // Caller's role on this game. Missing → treat as owner (own games / legacy).
  const role: "owner" | "edit" | "view" = game.myRole || "owner";
  const isOwner = role === "owner";
  // Edit co-organisers have the same powers as the owner — cancelling the game and
  // managing its co-organisers included. Only the badge distinguishes them.
  const canEditGame = role === "owner" || role === "edit";
  const isViewer = role === "view";
  const presentCount =game.registrations?.filter((r: any) => r.attended === "present").length || 0; 

  const isPrivate = game.visibility === "private";

  const postGame: { state: PostGameState; ratingsPending: number } | null = isPast ? game.postGame ?? null : null;
  const postGameBadge = postGame ? POST_GAME_BADGE[postGame.state] : undefined;
  const autoCompleted = game.completedBy === "auto" && !game.attendanceMarked;
  const postGameCta = !canEditGame || !postGame
    ? null
    : postGame.state === "needs_decision"
      ? "Complete"
      : postGame.state === "attendance_review"
        ? "Review attendance"
        : postGame.state === "ratings_pending"
          ? `Rate ${postGame.ratingsPending} player${postGame.ratingsPending === 1 ? "" : "s"}`
          : null;

  // Actionable join requests awaiting the organiser's decision (public & private).
  const pendingCount = (game.invitations || []).filter((i: any) => i.status === "pending").length;
  // Teams were announced at least once. `teamsPublished` flips back to false on
  // a reshuffle, but what was already sent out stays worth reading — so the
  // published-sheet reference, which survives a reshuffle, is what gates this.
  const hasTeamHistory = Boolean(game.publishedTeamSheet);
  // Any SOS sent — by an organiser or an automatic wave. The count is sends,
  // not messages: every row of one send shares its timestamp.
  const sosSends = new Set((game.sosLog || []).map((r: any) => r.sentAt)).size;
  const hasSosHistoryEntry = sosSends > 0 || (game.autoSosState?.waves?.length ?? 0) > 0;

  const isClosed = ["completed", "cancelled"].includes(game.status);

  // The automations switched ON for this game, as tags — plus what each one is
  // doing right now. Confirm, cancel and SOS all hang off the two check-ins and
  // do nothing without both, so a switch that is on but cannot act says so
  // rather than reading as working.
  const hasCheckIns = Boolean(game.lifecycle?.firstCheckAt && game.lifecycle?.secondCheckAt);
  const needsCheckIns = " — but it needs both check-in times set, so it won't run";
  const automationTags: { key: string; label: string; tone: "on" | "warn" | "bad" | "off"; hint: string }[] = [];
  if (game.lifecycle?.autoConfirmOnMin === true) {
    automationTags.push(
      game.status === "confirmed"
        ? { key: "confirm", label: "Auto-confirm · done", tone: "off", hint: "Auto-confirm at minimum was on — the game is confirmed now" }
        : hasCheckIns
          ? { key: "confirm", label: "Auto-confirm", tone: "on", hint: "Confirms by itself from the 1st check-in, the moment the minimum players are in" }
          : { key: "confirm", label: "Auto-confirm ⚠", tone: "warn", hint: `Auto-confirm at minimum is on${needsCheckIns}` }
    );
  }
  if (game.lifecycle?.automationEnabled === true) {
    automationTags.push(
      game.lifecycle?.secondCheckDoneAt
        ? { key: "cancel", label: "Auto-cancel · passed", tone: "off", hint: "Auto-cancel was on — the 2nd check-in has passed and the game survived it" }
        : hasCheckIns
          ? { key: "cancel", label: "Auto-cancel", tone: "on", hint: "Cancels and refunds everyone at the 2nd check-in if the game is below every playable minimum" }
          : { key: "cancel", label: "Auto-cancel ⚠", tone: "warn", hint: `Auto-cancel is on${needsCheckIns}` }
    );
  }
  if (game.autoTeamDistribution !== false) {
    const at = game.autoTeams || {};
    const announced = Boolean(game.publishedTeamSheet || at.sentAt);
    automationTags.push(
      at.failedAt && at.failReason
        ? { key: "teams", label: "Auto teams · failed", tone: "bad", hint: `Teams couldn't be sent automatically: ${at.failReason}. It retries every 10 minutes.` }
        : announced && !game.teamsPublished && !at.awaitingPublish
          ? { key: "teams", label: "Auto teams · paused", tone: "warn", hint: "The teams were changed after they went out and the change isn't published — automatic updates wait until you publish or go back" }
          : at.promptedAt && !announced
            ? { key: "teams", label: "Auto teams · your call", tone: "warn", hint: "The last call came below the minimum, so the teams weren't sent — open Players to send them with whoever is in" }
            : announced
              ? { key: "teams", label: "Auto teams · sent", tone: "on", hint: "Teams have gone out; later joins and leaves are handled automatically" }
              : { key: "teams", label: "Auto teams", tone: "on", hint: "Builds and sends the teams by itself once the game is confirmed and full, or at the last call" }
    );
  }
  if (game.autoSos === true) {
    const waves = (game.autoSosState?.waves || []).filter((w: any) => w.status === "sent").length;
    automationTags.push(
      hasCheckIns
        ? {
            key: "sos", label: waves > 0 ? `Auto SOS · ${waves} sent` : "Auto SOS", tone: "on",
            hint: `Sends SOS to relevant players while the game is below its minimum${waves > 0 ? ` — ${waves} wave${waves === 1 ? "" : "s"} sent so far` : ""}`,
          }
        : { key: "sos", label: "Auto SOS ⚠", tone: "warn", hint: `Automatic SOS is on${needsCheckIns}` }
    );
  }
  // Every live game can be invited to — public games are browsable AND invitable,
  // so the entry (invite + manage link + requests) is offered until the game closes.
  const showInvite = !isClosed;

  // Host spots and who is running the game on the day (the backend's hostInfo).
  const hostInfo: HostInfo | undefined = game.hostInfo;
  const liveFacilitators = (game.facilitators || []).filter(
    (f: any) => f.status === "invited" || f.status === "accepted"
  ).length;
  const hostLine = hostInfo && (hostInfo.enabled || hostInfo.runBy?.length)
    ? [
        hostInfo.enabled
          ? `Host spots ${hostInfo.filled}/${hostInfo.total}${hostInfo.released ? " · opened to all" : hostInfo.held ? ` · ${hostInfo.held} held` : ""}`
          : null,
        hostInfo.runBy?.length
          ? `Run by ${hostInfo.runBy.map((r) => `${r.name}${r.role === "facilitator" ? " (facilitator)" : ""}`).join(", ")}`
          : null,
      ].filter(Boolean).join(" · ")
    : null;

  const gDay = new Date(game.scheduledAt).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata"});
  const fmt = (value: string | Date) => {
    const dt = new Date(value);

    const time = dt.toLocaleTimeString("en-IN", {
      timeZone: "Asia/Kolkata",
      hour: "2-digit",
      minute: "2-digit",
    });

    return dt.toLocaleDateString("en-IN", {
      timeZone: "Asia/Kolkata",
    }) === gDay
      ? time
      : `${dt.toLocaleDateString("en-IN", {
          timeZone: "Asia/Kolkata",
          day: "2-digit",
          month: "short",
        })}, ${time}`;
  };

  const venue = [game.turf?.name, game.turf?.address?.city]
    .filter(Boolean)
    .join(", ");

  const scheduledDate = game.scheduledAt ? new Date(game.scheduledAt) : null;
  const date = scheduledDate
    ? `${scheduledDate.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" })} • ${formatTime(scheduledDate)}`
    : "";

  const reportTime =
    scheduledDate && game.reportingMinsBeforeGame > 0
      ? formatTime(
          new Date(
            scheduledDate.getTime() - game.reportingMinsBeforeGame * 60000,
          ),
        )
      : null;

  const endTime = game.endsAt ? formatTime(new Date(game.endsAt)) : null;

  const fee = game.feeInPaise ? game.feeInPaise / 100 : 0;
  // The early-bird ladder's first (cheapest) tier, as the organiser set it.
  const tier1: { pricePaise: number; seats: number; sold?: number } | undefined = game.pricing?.tiers?.[0];
  const maxPlayers = game.totalSlots;
  const players = filledCount(game);
  const type = game.allowSizeChange ? "Flexible" : "Fixed";

  const dropdownRef = useRef<HTMLDivElement>(null);
  const [openUpward, setOpenUpward] = useState(false);

  useLayoutEffect(() => {
    if (!isMenuOpen) {
      setOpenUpward(false);
      return;
    }
    const el = dropdownRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setOpenUpward(rect.bottom > window.innerHeight);
  }, [isMenuOpen]);

  return (
    <div className={`game-card ${status.className}`} data-game-id={game._id}>
      <div className={`status-bar ${status.className}`} />

      <div className="game-left">
        <div className={`status-box ${status.className}`}>
          {status.icon}
          <div className="status-pill">{status.label}</div>
        </div>

        <div className="game-details">
          <div className="title-row">
            <h3>
              {game.title}
              {/* The link players open to join — one tap, without leaving for
                  the player app to fetch it. Inside the heading so it stays
                  glued to the last word when a long title wraps on a phone.
                  Upcoming games only: a played or cancelled game has nothing
                  left to join. */}
              {!isPast && !isClosed && (
                <CopyGameLinkButton
                  game={game}
                  onFixLink={canEditGame && onInvite ? onInvite : undefined}
                />
              )}
            </h3>
            {isPrivate && <Lock size={17} />}
            {seriesName && (
              <span className="series-badge" title="Created by this recurring schedule">
                <Repeat size={11} /> {seriesName}
              </span>
            )}
            {!isOwner && (
              <span
                className={`co-org-badge ${role}`}
                title={
                  isViewer
                    ? "You are a co-organiser with view (read-only) access"
                    : "You are a co-organiser with edit access — full control of this game"
                }
              >
                Co-organiser · {isViewer ? "View" : "Edit"}
              </span>
            )}
            {postGameBadge && (
              <span className={`postgame-state ${postGameBadge.className}`} title={postGameBadge.title}>
                {postGameBadge.label}
              </span>
            )}
            {autoCompleted && (
              <span className="postgame-state info" title="Completed by KasaKai 30 minutes after the game ended, with every player assumed present">
                Auto-completed
              </span>
            )}
          </div>

          <div className="detail-row">
            <MapPin size={15} />
            <span>{venue}</span>
          </div>

          <div className="detail-row">
            <Calendar size={15} />
            <span>{date}</span>
          </div>

          {reportTime && !isPast && (
            <div className="detail-row">
              <Clock size={15} />
              <span>
                Report {reportTime}
                {endTime ? ` • Ends ${endTime}` : ""}
              </span>
            </div>
          )}

          {!isPast &&
            (game.lifecycle?.firstCheckAt || game.lifecycle?.secondCheckAt) && (
              <div
                className="detail-row"
                title="Automatic confirmation check-in times"
              >
                <CircleCheckBig size={15} />
                <span>
                  1st{" "}
                  {game.lifecycle?.firstCheckAt &&
                    fmt(game.lifecycle.firstCheckAt)}
                  {game.lifecycle?.secondCheckAt &&
                    ` • 2nd ${fmt(game.lifecycle.secondCheckAt)}`}
                </span>
              </div>
            )}

          {!isPast && !isClosed && (
            <div className="detail-row automation-row" title="What KasaKai does on its own for this game. Change these by editing the game.">
              <Zap size={15} />
              <span className="automation-chips">
                {automationTags.length === 0 ? (
                  <span className="auto-chip off" title="Nothing runs by itself on this game — every step is yours">
                    No automation
                  </span>
                ) : (
                  automationTags.map((a) => (
                    <span key={a.key} className={`auto-chip ${a.tone}`} title={a.hint}>
                      {a.label}
                    </span>
                  ))
                )}
              </span>
            </div>
          )}

          {hostLine && (
            <div className="detail-row" title="Host spots and who is running this game on the day">
              <Award size={15} />
              <span>{hostLine}</span>
            </div>
          )}
        </div>
      </div>

      <div className="game-stats">
        <div className="stat">
          <span>FORMAT</span>

          <div className={`badge ${getFormatClass(game.format)}`}>
            {game.format}
          </div>

          <small>{type}</small>
        </div>

        <div className="stat">
          <span>FEE</span>

          <strong>₹{fee}</strong>

          {tier1 && (
            <>
              <div className="ladder-badge">Ladder pricing</div>
              <small title={`${tier1.sold || 0} sold`}>
                Tier 1: ₹{tier1.pricePaise / 100} × {tier1.seats} seats
              </small>
            </>
          )}
        </div>

        <div className="stat">
          <span>PLAYERS</span>

          <strong className="players">
            <Users size={16} />
            {players}/{maxPlayers}
          </strong>
        </div>

        {isPast && (
          <div className="stat stat-postgame">
            <span>RESULT</span>

            {game.status === "completed" ? (
              <div className="postgame-mini">
                <div className="postgame-mini-row">
                  <span>Present</span>
                  <b>{presentCount}</b>
                </div>
                <div className="postgame-mini-row">
                  <span>Ratings</span>
                  {/* Against the number who turned up — the count alone never said
                      whether the rating pass was finished. */}
                  <b>
                    {game.playerRatingsCount || 0}
                    {presentCount > 0 && <span style={{ opacity: 0.4 }}>/{presentCount}</span>}
                  </b>
                </div>
                <div className="postgame-mini-row">
                  <span>Feedback</span>
                  <b>{game.feedbackCount || 0}</b>
                </div>
              </div>
            ) : game.status === "cancelled" ? (
              <small className="postgame-mini-status cancelled">
                Cancelled
              </small>
            ) : (
              <small className="postgame-mini-status pending">Pending</small>
            )}
          </div>
        )}
      </div>

      <div className="game-actions">
        {postGameCta && (
          <button type="button" className="postgame-cta" onClick={onComplete}>
            {postGameCta}
          </button>
        )}
        <button
          className={`action-btn ${isMenuOpen ? "active" : ""}`}
          onClick={onToggleMenu}
        >
          Actions
          <ChevronDown size={16} className={isMenuOpen ? "rotate-icon" : ""} />
        </button>

        {isMenuOpen && (
          <div
            ref={dropdownRef}
            className={`actions-dropdown ${openUpward ? "dropdown-up" : ""}`}
          >
            <button
              onClick={onPlayers}
              title="View Players"
              className="view-players"
            >
              <Users size={16} />
              Players
            </button>

            {/* Read-only, so co-organisers with view access get it too */}
            {hasTeamHistory && onTeamHistory && (
              <button
                onClick={onTeamHistory}
                title="What the players were told, and when"
                className="team-history-item"
              >
                <History size={16} />
                Team history
              </button>
            )}

            {/* Read-only too: who each SOS went to, when, and who joined */}
            {hasSosHistoryEntry && onSosHistory && (
              <button
                onClick={onSosHistory}
                title="Who each SOS went to, when, and who joined"
                className="sos-history-item"
              >
                <TriangleAlert size={16} />
                SOS history
                {sosSends > 0 && <span>{sosSends}</span>}
              </button>
            )}

            {isPast ? (
              <>
                {canEditGame && !["completed", "cancelled"].includes(game.status) && (
                  <button
                    onClick={onComplete}
                    className="complete-event"
                    title="Complete Game & Rate Players"
                  >
                    <CircleCheck size={16} />
                    Complete
                  </button>
                )}

                {canEditGame && game.status === "completed" && !game.attendanceMarked && (
                  <button onClick={onComplete}>
                    <CircleCheck size={16} />
                    Mark Attendance
                  </button>
                )}

                {game.status === "completed" && game.attendanceMarked && (
                  <button
                    onClick={onComplete}
                    title="View/Edit Ratings"
                    className="ratings"
                  >
                    <Star size={16} />
                    Ratings
                  </button>
                )}

                {/* A game that was never confirmed may never have been played —
                    cancelling it refunds everyone, which completing would rule out. */}
                {canEditGame && onCancel && !["completed", "cancelled"].includes(game.status) && (
                  <button className="danger-item" onClick={onCancel} title="Cancel Game & refund players">
                    <CircleX size={16} />
                    Cancel
                  </button>
                )}
              </>
            ) : (
              <>
                {canEditGame && onEdit && (
                  <button
                    onClick={onEdit}
                    title="Edit Event"
                    className="edit-item"
                  >
                    <Pencil size={16} />
                    Edit Event
                  </button>
                )}

                {canEditGame && showInvite &&
                      <>
                      <button
                        className="invite-item"
                        onClick={onInvite}
                        title="Invite players & manage requests"
                        style={{ position: "relative" }}
                      >
                      <UserPlus size={16} />
                      Invite{pendingCount > 0 && <span>{pendingCount}</span>}
                      </button>
                      </>
                 }

                {canEditGame && ["open", "tentative"].includes(game.status) && onConfirm && (
                  <button
                    className="confirm-item"
                    onClick={onConfirm}
                    title="Confirm Game"
                  >
                    <CheckCircle2 size={16} />
                    Confirm
                  </button>
                )}

                {canEditGame &&
                  ["open", "tentative", "confirmed"].includes(game.status) &&
                  game.alternateFormats?.length > 0 &&
                  !game.lifecycle?.switchedAt &&
                  onSwitch && (
                    <button onClick={onSwitch}>
                      <RefreshCw size={16} />
                      Switch Format
                    </button>
                  )}

                {canEditGame &&
                  ["open", "tentative", "confirmed"].includes(game.status) &&
                  onSOS && (
                    <button
                      className="sos-item"
                      onClick={onSOS}
                      title="Send SOS to venue regulars"
                    >
                      <TriangleAlert size={16} />
                      SOS
                    </button>
                  )}

                {canEditGame && game.organiserIsPlaying && onWithdraw && (
                  <button
                    className="withdraw-item"
                    onClick={onWithdraw}
                    title="Withdraw from game"
                  >
                    <Undo2 size={16} />
                    Withdraw
                  </button>
                )}

                {canEditGame &&
                  !["cancelled", "completed"].includes(game.status) &&
                  new Date(game.scheduledAt) <= new Date() && (
                    <button onClick={onComplete}>
                      <CircleCheck size={16} />
                      Complete
                    </button>
                  )}

                {/* Facilitators: approved hosts asked to run the game without a spot */}
                {canEditGame && onFacilitators && !isClosed && (
                  <button
                    className="co-org-item"
                    onClick={onFacilitators}
                    title="Ask one of your hosts to run this game"
                  >
                    <Award size={16} />
                    Facilitators
                    {liveFacilitators > 0 && <span>{liveFacilitators}</span>}
                  </button>
                )}

                {/* Co-organiser management — owner and edit co-organisers */}
                {canEditGame && onManageCoOrgs && (
                  <button
                    className="co-org-item"
                    onClick={onManageCoOrgs}
                    title="Manage co-organisers"
                  >
                    <UserPlus size={16} />
                    Co-organisers
                    {game.coOrganisers?.length > 0 && <span>{game.coOrganisers.length}</span>}
                  </button>
                )}

                {canEditGame && onCancel && (
                  <button
                    className="danger-item"
                    onClick={onCancel}
                    title="Cancel Game"
                  >
                    <CircleX size={16} />
                    Cancel
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export default GameCard;
