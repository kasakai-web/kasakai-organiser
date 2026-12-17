"use client";

import { useOrgPermission } from "@/components/OrgPermissions";
import  { useState, useEffect, useCallback, useRef } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { EditEventModal } from "@/components/dashboard/EditEventModal";
import { PlayerDetailsModal } from "@/components/dashboard/PlayerDetailsModal";
import { PostGameModal } from "@/components/dashboard/PostGameModal";
import { LifecycleAlertModal, undismissAlerts } from "@/components/dashboard/LifecycleAlertModal";
import { ConfirmationModal } from "@/components/ui/ConfirmationModal";
import { Toast, useToast } from "@/components/ui/Toast";
import { buildApiUrl, clearSession, getSession, resolveImageUrl } from "@/utils/api";
import { useAuthGuard } from "@/hooks/useAuthGuard";
import { useAutoRefresh } from "@/hooks/useAutoRefresh";
import { usePlayerSearch, type PlayerSearchResult } from "@/hooks/usePlayerSearch";
import "@/app/dashboard/organizer-dashboard.css";
import GameCard from "@/components/dashboard/GameCard/GameCard";
import CoOrganiserModal from "@/components/dashboard/CoOrganiserModal";
import FacilitatorsModal from "@/components/dashboard/FacilitatorsModal";
import { TeamSheetHistory } from "@/components/dashboard/TeamSheetHistory";
import { SosHistory, hasSosHistory } from "@/components/dashboard/SosHistory/SosHistory";
import { ListQuickAdd, SaveAsList, pickedKey } from "@/components/playerLists/ListQuickAdd";
import { addFromList, defaultListName, listsUsed, removeList } from "@/utils/playerLists";
import { PlannedGameCard } from "@/components/dashboard/PlannedGameCard";
import { mergePlanned } from "@/utils/mergePlanned";
import { OccurrenceEditModal, OccurrenceMoveModal } from "@/components/dashboard/OccurrenceModals";
import {
  getUpcomingPreview, getSeries, updateOccurrence, skipOccurrence, createGameForOccurrence, prettyClock, prettyDateFull,
  type PlannedGamePreview, type RecurringSeries, type SeriesOccurrence,
} from "@/utils/recurring";
import { inviteLinkUrl } from "@/utils/gameLink";

// Organiser id → name for one game (owner + co-organisers), so the Players
// modal can say WHICH organiser removed someone. my-games populates both; the
// write endpoints do not, and an id that cannot be named is simply left unnamed.
function organiserNamesOf(game: any): Map<string, string> {
  const names = new Map<string, string>();
  const add = (o: any) => {
    if (o && typeof o === "object" && o._id && o.name) names.set(String(o._id), o.name);
  };
  add(game?.organiser);
  (game?.coOrganisers || []).forEach((c: any) => add(c?.organiser));
  return names;
}


// Upcoming and Past are two routes over one board: /dashboard/organizer/[id]
// and /dashboard/organizer/[id]/past-events. They share the filter bar and
// every modal, so they are one component told which half to show rather than
// two copies that would drift. Each asks the server for ONLY its half
// (`?scope=`), so landing on the dashboard never downloads the organiser's
// whole history — and each half arrives a page at a time.
export type GamesView = "upcoming" | "past";

// How many games the server sends per page. Both views are paged server-side,
// filters included — see getOrganiserGames. Small on purpose: a game card
// carries its whole roster, so ten is what a phone can paint without a stall.
const PAGE_SIZE = 10;

// "2h ago" for the SOS log — an organiser about to send again is asking how long
// ago the last ask went out, not the wall-clock time it happened.
const timeAgo = (value: string | Date) => {
  const mins = Math.round((Date.now() - new Date(value).getTime()) / 60000);
  if (!Number.isFinite(mins)) return "";
  if (mins < 1)  return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24)  return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  return days === 1 ? "yesterday" : `${days}d ago`;
};

// Each view has its own natural reading order: Upcoming starts with the next
// fixture, Past starts with the one just played — that most recent game is what
// an organiser opens the page for (attendance, ratings, settlement).
// The Past Events groups, in the order the work happens. Counts come from the
// server (`postGame` on the my-games response), as does the filtering.
type PostGameGroup = "needs_decision" | "attendance_review" | "ratings_pending" | "done";
type PostGameSummary = { counts: Record<string, number>; attention: number; windowDays: number };
const POST_GAME_GROUPS: { key: PostGameGroup; label: string; hint: string; attention: boolean }[] = [
  { key: "needs_decision",    label: "Needs a decision",  attention: true,  hint: "Never confirmed, so not completed automatically — complete or cancel" },
  { key: "attendance_review", label: "Attendance review", attention: true,  hint: "Attendance not confirmed yet — auto-completed games have everyone assumed present" },
  { key: "ratings_pending",   label: "Ratings pending",   attention: true,  hint: "Some players who played are not rated for this game" },
  { key: "done",              label: "All done",          attention: false, hint: "Nothing left to do" },
];

const DEFAULT_SORT: Record<GamesView, string> = { upcoming: 'date-asc', past: 'date-desc' };

// Upcoming's "Show" switch: live games, planned recurring games, or both.
type ShowKind = "all" | "live" | "planned";
const SHOW_KIND_KEY = "kk-upcoming-show";
// Statuses a game on Upcoming can actually have — completed and cancelled games
// are never shown there, so offering them only produces an empty list.
const STATUS_OPTIONS: Record<GamesView, { value: string; label: string }[]> = {
  upcoming: [
    { value: "open", label: "Open" },
    { value: "tentative", label: "Tentative" },
    { value: "confirmed", label: "Confirmed" },
  ],
  past: [
    { value: "open", label: "Open" },
    { value: "tentative", label: "Tentative" },
    { value: "confirmed", label: "Confirmed" },
    { value: "completed", label: "Completed" },
    { value: "cancelled", label: "Cancelled" },
  ],
};

// Paged fetches can overlap by a row when games move between pages (a game
// finishing pushes everything down one), so a merge keeps the first copy.
const dedupeById = (list: any[]) => {
  const seen = new Set<string>();
  return list.filter((g) => (seen.has(g._id) ? false : (seen.add(g._id), true)));
};

export default function OrganiserGamesBoard({ view }: { view: GamesView }) {
  const createPerm = useOrgPermission("createGames");
  const canCreate = createPerm.on && !createPerm.atLimit;
  const router = useRouter();
  const routeParams = useParams<{ id?: string | string[] }>();
  const organiserId = Array.isArray(routeParams?.id) ? routeParams.id[0] : routeParams?.id;
  const { isAuthorized } = useAuthGuard({
    requiredRole: "organiser",
    routeUserId: organiserId,
    redirectTo: "/login?role=organiser",
  });
  const [showEditModal, setShowEditModal] = useState(false);
  const [showPlayersModal, setShowPlayersModal] = useState(false);
  const [showCancelModal, setShowCancelModal] = useState(false);
  // SOS: `regulars` is the venue-regulars SUGGESTION pool (tap to add back),
  // `recipients` is who the SOS actually goes to — seeded from the regulars but
  // freely added to (search) and removed from before sending.
  const [sosModal, setSosModal] = useState<null | {
    gameId: string;
    gameTitle: string;
    loading: boolean;
    sending?: boolean;
    error?: string;
    regulars:   { id?: string; name: string; games: number; phone: string }[];
    // `lists` = the saved Player Lists that put this person here; `manual` = also
    // picked some other way, so un-ticking a list leaves them in.
    recipients: { id: string; name: string; sub?: string; games?: number; lists?: string[]; manual?: boolean }[];
    // Every SOS this game has already sent, newest first — the record of who was
    // asked, when, and whether WhatsApp carried it.
    log:        { id?: string; playerId?: string | null; name: string; phone?: string; sentAt: string; sentByName?: string | null; whatsapp: string }[];
    // Player ids holding a seat right now: a logged recipient who is in this set
    // answered the call, which is the only measure of whether an SOS worked.
    seated:     string[];
    // Send = pick recipients and send (the default); History = every SOS this
    // game has sent and what came of it (components/dashboard/SosHistory).
    tab?:       "send" | "history";
    // The card says this game has sent an SOS (or had an automatic wave), so
    // the History tab is worth offering before the log has even loaded.
    hasHistory?: boolean;
  }>(null);
  // Private-game invitations
  const [inviteGameId, setInviteGameId] = useState<string | null>(null);
  const [inviteRegulars, setInviteRegulars] = useState<{ id?: string; name: string; phone: string; games: number }[]>([]);
  const [inviteRegLoading, setInviteRegLoading] = useState(false);
  const [inviteRows, setInviteRows] = useState<{ name: string; phone?: string; playerId?: string; lists?: string[]; manual?: boolean }[]>([]);
  const [inviteName, setInviteName] = useState("");
  const [invitePhone, setInvitePhone] = useState("");
  const [inviteSending, setInviteSending] = useState(false);
  const [inviteActionId, setInviteActionId] = useState<string | null>(null);
  // Player-search typeaheads (debounced, abort-on-keystroke) — one per modal.
  const inviteFind = usePlayerSearch(!!inviteGameId);
  const sosFind    = usePlayerSearch(!!sosModal);
  // Shared invite-link management
  const [linkBusy, setLinkBusy] = useState(false);
  const [maxJoinsInput, setMaxJoinsInput] = useState<string>("");
  const [showPostGameModal, setShowPostGameModal] = useState(false);
  const [postGameTarget, setPostGameTarget] = useState<any>(null);
  const [coOrgGame, setCoOrgGame] = useState<any>(null);
  const [facilitatorGame, setFacilitatorGame] = useState<any>(null);
  const [teamHistoryGame, setTeamHistoryGame] = useState<any>(null);
  // SOS history opened straight from the card menu — read-only, so view
  // co-organisers and finished games get it too (the SOS modal itself is
  // edit-only and live games only).
  const [sosHistoryGame, setSosHistoryGame] = useState<any>(null);
  const [cancelTargetGame, setCancelTargetGame] = useState<any>(null);
  const [cancelMessage, setCancelMessage] = useState("");
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [selectedGame, setSelectedGame] = useState<any>(null);
  const [confirmVisible, setConfirmVisible] = useState(false);
  const [confirmMessage, setConfirmMessage] = useState<string | null>(null);
  const [confirmLabel, setConfirmLabel]     = useState("Confirm");
  const confirmActionRef = useRef<null | (() => Promise<void>)>(null);
  const [games, setGames] = useState<any[]>([]);
  // Both halves' sizes, for the tab badges — the other half's games are never
  // fetched, so its count has to come from the server.
  const [scopeCounts, setScopeCounts] = useState<{ upcoming: number; past: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [modalRefreshing, setModalRefreshing] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [relativeTime, setRelativeTime] = useState("");
  const isFetchingGamesRef = useRef(false);
  // Bumped by every fetch that REPLACES or EXTENDS the list. A response whose
  // number is no longer current was overtaken (the filters changed, or a page
  // was appended) and is dropped rather than painted over newer data.
  const fetchSeqRef = useRef(0);
  const [openMenuGameId, setOpenMenuGameId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterStatus, setFilterStatus] = useState('all');
  const [filterFormat, setFilterFormat] = useState('all');
  // Which schedule a game came from: 'all', 'recurring', 'one-off', or a series
  // id. Applied by the server to live games and here to planned ones.
  const [filterSeries, setFilterSeries] = useState('all');
  // Upcoming only: live games, planned recurring ones, or both. A per-browser
  // preference rather than a filter — someone who never wants the planned strip
  // should not have to switch it off on every visit — so Clear leaves it alone.
  const [showKind, setShowKindState] = useState<ShowKind>('all');
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(SHOW_KIND_KEY);
      if (saved === 'live' || saved === 'planned') setShowKindState(saved);
    } catch { /* storage blocked: default to both */ }
  }, []);
  const setShowKind = (k: ShowKind) => {
    setShowKindState(k);
    // "One-off" is not offered once only planned games show — none are one-off.
    if (k === 'planned') setFilterSeries((cur) => (cur === 'one-off' ? 'all' : cur));
    try { window.localStorage.setItem(SHOW_KIND_KEY, k); } catch { /* not remembered, still applied */ }
  };
  const defaultSort = DEFAULT_SORT[view];
  const [sortBy, setSortBy] = useState(defaultSort);
  // Past Events group (backend utils/postGameState.js). Seeded from
  // ?postGame= so the "game auto-completed" notification lands on its group.
  const [postGameFilter, setPostGameFilter] = useState('all');
  const [postGameSummary, setPostGameSummary] = useState<PostGameSummary | null>(null);
  useEffect(() => {
    const wanted = new URLSearchParams(window.location.search).get('postGame');
    if (view === 'past' && wanted && POST_GAME_GROUPS.some((g) => g.key === wanted)) setPostGameFilter(wanted);
  }, [view]);

  // ?game=<id>: the Discord card's button. Read once (and stripped from the
  // address bar, so a reload does not re-open it); acted on once the list has
  // loaded — see the effect after fetchGames.
  const [focusGameId, setFocusGameId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    const id = new URLSearchParams(window.location.search).get('game');
    return id && /^[a-f0-9]{24}$/i.test(id) ? id : null;
  });
  // The game whose decision pop-up goes first (the one the link was for).
  const [alertFirstId, setAlertFirstId] = useState<string | null>(null);

  // ── Server-side paging ────────────────────────────────────────────────────
  // Both views arrive a page at a time, so the filter bar is applied by the
  // server too — in the browser a search would only look through the pages
  // already scrolled past.
  const [debouncedSearch, setDebouncedSearch] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchQuery), 300);
    return () => clearTimeout(t);
  }, [searchQuery]);
  const listQuery = new URLSearchParams({
    q: debouncedSearch.trim(), status: filterStatus, format: filterFormat, sort: sortBy,
    ...(filterSeries !== 'all' ? { series: filterSeries } : {}),
    ...(view === 'past' && postGameFilter !== 'all' ? { postGame: postGameFilter } : {}),
  }).toString();
  const listQueryRef   = useRef(listQuery);
  const pagesLoadedRef = useRef(1);
  const [paging, setPaging]     = useState<{ hasMore: boolean; total: number } | null>(null);
  const [scopeFormats, setScopeFormats]   = useState<string[] | null>(null);
  const [scopeSeries, setScopeSeries]     = useState<{ _id: string; name: string; status?: string }[]>([]);
  const [refiltering, setRefiltering] = useState(false);
  const [loadingMore, setLoadingMore]   = useState(false);
  // A page that failed to load stops the scroll from asking again (it would
  // retry, and toast, in a loop); the Show more button still works.
  const [autoLoadPaused, setAutoLoadPaused] = useState(false);
  const loadingMoreRef = useRef(false);
  // Games the decision pop-up may need, sent by the server apart from the page
  // (null = an older backend that sends none; the pop-up then reads the page).
  const [alertGames, setAlertGames] = useState<any[] | null>(null);
  // An in-place patch (confirm, switch, withdraw…) must reach the pop-up's
  // copy as well, or a game confirmed from the pop-up but not on the loaded
  // page would keep asking to be confirmed until the next refresh.
  const patchGames = useCallback((fn: (g: any) => any) => {
    setGames((prev) => prev.map(fn));
    setAlertGames((prev) => (prev ? prev.map(fn) : prev));
  }, []);
  const { toast, showToast, hideToast } = useToast();

  // Arriving back from the create-event page: surface its success toast here
  useEffect(() => {
    if (sessionStorage.getItem("kk-game-created")) {
      sessionStorage.removeItem("kk-game-created");
      showToast("success", "Game Created!", "Your event is now live.");
    }
  }, [showToast]);

  // Close an open GameCard actions dropdown when clicking outside it
  useEffect(() => {
    if (!openMenuGameId) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest(".game-actions")) {
        setOpenMenuGameId(null);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [openMenuGameId]);

  const fetchWithLocalFallback = useCallback(
    async (url: string, init?: RequestInit): Promise<Response> => {
      try {
        return await fetch(url, init);
      } catch (err) {
        // On some local setups, localhost can fail while 127.0.0.1 works.
        if (
          err instanceof TypeError &&
          url.includes("localhost")
        ) {
          const fallbackUrl = url.replace("localhost", "127.0.0.1");
          return fetch(fallbackUrl, init);
        }
        throw err;
      }
    },
    []
  );

  const scopeUrl = useCallback((page: number) =>
    `/api/v1/games/organisers/my-games?scope=${view}&page=${page}&limit=${PAGE_SIZE}&${listQueryRef.current}`,
  [view]);

  // Replaces the list — every page already loaded, in
  // parallel, so a background refresh never snatches back what the organiser
  // had scrolled to. `force` is for a filter change, which must not be skipped
  // just because a background poll happens to be in flight.
  const fetchGames = useCallback(async (options?: { silent?: boolean; force?: boolean }) => {
    const silent = options?.silent === true;
    if (isFetchingGamesRef.current && !options?.force) return;
    isFetchingGamesRef.current = true;
    const seq = ++fetchSeqRef.current;
    try { 
      if (!silent) setLoading(true);
      if (!silent) setFetchError(null);
      const { token } = getSession();
      if (!token) {
        if (!silent) setLoading(false);
        clearSession();
        router.replace("/login?role=organiser");
        return;
      }
      
      const pages = pagesLoadedRef.current;
      const responses = await Promise.all(
        Array.from({ length: pages }, (_, i) =>
          fetchWithLocalFallback(buildApiUrl(scopeUrl(i + 1)), {
            headers: {
              "Authorization": `Bearer ${token}`
            }
          })
        )
      );

      for (const res of responses) {
        if (!res.ok) {
          if (res.status === 401 || res.status === 403) {
            clearSession();
            router.replace("/login?role=organiser");
            return;
          }
          const errorText = await res.text();
          throw new Error(`HTTP ${res.status}: ${errorText}`);
        }
      }

      const pagesData = await Promise.all(responses.map((r) => r.json()));
      if (seq !== fetchSeqRef.current) return;
      const failed = pagesData.find((d) => !d.success);
      const data = failed ?? pagesData[pagesData.length - 1];
      
      if (data.success) {
        const nextGames: any[] = dedupeById(pagesData.flatMap((d) => d.data || []));
        setGames(nextGames);
        setScopeCounts(data.counts ?? null);
        setPaging({ hasMore: !!data.hasMore, total: data.total ?? nextGames.length });
        setScopeFormats(Array.isArray(data.formats) ? data.formats : null);
        if (Array.isArray(data.series)) setScopeSeries(data.series);
        setAlertGames(Array.isArray(data.alerts) ? data.alerts : null);
        setPostGameSummary(data.postGame ?? null);
        setFetchError(null);  

        // "lastEvent" pre-fills the create form with the most recently CREATED
        // game. This fetch holds only one half of the organiser's games, so only
        // overwrite the stored one with a newer game — otherwise opening Past
        // Events would swap it for an old fixture.
        if(nextGames.length > 0) 
         {
          const createdOf = (g: any) => new Date(g?.createdAt || g?.scheduledAt || 0).getTime();
          const lastEvent = [...nextGames].sort((a, b) => createdOf(b) - createdOf(a))[0];
          let stored: any = null;
          try { stored = JSON.parse(localStorage.getItem("lastEvent") || "null"); } catch {}
          if (!stored || createdOf(lastEvent) >= createdOf(stored)) {
            localStorage.setItem("lastEvent", JSON.stringify(lastEvent));
          }
          }
        setSelectedGame((prev: any) =>
          prev ? nextGames.find((g) => g._id === prev._id) ?? prev : prev
        );
        setLastUpdated(new Date());
      } else {
        if (!silent) setFetchError(data.message || "Could not load games right now.");
      }
    } catch (error) {
      const msg =
        error instanceof TypeError
          ? "Unable to reach backend. Ensure backend is running on port 5000 and check NEXT_PUBLIC_API_BASE_URL."
          : "Failed to load games. Please try again.";
      if (!silent) setFetchError(msg);
      console.warn("[ORG_DASHBOARD] fetchGames failed:", error);
    } finally {
      if (!silent) setLoading(false);
      if (seq === fetchSeqRef.current) setRefiltering(false);
      isFetchingGamesRef.current = false;
    }
  }, [fetchWithLocalFallback, router, view, scopeUrl, setGames]);

  // Opening the linked game, once the list is in:
  //  - a decision waiting on it → its decision pop-up, first, even if it was
  //    dismissed earlier this session;
  //  - an undecided past game → scrolled to and outlined: its card holds
  //    Complete and Cancel;
  //  - anything else → its players screen, fetched on its own when it is not
  //    on a loaded page.
  useEffect(() => {
    if (!focusGameId || loading) return;
    const id = focusGameId;
    let cancelled = false;
    (async () => {
      const url = new URL(window.location.href);
      if (url.searchParams.has('game')) {
        url.searchParams.delete('game');
        window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
      }
      const deciding = (alertGames || []).some((a) => a._id === id && a.lifecycle?.pendingDecision?.options?.length);
      if (deciding) {
        undismissAlerts(id);
        setAlertFirstId(id);
        setFocusGameId(null);
        return;
      }
      const card = document.querySelector<HTMLElement>(`[data-game-id="${id}"]`);
      if (view === 'past' && card) {
        card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        card.classList.add('game-card--focus');
        setTimeout(() => card.classList.remove('game-card--focus'), 4000);
        setFocusGameId(null);
        return;
      }
      let game = games.find((g) => g._id === id);
      if (!game) {
        const { token } = getSession();
        const res = await fetchWithLocalFallback(
          buildApiUrl(`/api/v1/games/organisers/my-games?scope=${view}&page=1&limit=1&game=${id}`),
          { headers: { Authorization: `Bearer ${token}` } },
        ).catch(() => null);
        const data = res && res.ok ? await res.json().catch(() => null) : null;
        game = data?.data?.[0];
      }
      if (cancelled) return;
      setFocusGameId(null);
      if (game) {
        setSelectedGame(game);
        setShowPlayersModal(true);
      } else {
        showToast("error", "That game isn't here any more", "It may have been deleted, or you no longer run it.");
      }
    })();
    return () => { cancelled = true; };
  }, [focusGameId, loading, alertGames, games, view, fetchWithLocalFallback, showToast]);

  // Appends the next page.
  const hasMorePage = !!paging?.hasMore;
  const loadMore = useCallback(async () => {
    if (loadingMoreRef.current || !hasMorePage) return;
    const { token } = getSession();
    if (!token) { clearSession(); router.replace("/login?role=organiser"); return; }
    loadingMoreRef.current = true;
    setLoadingMore(true);
    // Its own sequence number: a background poll still in flight for the OLD
    // page count would otherwise land after this and drop the page just added.
    const seq = ++fetchSeqRef.current;
    const nextPage = pagesLoadedRef.current + 1;
    try {
      const res  = await fetchWithLocalFallback(buildApiUrl(scopeUrl(nextPage)), { headers: { Authorization: `Bearer ${token}` } });
      const data = await res.json();
      if (seq !== fetchSeqRef.current) return;
      if (!res.ok || !data.success) { setAutoLoadPaused(true); showToast("error", data.message || "Couldn't load more events"); return; }
      setAutoLoadPaused(false);
      pagesLoadedRef.current = nextPage;
      setGames((prev) => dedupeById([...prev, ...(data.data || [])]));
      setScopeCounts(data.counts ?? null);
      setPaging({ hasMore: !!data.hasMore, total: data.total ?? 0 });
      if (Array.isArray(data.alerts)) setAlertGames(data.alerts);
    } catch {
      setAutoLoadPaused(true);
      showToast("error", "Couldn't load more events. Please try again.");
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [hasMorePage, router, fetchWithLocalFallback, scopeUrl, showToast, setGames]);

  // A filter change is a different list: back to page one, fetched now.
  useEffect(() => {
    if (listQueryRef.current === listQuery) return;
    listQueryRef.current = listQuery;
    pagesLoadedRef.current = 1;
    setAutoLoadPaused(false);
    setRefiltering(true);
    fetchGames({ silent: true, force: true });
  }, [listQuery, fetchGames]);

  // The end-of-list sentinel (a callback ref, so the observer below re-attaches
  // when it actually mounts). The observer itself sits after the list is built,
  // because what reaching the end does depends on the visible window.
  const [sentinel, sentinelRef] = useState<HTMLElement | null>(null);

  // Silently re-fetch and update selectedGame (used by modal refresh)
  const refreshSelectedGame = useCallback(async (silent = false) => {
    if (!silent) setModalRefreshing(true);
    try {
      await fetchGames({ silent: true });
    } finally {
      if (!silent) setModalRefreshing(false);
    }
  }, [fetchGames]);

  // Auto-poll every 15 s while the players modal is open
  const modalSilentRefresh = useCallback(() => refreshSelectedGame(true), [refreshSelectedGame]);
  useAutoRefresh(showPlayersModal ? modalSilentRefresh : null, { interval: 15_000 });

  // Keep dashboard data fresh — 20 s poll + focus + visibility
  const silentFetch = useCallback(() => fetchGames({ silent: true }), [fetchGames]);
  useAutoRefresh(isAuthorized ? silentFetch : null, { interval: 20_000 });

  // Recurring games that are planned but not created yet — shown faded under
  // Upcoming, read-only. They change only when a schedule is edited or a game
  // goes live, so a slow poll is plenty. A failure just leaves the strip out:
  // it is context, and must never take the live list down with it.
  const [plannedGames, setPlannedGames] = useState<PlannedGamePreview[]>([]);
  const fetchPlanned = useCallback(async () => {
    try {
      setPlannedGames(await getUpcomingPreview(30));
    } catch {
      /* keep whatever was shown last */
    }
  }, []);
  useEffect(() => {
    if (isAuthorized && view === 'upcoming') fetchPlanned();
  }, [isAuthorized, view, fetchPlanned]);
  useAutoRefresh(isAuthorized && view === 'upcoming' ? fetchPlanned : null, { interval: 120_000 });

  // Per-date changes to a planned game, from its card's Actions menu — the same
  // ones the Recurring page offers (Move, Edit this game, Create now, Cancel
  // this date),
  // through the same modals and the same occurrence endpoints. Each reaches
  // ONE date; the schedule itself is edited on the Recurring page.
  const [plannedBusyId, setPlannedBusyId] = useState<string | null>(null);
  const [movingPlanned, setMovingPlanned] = useState<PlannedGamePreview | null>(null);
  const [skippingPlanned, setSkippingPlanned] = useState<PlannedGamePreview | null>(null);
  // Editing needs what the preview does not carry — the date's current
  // overrides and the schedule's defaults the blanks inherit — so the series is
  // loaded when the organiser asks, not for every card on the board.
  const [editingPlanned, setEditingPlanned] = useState<{
    p: PlannedGamePreview; series: RecurringSeries; occurrence: SeriesOccurrence;
  } | null>(null);

  const runPlanned = async (p: PlannedGamePreview, fn: () => Promise<unknown>, okTitle: string, okSub?: string) => {
    setPlannedBusyId(p.occurrenceId);
    try {
      await fn();
      showToast("success", okTitle, okSub);
      // A move can carry a date inside the go-live window, where the hourly job
      // will create it — refresh both lists so neither shows the old state.
      await fetchPlanned();
      silentFetch();
    } catch (err) {
      const e = err as Error & { code?: string };
      showToast("error", e.code === "HAS_PLAYERS" ? "Players have already joined" : "Couldn't do that", e.message);
    } finally {
      setPlannedBusyId(null);
    }
  };

  // Create the real game now instead of waiting for the go-live time. `force`
  // matches the Recurring page's Create now: it also creates a date held back
  // by a clash, which is why such a date is confirmed first (creatingPlanned).
  const [creatingPlanned, setCreatingPlanned] = useState<PlannedGamePreview | null>(null);
  const createPlannedNow = (p: PlannedGamePreview) =>
    runPlanned(p, () => createGameForOccurrence(p.occurrenceId, true), "Game created", "It's live and open for booking.");

  const openPlannedEdit = async (p: PlannedGamePreview) => {
    setOpenMenuGameId(null);
    setPlannedBusyId(p.occurrenceId);
    try {
      const series = await getSeries(p.series._id);
      const occurrence = (series.occurrences || []).find((o) => o._id === p.occurrenceId);
      if (!occurrence || occurrence.status !== 'planned') {
        // Gone live, skipped or moved off this slot since the board loaded.
        showToast("error", "This date has changed", "Refreshing — try again from the updated card.");
        fetchPlanned();
        silentFetch();
        return;
      }
      setEditingPlanned({ p, series, occurrence });
    } catch (err) {
      showToast("error", "Couldn't open this game", err instanceof Error ? err.message : undefined);
    } finally {
      setPlannedBusyId(null);
    }
  };

  // Real-time: re-fetch whenever a socket notification arrives (e.g. guest waitlist changes)
  useEffect(() => {
    const onSocketNotif = () => { silentFetch(); };
    window.addEventListener('kk-new-notification', onSocketNotif);
    return () => window.removeEventListener('kk-new-notification', onSocketNotif);
  }, [silentFetch]);

  // Real-time game count: when the backend broadcasts a player joining/leaving or
  // a guest being added/removed, silently re-fetch so the FULL registrations array
  // (the single source of truth for the count) stays fresh — keeping the table,
  // the players modal, and the count in perfect agreement. Guarded so we only
  // refetch when the changed game is one of this organiser's.
  const gameIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => { gameIdsRef.current = new Set(games.map((g) => g._id)); }, [games]);
  useEffect(() => {
    const handler = (e: Event) => {
      const { gameId } = (e as CustomEvent<{ gameId: string }>).detail || {};
      if (gameId && gameIdsRef.current.has(gameId)) silentFetch();
    };
    window.addEventListener('kk-game-update', handler);
    return () => window.removeEventListener('kk-game-update', handler);
  }, [silentFetch]);

  // Tick every 5 s to update "Updated X ago" text
  useEffect(() => {
    function formatRelativeTime(d: Date) {
      const secs = Math.floor((Date.now() - d.getTime()) / 1000);
      if (secs < 5) return "just now";
      if (secs < 60) return `${secs}s ago`;
      return `${Math.floor(secs / 60)}m ago`;
    }
    if (!lastUpdated) return;
    setRelativeTime(formatRelativeTime(lastUpdated));
    const id = setInterval(() => setRelativeTime(formatRelativeTime(lastUpdated)), 5000);
    return () => clearInterval(id);
  }, [lastUpdated]);

  useEffect(() => {
    if (!isAuthorized) {
      setLoading(false);
      return;
    }

    fetchGames();
  }, [isAuthorized, fetchGames]);

  const handleCreateEvent = (_data: any) => {
    fetchGames();
  };

  const handleConfirmGame = async (gameId: string) => {
    const { token } = getSession();
    if (!token) { clearSession(); router.replace("/login?role=organiser"); return; }
    try {
      const res  = await fetch(buildApiUrl(`/api/v1/games/organisers/${gameId}/confirm`), {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      });
      const data = await res.json();
      if (!res.ok || !data.success) { showToast("error", data.message || "Failed to confirm game"); return; }
      showToast("success", "Game Confirmed!", "Players have been notified.");
      if (data.data) {
        const updated = data.data;
        patchGames((g) => g._id === updated._id ? updated : g);
        setSelectedGame((prev: any) => prev?._id === updated._id ? updated : prev);
      } else {
        patchGames((g) => g._id === gameId ? { ...g, status: "confirmed" } : g);
      }
    } catch (err) {
      showToast("error", "Failed to confirm game. Please try again.");
    }
  };

  const handleSwitchFormat = async (gameId: string) => {
    const { token } = getSession();
    if (!token) { clearSession(); router.replace("/login?role=organiser"); return; }
    try {
      const res  = await fetch(buildApiUrl(`/api/v1/games/organisers/${gameId}/switch-format`), {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      });
      const data = await res.json();
      if (!res.ok || !data.success) { showToast("error", data.message || "Failed to switch format"); return; }
      showToast("success", "Format Switched", data.message || "Players have been notified.");
      if (data.data) {
        const updated = data.data;
        patchGames((g) => g._id === updated._id ? updated : g);
        setSelectedGame((prev: any) => prev?._id === updated._id ? updated : prev);
      }
    } catch {
      showToast("error", "Failed to switch format. Please try again.");
    }
  };

  const requestSwitchFormat = (game: any) => {
    const alt = game.alternateFormats?.[0];
    const altFeeRs  = typeof alt?.feeInPaise === "number" ? alt.feeInPaise / 100 : null;
    const mainFeeRs = typeof game.feeInPaise === "number" ? game.feeInPaise / 100 : null;
    const diffNote  = (altFeeRs != null && mainFeeRs != null && altFeeRs < mainFeeRs)
      ? ` Remaining players are refunded the ₹${mainFeeRs - altFeeRs} fee difference.`
      : "";
    // Rule 1 — how many active players said "No" to a format change at signup?
    // They're removed + fully refunded automatically when the switch goes through.
    const optOutCount = (game.registrations || []).filter((r: any) =>
      r?.player && !r?.plusOneName &&
      !["refunded", "forfeited"].includes(r?.paymentStatus) && !r?.optedOut &&
      r?.willingIfFormatChange === false
    ).length;
    const isConfirmed = game.status === "confirmed";
    const optOutNote = optOutCount > 0
      ? ` ${optOutCount} player${optOutCount === 1 ? "" : "s"} who said No to format changes will be removed and fully refunded.`
      : " Players who said No to format changes are removed and fully refunded.";
    const undoNote = isConfirmed ? " This game is already confirmed — this cannot be undone." : "";
    setConfirmMessage(`Switch this game to the alternate format${alt?.format ? ` (${alt.format})` : ""}?${optOutNote}${diffNote}${undoNote}`);
    setConfirmLabel("Switch");
    confirmActionRef.current = () => handleSwitchFormat(game._id);
    setConfirmVisible(true);
  };

  const handleSendSos = async (gameId: string, playerIds: string[], listIds: string[] = []) => {
    const { token } = getSession();
    if (!token) { clearSession(); router.replace("/login?role=organiser"); return; }
    try {
      const res  = await fetch(buildApiUrl(`/api/v1/games/organisers/${gameId}/sos`), {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ playerIds, listIds }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) { showToast("error", data.message || "Failed to send SOS"); return; }
      showToast("success", "SOS Sent", data.message || `Notified ${data.data?.notified ?? 0} player(s).`);
      // Pull the game back so the SOS log this send just wrote is on the card the
      // next time the modal opens.
      await fetchGames({ silent: true });
    } catch {
      showToast("error", "Failed to send SOS. Please try again.");
    }
  };

  // SOS flow: open the modal seeded with the venue regulars (the algorithm's
  // suggestion), let the organiser edit that list — remove anyone, add anyone by
  // search — then send to exactly who is left.
  const requestSendSos = async (game: any) => {
    // Who is in the game right now — read off the card, so a logged recipient who
    // has since joined can be marked without another round trip.
    const seated = (game.registrations || [])
      .filter((r: any) => r.player && !r.plusOneName && !["refunded", "forfeited"].includes(r.paymentStatus))
      .map((r: any) => String(r.player?._id || r.player));
    setSosModal({ gameId: game._id, gameTitle: game.title, loading: true, regulars: [], recipients: [], log: [], seated, tab: "send", hasHistory: hasSosHistory(game) });
    sosFind.reset();
    const { token } = getSession();
    if (!token) { clearSession(); router.replace("/login?role=organiser"); return; }
    try {
      const res = await fetch(buildApiUrl(`/api/v1/games/organisers/${game._id}/regulars`), {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setSosModal((m) => (m ? { ...m, loading: false, error: data.message || "Couldn't load eligible players" } : m));
        return;
      }
      const regulars = (data.data?.regulars || []) as { id?: string; name: string; games: number; phone: string }[];
      setSosModal((m) => (m ? {
        ...m,
        loading: false,
        regulars,
        log: data.data?.sosLog || [],
        // Pre-selected, so the old one-tap "send to all regulars" is still one tap.
        recipients: regulars.filter((r) => r.id).map((r) => ({ id: r.id!, name: r.name, sub: r.phone, games: r.games, manual: true })),
      } : m));
    } catch {
      setSosModal((m) => (m ? { ...m, loading: false, error: "Couldn't load eligible players" } : m));
    }
  };

  const addSosRecipient = (p: { id: string; name: string; sub?: string; games?: number }) => {
    setSosModal((m) => {
      if (!m) return m;
      if (m.recipients.some((r) => r.id === p.id)) {
        return { ...m, recipients: m.recipients.map((r) => (r.id === p.id ? { ...r, manual: true } : r)) };
      }
      return { ...m, recipients: [...m.recipients, { ...p, manual: true }] };
    });
  };

  // A saved Player List ticked in the SOS modal: add whoever it can reach for
  // this game; un-ticking takes back only the people that list put there.
  const addSosList = (listId: string, people: { playerId: string | null; name: string; sub: string; games?: number }[]) => {
    const incoming = people
      .filter((p) => p.playerId)
      .map((p) => ({ id: p.playerId as string, name: p.name, sub: p.sub, games: p.games }));
    setSosModal((m) => (m ? { ...m, recipients: addFromList(m.recipients, listId, incoming, (a, b) => a.id === b.id).next } : m));
  };
  const removeSosList = (listId: string) => {
    setSosModal((m) => (m ? { ...m, recipients: removeList(m.recipients, listId) } : m));
  };

  const removeSosRecipient = (id: string) => {
    setSosModal((m) => (m ? { ...m, recipients: m.recipients.filter((r) => r.id !== id) } : m));
  };

  const addSosSearchResult = (p: PlayerSearchResult) => {
    addSosRecipient({ id: p._id, name: p.name, sub: [p.phone, p.email].filter(Boolean).join(" · ") });
    sosFind.reset();
  };

  const confirmSendSos = async () => {
    if (!sosModal || sosModal.recipients.length === 0) return;
    setSosModal((m) => (m ? { ...m, sending: true } : m));
    await handleSendSos(sosModal.gameId, sosModal.recipients.map((r) => r.id), listsUsed(sosModal.recipients));
    setSosModal(null);
  };

  // ── Game invitations (public & private) ────────────────────────────────────
  const openInviteModal = (game: any) => {
    setInviteGameId(game._id);
    setInviteRows([]);
    setInviteName("");
    setInvitePhone("");
    inviteFind.reset();
    setMaxJoinsInput(game.inviteLinkMaxJoins != null ? String(game.inviteLinkMaxJoins) : "");
    setInviteRegulars([]);
    setInviteRegLoading(true);
    const { token } = getSession();
    if (!token) { clearSession(); router.replace("/login?role=organiser"); return; }
    fetch(buildApiUrl(`/api/v1/games/organisers/${game._id}/regulars`), { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => r.json())
      .then((d) => { if (d?.success) setInviteRegulars(d.data?.regulars || []); })
      .catch(() => {})
      .finally(() => setInviteRegLoading(false));
  };

  const addSearchInvitee = (p: PlayerSearchResult) => {
    if (inviteRows.some((r) => r.playerId === p._id)) {
      setInviteRows((rows) => rows.map((r) => (r.playerId === p._id ? { ...r, manual: true } : r)));
      inviteFind.reset();
      return;
    }
    setInviteRows((rows) => [...rows, { name: p.name, playerId: p._id, manual: true }]);
    inviteFind.reset();
  };

  // Same last-ten-digits comparison the server uses, so a number typed as
  // 98765… and one stored as 9198765… are one person.
  const sameInvitee = (a: { playerId?: string; phone?: string }, b: { playerId?: string; phone?: string }) =>
    (!!a.playerId && a.playerId === b.playerId)
    || (!a.playerId && !b.playerId && !!a.phone && !!b.phone
        && a.phone.replace(/\D/g, "").slice(-10) === b.phone.replace(/\D/g, "").slice(-10));

  const addInviteList = (listId: string, people: { playerId: string | null; name: string; phone?: string }[]) => {
    const incoming = people.map((p) => (p.playerId ? { name: p.name, playerId: p.playerId } : { name: p.name, phone: p.phone }));
    setInviteRows((rows) => addFromList(rows, listId, incoming, sameInvitee).next);
  };
  const removeInviteList = (listId: string) => setInviteRows((rows) => removeList(rows, listId));

  // Manage the shared invite link — toggle on/off, set/clear the cap, or regenerate.
  const manageLink = async (patch: { enabled?: boolean; maxJoins?: number | null; regenerate?: boolean }) => {
    if (!inviteGameId) return;
    const { token } = getSession();
    if (!token) { clearSession(); router.replace("/login?role=organiser"); return; }
    setLinkBusy(true);
    try {
      const res = await fetch(buildApiUrl(`/api/v1/games/organisers/${inviteGameId}/invite-link`), {
        method: "PATCH",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      const data = await res.json();
      if (!res.ok || !data.success) { showToast("error", data.message || "Failed to update link"); return; }
      showToast("success", "Invite link updated");
      await fetchGames({ silent: true });
    } catch {
      showToast("error", "Failed to update link. Please try again.");
    } finally {
      setLinkBusy(false);
    }
  };

  const addManualInvitee = () => {
    const name = inviteName.trim();
    const phone = invitePhone.replace(/\D/g, "");
    if (!name || phone.length < 10) { showToast("error", "Enter a name and a valid phone number"); return; }
    if (inviteRows.some((r) => sameInvitee(r, { phone }))) { showToast("error", "That number is already in the list"); return; }
    setInviteRows((rows) => [...rows, { name, phone, manual: true }]);
    setInviteName(""); setInvitePhone("");
  };

  const addRegularInvitee = (reg: { id?: string; name: string }) => {
    if (!reg.id || inviteRows.some((r) => r.playerId === reg.id)) return;
    setInviteRows((rows) => [...rows, { name: reg.name, playerId: reg.id, manual: true }]);
  };

  const removeInviteRow = (idx: number) => setInviteRows((rows) => rows.filter((_, i) => i !== idx));

  const submitInvites = async () => {
    if (!inviteGameId || inviteRows.length === 0) return;
    const { token } = getSession();
    if (!token) { clearSession(); router.replace("/login?role=organiser"); return; }
    setInviteSending(true);
    try {
      const invitees  = inviteRows.filter((r) => r.phone).map((r) => ({ name: r.name, phone: r.phone }));
      const playerIds = inviteRows.filter((r) => r.playerId).map((r) => r.playerId);
      const res = await fetch(buildApiUrl(`/api/v1/games/organisers/${inviteGameId}/invite`), {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ invitees, playerIds, listIds: listsUsed(inviteRows) }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) { showToast("error", data.message || "Failed to send invites"); return; }
      const wa = data.whatsapp;
      if (wa && wa.failed > 0) {
        showToast("error", "Saved, but WhatsApp failed", `${wa.sent} sent, ${wa.failed} not delivered. Copy the link to share manually.`);
      } else {
        showToast("success", "Invites sent", data.message);
      }
      setInviteRows([]);
      await fetchGames({ silent: true });
    } catch {
      showToast("error", "Failed to send invites. Please try again.");
    } finally {
      setInviteSending(false);
    }
  };

  const respondToInvite = async (inviteId: string, action: "approve" | "reject") => {
    if (!inviteGameId) return;
    const { token } = getSession();
    if (!token) { clearSession(); router.replace("/login?role=organiser"); return; }
    setInviteActionId(inviteId + action);
    try {
      const res = await fetch(buildApiUrl(`/api/v1/games/organisers/${inviteGameId}/invitations/${inviteId}/${action}`), {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      });
      const data = await res.json();
      if (!res.ok || !data.success) { showToast("error", data.message || `Failed to ${action}`); return; }
      showToast("success", action === "approve" ? "Player approved" : "Request rejected", data.message);
      await fetchGames({ silent: true });
    } catch {
      showToast("error", `Failed to ${action}. Please try again.`);
    } finally {
      setInviteActionId(null);
    }
  };

  const copyInviteLink = async (token: string) => {
    const link = inviteLinkUrl(token);
    try {
      await navigator.clipboard.writeText(link);
      showToast("success", "Link copied", link);
    } catch {
      showToast("error", "Couldn't copy link", link);
    }
  };

  const handleOrganiserWithdraw = async (gameId: string) => {
    const doWithdraw = async () => {
      const { token } = getSession();
      if (!token) { clearSession(); router.replace("/login?role=organiser"); return; }
      try {
        const res  = await fetch(buildApiUrl(`/api/v1/games/organisers/${gameId}/withdraw`), {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        });
        const data = await res.json();
        if (!res.ok || !data.success) { showToast("error", data.message || "Failed to withdraw"); return; }
        showToast("success", "Withdrawn", "You've been removed from this game.");
        if (data.data) {
          const updated = data.data;
          patchGames((g) => g._id === updated._id ? updated : g);
          setSelectedGame((prev: any) => prev?._id === updated._id ? updated : prev);
        } else {
          patchGames((g) => g._id === gameId ? { ...g, organiserIsPlaying: false } : g);
        }
      } catch (err) {
        showToast("error", "Failed to withdraw. Please try again.");
      }
    };

    setConfirmMessage('Are you sure you want to withdraw yourself from this game?');
    setConfirmLabel("Withdraw");
    confirmActionRef.current = doWithdraw;
    setConfirmVisible(true);
  };

  const handleRemoveRegistration = async (gameId: string, regId: string) => {
    const { token } = getSession();
    if (!token) { clearSession(); router.replace("/login?role=organiser"); return; }
    try {
      const res  = await fetch(buildApiUrl(`/api/v1/games/organisers/${gameId}/registrations/${regId}`), {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || `HTTP ${res.status}`);
      // Patch immediately from response — no second fetch needed
      if (data.data) {
        const updated = data.data;
        patchGames((g) => g._id === updated._id ? updated : g);
        setSelectedGame((prev: any) => prev?._id === updated._id ? updated : prev);
      }
    } catch (err: any) {
      throw err;
    }
  };

  const handleCancelGame = async (gameId: string, message: string) => {
    setCancellingId(gameId);
    try {
      const { token } = getSession();

      if (!token) {
        clearSession();
        router.replace("/login?role=organiser");
        return;
      }

      const response = await fetch(buildApiUrl(`/api/v1/games/organisers/${gameId}`), {
        method: 'DELETE',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ cancelMessage: message }),
      });

      const contentType = response.headers.get("content-type") || "";
      const responseText = await response.text();
      const data = contentType.includes("application/json")
        ? JSON.parse(responseText)
        : { success: false, message: responseText || `HTTP ${response.status}` };

      if (response.status === 401 || response.status === 403) {
        clearSession();
        router.replace("/login?role=organiser");
        return;
      }

      if (!response.ok || !data.success) {
        showToast("error", data.message || `Failed to cancel event`);
        return;
      }

      setShowCancelModal(false);
      setCancelTargetGame(null);
      setCancelMessage("");
      showToast("success", "Event Cancelled", "All players have been notified.");
      fetchGames({ silent: true });
    } catch (error) {
      console.error('Error cancelling event:', error);
      showToast("error", "Failed to cancel event. Please try again.");
    } finally {
      setCancellingId(null);
    }
  };

  const openCancelModal = (game: any) => {
    setCancelTargetGame(game);
    setCancelMessage("");
    setShowCancelModal(true);
  };

  // The server already sent only this view's half, filtered and sorted. The
  // split is re-applied here so a game that kicks off while the page is open
  // leaves Upcoming at once rather than on the next refresh.
  const now = new Date();
  const upcomingGames = games.filter(g => {
    const isNotCancelled = g.status !== 'cancelled' && g.status !== 'completed';
    const scheduledDate = new Date(g.scheduledAt);
    const isInFuture = scheduledDate > now;
    return isNotCancelled && isInFuture;
  });

  const pastGames = games.filter(g => {
    const scheduledDate = new Date(g.scheduledAt);
    const isInPast = scheduledDate <= now;
    const isCompleted = g.status === 'completed';
    const isCancelled = g.status === 'cancelled';
    return isInPast || isCompleted || isCancelled;
  });

  // All counts go through the shared single-source-of-truth helpers so the table,
  // sorting, and the players modal can never disagree.

  const allFormats = scopeFormats
    ? scopeFormats
    : [...new Set(games.map((g: any) => g.format).filter(Boolean))] as string[];

  // Both lists are filtered and sorted by the server; re-filtering here would
  // only disagree with it about the pages that are not loaded.
  const filteredUpcoming = upcomingGames;
  const filteredPast     = pastGames;
  const shownGames       = view === 'upcoming' ? filteredUpcoming : filteredPast;
  const hasActiveFilters = !!(searchQuery || filterStatus !== 'all' || filterFormat !== 'all' || filterSeries !== 'all' || sortBy !== defaultSort || postGameFilter !== 'all');
  const listTotal        = paging?.total ?? shownGames.length;

  // Planned recurring games follow the same search, format and schedule
  // filters, matched here because they never reach the server's game query. A
  // status filter hides them: a planned game has no status until it goes live.
  const plannedOnly = view === 'upcoming' && showKind === 'planned';
  const plannedShown = (() => {
    if (view !== 'upcoming' || showKind === 'live') return [];
    // Status is switched off in planned-only mode, so it cannot hide them there.
    if (!plannedOnly && filterStatus !== 'all') return [];
    if (filterSeries === 'one-off') return [];
    const q = searchQuery.trim().toLowerCase();
    const rows = plannedGames.filter((p) => {
      if (filterSeries !== 'all' && filterSeries !== 'recurring' && String(p.series._id) !== filterSeries) return false;
      if (filterFormat !== 'all' && p.format !== filterFormat) return false;
      if (!q) return true;
      return [p.title, p.series.name, p.turf?.name, p.turf?.area, p.turf?.city, p.format]
        .some((v) => v && v.toLowerCase().includes(q));
    });
    return rows;
  })();

  // ONE list: planned games slotted between the live ones by the chosen sort,
  // held back while more live pages are still to load (utils/mergePlanned).
  const upcomingItems = view === 'upcoming'
    ? mergePlanned(plannedOnly ? [] : filteredUpcoming, plannedShown, {
        sort: sortBy,
        hasMore: plannedOnly ? false : hasMorePage,
      })
    : [];

  // Upcoming shows PAGE_SIZE CARDS at a time — live and planned together.
  // Planned games all arrive at once and are slotted between the live ones, so
  // paging the live games alone put 10 live plus every planned game in between
  // on screen. The window is what the organiser sees; live pages are fetched
  // behind it only when it runs past what is loaded. Past has no planned games,
  // so there a server page IS the window. A filter or sort change is a new
  // list and starts again at one window (keyed, so no reset effect).
  const windowKey = `${view}|${listQuery}|${showKind}|${filterStatus}|${sortBy}`;
  const [itemWindow, setItemWindow] = useState({ key: windowKey, count: PAGE_SIZE });
  const visibleCount = itemWindow.key === windowKey ? itemWindow.count : PAGE_SIZE;
  const liveMore = !plannedOnly && hasMorePage;
  const visibleItems = upcomingItems.slice(0, visibleCount);
  const upcomingTotal = (plannedOnly ? 0 : listTotal) + plannedShown.length;
  const moreToShow = view === 'upcoming'
    ? visibleCount < upcomingItems.length || liveMore
    : hasMorePage;
  const showMore = () => {
    if (view !== 'upcoming') { loadMore(); return; }
    setItemWindow({ key: windowKey, count: visibleCount + PAGE_SIZE });
    // Pressed after a failed page: the scroll no longer fetches by itself.
    if (autoLoadPaused && visibleCount + PAGE_SIZE > upcomingItems.length && liveMore) loadMore();
  };
  // The observer calls the latest showMore without being rebuilt every render.
  const showMoreRef = useRef(showMore);
  useEffect(() => { showMoreRef.current = showMore; });

  // The window ran past the loaded cards: fetch the next live page.
  useEffect(() => {
    if (view !== 'upcoming' || !liveMore || loadingMore || autoLoadPaused) return;
    if (visibleCount > upcomingItems.length) loadMore();
  }, [view, liveMore, loadingMore, autoLoadPaused, visibleCount, upcomingItems.length, loadMore]);

  // Reaching the end of the list shows the next window. Re-created after each
  // step (`visibleCount`, `loadingMore`): an observer only fires on a CHANGE,
  // so a short step that leaves the sentinel on screen would otherwise never
  // ask for more — a fresh observer reports its current state straight away.
  useEffect(() => {
    if (!sentinel || !moreToShow || loadingMore || autoLoadPaused || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => { if (entries.some((e) => e.isIntersecting)) showMoreRef.current(); },
      { rootMargin: "150px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [sentinel, moreToShow, loadingMore, autoLoadPaused, visibleCount]);

  // Every schedule either list mentions — live games' (from the server, scope
  // wide) and planned ones' — for the schedule filter and the live cards' badge.
  const seriesOptions = (() => {
    const byId = new Map<string, { _id: string; name: string; status?: string }>();
    for (const sr of scopeSeries) byId.set(String(sr._id), sr);
    if (view === 'upcoming') for (const p of plannedGames) if (!byId.has(String(p.series._id))) byId.set(String(p.series._id), p.series);
    return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
  })();
  const seriesNameById = new Map(seriesOptions.map((sr) => [String(sr._id), sr.name]));
  const allFormatsWithPlanned = view === 'upcoming'
    ? [...new Set([...allFormats, ...plannedGames.map((p) => p.format)])].sort()
    : allFormats;

  // What the decision pop-up looks at: the server's alert games, with any that
  // are on screen taken from the page (the fresher copy after a patch).
  const loadedById = new Map(games.map((g) => [g._id, g]));
  const alertList = alertGames ? alertGames.map((a) => loadedById.get(a._id) ?? a) : games;
  // The game a "Decide in portal" link opened goes first.
  const lifecycleGames = alertFirstId
    ? [...alertList.filter((g) => g._id === alertFirstId), ...alertList.filter((g) => g._id !== alertFirstId)]
    : alertList;

  const clearFilters = () => { setSearchQuery(''); setFilterStatus('all'); setFilterFormat('all'); setFilterSeries('all'); setSortBy(defaultSort); setPostGameFilter('all'); };

  const handleLogout = () => {
  clearSession(); // ✅ better than localStorage.clear()
  router.replace("/login?role=organiser");
};

  return (
    <div className="organizer-dashboard-container">
      {toast && <Toast type={toast.type} title={toast.title} subtitle={toast.subtitle} onClose={hideToast} />}

      {/* Header */}
      <div className="dashboard-header-section">
        <div className="header-left">
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <h1 className="dashboard-title">{view === 'past' ? 'Past Events' : 'Organizer Dashboard'}</h1>
            <span className="live-badge"><span className="live-dot" />Live</span>
          </div>
          <p className="dashboard-subtitle">
            {view === 'past'
              ? 'Games that have been played or cancelled — attendance, ratings and team history'
              : 'Manage your events, track players, and monitor revenue'}
          </p>
        </div>
        <button className="btn-primary " disabled={!canCreate} title={createPerm.note || undefined}
          style={canCreate ? undefined : { opacity: 0.5, cursor: "not-allowed" }}
          onClick={() => router.push(`/dashboard/organizer/${organiserId}/create-event`)}>
          <span className="btn-icon">+ </span>Create New Event
          {createPerm.note && <span style={{ display: "block", fontSize: 11, fontWeight: 500 }}>{createPerm.note}</span>}
        </button>
      </div>

      {/* Planned recurring games: per-date Move / Edit / Cancel */}
      {movingPlanned && (
        <OccurrenceMoveModal
          scheduledAt={movingPlanned.scheduledAt}
          onClose={() => setMovingPlanned(null)}
          onInvalid={(m) => showToast("error", m)}
          onSave={(iso) => {
            const p = movingPlanned;
            setMovingPlanned(null);
            runPlanned(p, () => updateOccurrence(p.occurrenceId, { scheduledAt: iso }), "Game moved",
              `Now ${prettyDateFull(iso)} at ${prettyClock(iso)}`);
          }}
        />
      )}

      {editingPlanned && (
        <OccurrenceEditModal
          scheduledAt={editingPlanned.occurrence.scheduledAt}
          status={editingPlanned.occurrence.status}
          overrides={editingPlanned.occurrence.overrides}
          defaults={editingPlanned.series.gameDefaults}
          seriesName={editingPlanned.series.name}
          onClose={() => setEditingPlanned(null)}
          onInvalid={(m) => showToast("error", m)}
          onSave={(overrides) => {
            const { p } = editingPlanned;
            setEditingPlanned(null);
            runPlanned(p, () => updateOccurrence(p.occurrenceId, { overrides }), "This game updated");
          }}
        />
      )}

      <ConfirmationModal
        open={!!creatingPlanned}
        title="Create this game despite the clash?"
        message={creatingPlanned
          ? `${creatingPlanned.conflicts.map((c) => c.message).join(" ") || "This date clashes with another game."} Creating it now opens "${creatingPlanned.title}" on ${prettyDateFull(creatingPlanned.scheduledAt)} at ${prettyClock(creatingPlanned.scheduledAt)} for booking anyway.`
          : ""}
        confirmLabel="Create anyway"
        cancelLabel="Not now"
        onCancel={() => setCreatingPlanned(null)}
        onConfirm={() => {
          const p = creatingPlanned;
          setCreatingPlanned(null);
          if (p) createPlannedNow(p);
        }}
      />

      <ConfirmationModal
        open={!!skippingPlanned}
        title="Cancel this date?"
        message={skippingPlanned
          ? `No game will be created for "${skippingPlanned.title}" on ${prettyDateFull(skippingPlanned.scheduledAt)} at ${prettyClock(skippingPlanned.scheduledAt)}. The rest of the "${skippingPlanned.series.name}" schedule carries on, and you can restore this date from the Recurring page.`
          : ""}
        confirmLabel="Cancel this date"
        cancelLabel="Keep it"
        onCancel={() => setSkippingPlanned(null)}
        onConfirm={() => {
          const p = skippingPlanned;
          setSkippingPlanned(null);
          if (p) runPlanned(p, () => skipOccurrence(p.occurrenceId), "Date cancelled", "No game will be created on this date.");
        }}
      />

      <ConfirmationModal
        open={confirmVisible}
        title={confirmLabel === "Switch" ? "Switch to alternate format" : confirmLabel === "Send SOS" ? "Send SOS to regulars" : "Withdraw from game"}
        message={confirmMessage || "Are you sure you want to continue?"}
        confirmLabel={confirmLabel}
        cancelLabel={confirmLabel === "Withdraw" ? "Keep me in" : "Cancel"}
        onCancel={() => {
          setConfirmVisible(false);
          confirmActionRef.current = null;
          setConfirmMessage(null);
        }}
        onConfirm={async () => {
          setConfirmVisible(false);
          const act = confirmActionRef.current;
          confirmActionRef.current = null;
          setConfirmMessage(null);
          if (act) {
            await act();
          }
        }}
      />

      {/* Confirmation-algorithm pop-up: shows when a game needs a decision or the 30-min reminder */}
      <LifecycleAlertModal
        games={lifecycleGames}
        onConfirm={handleConfirmGame}
        onSwitch={requestSwitchFormat}
        onSos={requestSendSos}
        onCancel={(g) => { setCancelTargetGame(g); setCancelMessage(""); setShowCancelModal(true); }}
      />

      {/* SOS history — every SOS this game sent, and who it brought in */}
      {sosHistoryGame && (
        <div className="modal-overlay" onClick={() => setSosHistoryGame(null)}>
          <div onClick={(e) => e.stopPropagation()} style={{ width: "100%", maxWidth: 620, maxHeight: "88vh", overflowY: "auto", background: "#111214", border: "1px solid #2a2a2a", borderRadius: 16, padding: 22, color: "#fff" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
              <h2 style={{ margin: 0, fontSize: 18, fontWeight: 800 }}>📣 SOS history</h2>
              <button onClick={() => setSosHistoryGame(null)} style={{ background: "none", border: "none", color: "#888", fontSize: 20, cursor: "pointer", lineHeight: 1 }}>✕</button>
            </div>
            <p style={{ fontSize: 13, color: "#9aa", margin: "0 0 14px", lineHeight: 1.5 }}>
              Every SOS sent for <b style={{ color: "#ddd" }}>{sosHistoryGame.title}</b>, newest first: who it went to, when, and whether they took a spot.
            </p>
            <SosHistory gameId={sosHistoryGame._id} />
          </div>
        </div>
      )}

      {/* Published team sheets — what the players were told, and when */}
      {teamHistoryGame && (
        <div className="modal-overlay" onClick={() => setTeamHistoryGame(null)}>
          <div onClick={(e) => e.stopPropagation()} style={{ width: "100%", maxWidth: 620, maxHeight: "85vh", overflowY: "auto", background: "#111214", border: "1px solid #2a2a2a", borderRadius: 16, padding: 22, color: "#fff" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
              <h2 style={{ margin: 0, fontSize: 18, fontWeight: 800 }}>📣 Team history</h2>
              <button onClick={() => setTeamHistoryGame(null)} style={{ background: "none", border: "none", color: "#888", fontSize: 20, cursor: "pointer", lineHeight: 1 }}>✕</button>
            </div>
            <p style={{ fontSize: 13, color: "#9aa", margin: "0 0 14px", lineHeight: 1.5 }}>
              Every time the teams for <b style={{ color: "#ddd" }}>{teamHistoryGame.title}</b>{" "}were published, newest first — and whether each player&apos;s message got through.
            </p>
            <TeamSheetHistory gameId={teamHistoryGame._id} />
          </div>
        </div>
      )}

      {/* SOS — the venue regulars SEED the list; the organiser edits it before sending */}
      {sosModal && (() => {
        const closeSos = () => { setSosModal(null); sosFind.reset(); };
        const chosen = new Set(sosModal.recipients.map((r) => r.id));
        // Regulars the organiser removed (or that never made the cut) stay available
        // as one-tap chips — dropping someone is never a one-way door.
        const suggestions = sosModal.regulars.filter((r) => r.id && !chosen.has(r.id));
        const seatedIds = new Set(sosModal.seated);
        // The log arrives newest-first, so the first row for a player IS their most
        // recent ask — which is what belongs beside their name in the picker, before
        // the organiser pings the same person twice by accident.
        const lastAsked = new Map<string, { sentAt: string }>();
        for (const row of sosModal.log) {
          const pid = row.playerId ? String(row.playerId) : "";
          if (pid && !lastAsked.has(pid)) lastAsked.set(pid, row);
        }
        const count = sosModal.recipients.length;
        const canSend = count > 0 && !sosModal.loading && !sosModal.sending;
        const sosTab = sosModal.tab || "send";
        const setSosTab = (tab: "send" | "history") => setSosModal((m) => (m ? { ...m, tab } : m));
        // One send = one moment (every row of a send shares its timestamp).
        const sendsSoFar = new Set(sosModal.log.map((r) => r.sentAt)).size;
        const showSosTabs = !!sosModal.hasHistory || sosModal.log.length > 0;
        const peopleAsked = new Set(sosModal.log.map((r) => r.playerId || r.name)).size;
        const joinedSoFar = new Set(
          sosModal.log.filter((r) => r.playerId && seatedIds.has(String(r.playerId))).map((r) => String(r.playerId))
        ).size;
        return (
        <div className="modal-overlay" onClick={closeSos}>
          <div onClick={(e) => e.stopPropagation()} style={{ width: "100%", maxWidth: sosTab === "history" ? 620 : 460, background: "#111214", border: "1px solid #2a2a2a", borderRadius: 16, padding: 22, color: "#fff", maxHeight: "88vh", overflowY: "auto" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
              <h2 style={{ margin: 0, fontSize: 18, fontWeight: 800 }}>{sosTab === "history" ? "📣 SOS history" : "📣 Send SOS"}</h2>
              <button onClick={closeSos} style={{ background: "none", border: "none", color: "#888", fontSize: 20, cursor: "pointer", lineHeight: 1 }}>✕</button>
            </div>

            {showSosTabs && (
              <div className="sos-tabs" role="tablist" aria-label="SOS">
                <button type="button" role="tab" aria-selected={sosTab === "send"} className={`sos-tab ${sosTab === "send" ? "is-on" : ""}`} onClick={() => setSosTab("send")}>
                  Send
                </button>
                <button type="button" role="tab" aria-selected={sosTab === "history"} className={`sos-tab ${sosTab === "history" ? "is-on" : ""}`} onClick={() => setSosTab("history")}>
                  History{sendsSoFar > 0 && <span>{sendsSoFar}</span>}
                </button>
              </div>
            )}

            {sosTab === "history" ? (
            <>
              <p style={{ fontSize: 13, color: "#9aa", margin: "0 0 14px", lineHeight: 1.5 }}>
                Every SOS sent for <b style={{ color: "#ddd" }}>{sosModal.gameTitle}</b>, newest first: who it went to, when, and whether they took a spot.
              </p>
              <SosHistory gameId={sosModal.gameId} />
              <div style={{ display: "flex", gap: 10, marginTop: 16 }}>
                <button onClick={closeSos} style={{ flex: 1, padding: 11, borderRadius: 9, border: "1px solid #333", background: "transparent", color: "#ccc", fontWeight: 700, cursor: "pointer" }}>Close</button>
                <button onClick={() => setSosTab("send")} style={{ flex: 2, padding: 11, borderRadius: 9, border: "none", fontWeight: 800, background: "#c8ff3e", color: "#000", cursor: "pointer" }}>Send another SOS</button>
              </div>
            </>
            ) : (
            <>
            <p style={{ fontSize: 13, color: "#9aa", margin: "0 0 14px", lineHeight: 1.5 }}>
              Ask players to fill the spots in <b style={{ color: "#ddd" }}>{sosModal.gameTitle}</b>. We&apos;ve pre-picked the venue regulars — add anyone else, or remove whoever you don&apos;t want, then send.
            </p>

            {sosModal.loading ? (
              <div style={{ padding: 22, textAlign: "center", color: "#888", fontSize: 13 }}>Finding eligible regulars…</div>
            ) : (
            <>
              {sosModal.error && (
                <div style={{ padding: "10px 12px", marginBottom: 12, color: "#f87171", fontSize: 12.5, background: "rgba(248,113,113,0.08)", border: "1px solid rgba(248,113,113,0.25)", borderRadius: 9 }}>{sosModal.error}</div>
              )}

              {/* Player search typeahead (300ms debounce) — same list the invite modal picks from */}
              <div style={{ position: "relative", marginBottom: 12 }}>
                <input
                  value={sosFind.query}
                  onChange={(e) => sosFind.setQuery(e.target.value)}
                  placeholder="🔍 Search players by name, email or phone…"
                  style={{ width: "100%", padding: "10px 12px", borderRadius: 9, border: "1px solid #2a2a2a", background: "#141414", color: "#fff", fontSize: 13, boxSizing: "border-box" }}
                />
                {(sosFind.loading || sosFind.results.length > 0) && sosFind.isSearching && (
                  <div style={{ position: "absolute", zIndex: 5, top: "calc(100% + 4px)", left: 0, right: 0, background: "#161616", border: "1px solid #2a2a2a", borderRadius: 10, maxHeight: 240, overflowY: "auto", boxShadow: "0 8px 24px rgba(0,0,0,0.5)" }}>
                    {sosFind.loading && sosFind.results.length === 0 ? (
                      <div style={{ padding: "10px 12px", fontSize: 12, color: "#888" }}>Searching…</div>
                    ) : sosFind.results.length === 0 ? (
                      <div style={{ padding: "10px 12px", fontSize: 12, color: "#888" }}>No players found</div>
                    ) : sosFind.results.map((p) => {
                      const added = chosen.has(p._id);
                      return (
                        <button
                          key={p._id}
                          type="button"
                          disabled={added}
                          onClick={() => addSosSearchResult(p)}
                          style={{ width: "100%", display: "flex", alignItems: "center", gap: 10, padding: "9px 12px", background: "transparent", border: "none", borderBottom: "1px solid #202020", color: added ? "#666" : "#eee", cursor: added ? "default" : "pointer", textAlign: "left" }}
                        >
                          <span style={{ flexShrink: 0, width: 28, height: 28, borderRadius: "50%", background: "#242424", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, fontWeight: 700, color: "#c8ff3e", overflow: "hidden" }}>
                            {p.profileImage ? <img src={resolveImageUrl(p.profileImage)} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : (p.name?.[0] || "?").toUpperCase()}
                          </span>
                          <span style={{ minWidth: 0, flex: 1 }}>
                            <span style={{ display: "block", fontSize: 13, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{p.name}</span>
                            <span style={{ display: "block", fontSize: 11, color: "#777", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                              {[p.phone, p.email].filter(Boolean).join(" · ")}{typeof p.totalGamesPlayed === "number" ? ` · ${p.totalGamesPlayed}g` : ""}
                            </span>
                          </span>
                          <span style={{ flexShrink: 0, fontSize: 12, color: added ? "#666" : "#c8ff3e", fontWeight: 700 }}>{added ? "✓ Added" : "+ Add"}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Saved Player Lists — one tap adds everyone on a list this SOS can reach */}
              <ListQuickAdd
                gameId={sosModal.gameId}
                purpose="sos"
                organiserId={organiserId}
                activeIds={listsUsed(sosModal.recipients)}
                pickedKeys={new Set(sosModal.recipients.map((r) => pickedKey({ playerId: r.id })))}
                onAdd={addSosList}
                onRemove={removeSosList}
              />

              {suggestions.length > 0 && (
                <div style={{ marginBottom: 12 }}>
                  <div style={{ fontSize: 11, color: "#777", marginBottom: 6 }}>Venue regulars — tap to add</div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {suggestions.map((r) => (
                      <button
                        key={r.id}
                        type="button"
                        onClick={() => addSosRecipient({ id: r.id!, name: r.name, sub: r.phone, games: r.games })}
                        style={{ fontSize: 12, fontWeight: 600, color: "#ddd", background: "#1c1f16", border: "1px solid rgba(200,255,62,0.25)", borderRadius: 20, padding: "5px 11px", cursor: "pointer" }}
                      >
                        + {r.name} <span style={{ color: "#888" }}>· {r.games}g</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Who the SOS goes to */}
              <div style={{ fontSize: 12, fontWeight: 700, color: "#c8ff3e", textTransform: "uppercase", letterSpacing: 0.4, marginBottom: 8 }}>
                Sending to {count > 0 ? `(${count})` : ""}
              </div>
              {count === 0 ? (
                <div style={{ padding: 18, textAlign: "center", color: "#999", fontSize: 13, background: "rgba(255,255,255,0.03)", borderRadius: 10, border: "1px solid #222" }}>
                  {sosModal.regulars.length === 0
                    ? <>No venue regulars yet — search above to pick who gets the SOS.</>
                    : <>Nobody selected — add players above.</>}
                </div>
              ) : (
                <div style={{ maxHeight: 260, overflowY: "auto", border: "1px solid #262626", borderRadius: 10 }}>
                  {sosModal.recipients.map((r, i) => {
                    const asked = lastAsked.get(r.id);
                    const sub = [r.sub, asked ? `SOS sent ${timeAgo(asked.sentAt)}` : null].filter(Boolean).join(" · ");
                    return (
                    <div key={r.id} style={{ display: "flex", alignItems: "center", gap: 10, justifyContent: "space-between", padding: "10px 12px", borderBottom: i < count - 1 ? "1px solid #1c1c1c" : "none" }}>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 14, fontWeight: 600, color: "#eee", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{r.name}</div>
                        {sub && <div style={{ fontSize: 11, color: asked ? "#f59e0b" : "#777", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{sub}</div>}
                      </div>
                      <div style={{ flexShrink: 0, display: "flex", alignItems: "center", gap: 8 }}>
                        {typeof r.games === "number" && (
                          <span style={{ fontSize: 11, fontWeight: 700, color: "#c8ff3e", background: "rgba(200,255,62,0.1)", border: "1px solid rgba(200,255,62,0.25)", borderRadius: 20, padding: "2px 9px" }}>
                            {r.games} games
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => removeSosRecipient(r.id)}
                          title={`Remove ${r.name}`}
                          aria-label={`Remove ${r.name}`}
                          style={{ background: "none", border: "none", color: "#888", cursor: "pointer", fontSize: 15, lineHeight: 1, padding: 4 }}
                        >✕</button>
                      </div>
                    </div>
                    );
                  })}
                </div>
              )}

              {count >= 2 && (
                <SaveAsList
                  key={sosModal.gameId}
                  defaultName={defaultListName(sosModal.gameTitle)}
                  playerIds={sosModal.recipients.map((r) => r.id)}
                  via="sos"
                />
              )}

              {/* ── Already sent ──────────────────────────────────────────────
                  A pointer to the History tab, which has the full record —
                  every send, who, when, WhatsApp, taps and who joined. The
                  per-recipient "SOS sent 2h ago" above stays where it was. */}
              {sosModal.log.length > 0 && (
                <button type="button" className="sos-history-pointer" onClick={() => setSosTab("history")}>
                  <span>
                    Already sent {sendsSoFar === 1 ? "once" : `${sendsSoFar} times`} to {peopleAsked} player{peopleAsked === 1 ? "" : "s"}
                    {" "}· <b>{joinedSoFar} joined</b> · last {timeAgo(sosModal.log[0].sentAt)}
                  </span>
                  <span className="go">See who →</span>
                </button>
              )}
            </>
            )}

            <div style={{ display: "flex", gap: 10, marginTop: 16 }}>
              <button onClick={closeSos} style={{ flex: 1, padding: 11, borderRadius: 9, border: "1px solid #333", background: "transparent", color: "#ccc", fontWeight: 700, cursor: "pointer" }}>Cancel</button>
              <button
                disabled={!canSend}
                onClick={confirmSendSos}
                style={{ flex: 2, padding: 11, borderRadius: 9, border: "none", fontWeight: 800,
                  background: canSend ? "#c8ff3e" : "#2a2a2a",
                  color: canSend ? "#000" : "#888",
                  cursor: canSend ? "pointer" : "not-allowed", opacity: sosModal.sending ? 0.7 : 1 }}
              >
                {sosModal.sending ? "Sending…" : count === 0 ? "No one selected" : `Send SOS to ${count} player${count !== 1 ? "s" : ""}`}
              </button>
            </div>
            </>
            )}
          </div>
        </div>
        );
      })()}

      {/* Invite manager — every game, public or private */}
      {inviteGameId && (() => {
        const inviteGame = games.find((g) => g._id === inviteGameId);
        if (!inviteGame) return null;
        const isPrivateInvite = inviteGame.visibility === 'private';
        const invitations = (inviteGame.invitations || []) as any[];
        // The approval queue shows live requests: those awaiting a decision ('pending')
        // AND those already approved but waiting on the player's wallet top-up
        // ('approved_unpaid') — so an approved-but-unpaid request never silently vanishes.
        const pending = invitations.filter((i) => ['pending', 'approved_unpaid'].includes(i.status));
        // Only personal invites (with a token) belong in the "invitations" list;
        // self-service requests live only in the approval queue above.
        const sent = invitations.filter((i) => !['pending', 'approved_unpaid'].includes(i.status) && i.invitedByRole !== 'self');
        const linkJoins = invitations.filter(
          (i) => i.via === 'invite_link' && ['pending', 'accepted', 'approved_unpaid'].includes(i.status)
        ).length;
        const closeInvite = () => { setInviteGameId(null); setInviteRows([]); };
        const nameOf = (inv: any) => inv.isGuest
          ? (inv.plusOneName || 'Guest')
          : (inv.player?.name || inv.inviteeName || 'Player');
        const badge = (status: string) => {
          const map: Record<string, { label: string; color: string; bg: string; border: string }> = {
            invited:         { label: 'Invited',           color: '#9aa',     bg: 'rgba(255,255,255,0.05)', border: '#333' },
            pending:         { label: 'Awaiting approval', color: '#f59e0b',  bg: 'rgba(245,158,11,0.1)',   border: 'rgba(245,158,11,0.3)' },
            accepted:        { label: 'Accepted',          color: '#c8ff3e',  bg: 'rgba(200,255,62,0.1)',   border: 'rgba(200,255,62,0.25)' },
            approved_unpaid: { label: 'Awaiting payment',  color: '#60a5fa',  bg: 'rgba(96,165,250,0.1)',   border: 'rgba(96,165,250,0.3)' },
            rejected:        { label: 'Rejected',          color: '#f87171',  bg: 'rgba(248,113,113,0.1)',  border: 'rgba(248,113,113,0.3)' },
          };
          const b = map[status] || map.invited;
          return <span style={{ flexShrink: 0, fontSize: 10.5, fontWeight: 700, color: b.color, background: b.bg, border: `1px solid ${b.border}`, borderRadius: 20, padding: '2px 9px' }}>{b.label}</span>;
        };
        const invitedByText = (inv: any) => inv.isGuest
          ? `+1 guest of ${inv.invitedByName || inv.player?.name || 'a player'}`
          : inv.invitedByRole === 'self'
            ? (inv.via === 'invite_link' ? 'requested via invite link' : 'requested to join')
            : inv.invitedByRole === 'player'
              ? `invited by ${inv.invitedByName || 'a player'}`
              : 'invited by you';
        return (
          <div className="modal-overlay" onClick={closeInvite}>
            <div onClick={(e) => e.stopPropagation()} style={{ width: "100%", maxWidth: 520, background: "#111214", border: "1px solid #2a2a2a", borderRadius: 16, padding: 22, color: "#fff", maxHeight: "88vh", overflowY: "auto" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
                <h2 style={{ margin: 0, fontSize: 18, fontWeight: 800 }}>{isPrivateInvite ? "🔒 Invites & requests" : "✉️ Invites & requests"}</h2>
                <button onClick={closeInvite} style={{ background: "none", border: "none", color: "#888", fontSize: 20, cursor: "pointer", lineHeight: 1 }}>✕</button>
              </div>
              <p style={{ fontSize: 13, color: "#9aa", margin: "0 0 14px", lineHeight: 1.5 }}>
                {isPrivateInvite
                  ? <>Invite players to <b style={{ color: "#ddd" }}>{inviteGame.title}</b>, or share the invite link. Approve requests below.</>
                  : <>Invite players to <b style={{ color: "#ddd" }}>{inviteGame.title}</b>, or share the invite link — it&apos;s a public game, so players can also find and join it from browse. Approve requests below.</>}
              </p>

              {/* ── Add invites ── */}
              <div style={{ fontSize: 12, fontWeight: 700, color: "#c8ff3e", textTransform: "uppercase", letterSpacing: 0.4, marginBottom: 8 }}>Add invites</div>

              {/* Player search typeahead (300ms debounce) */}
              <div style={{ position: "relative", marginBottom: 12 }}>
                <input
                  value={inviteFind.query}
                  onChange={(e) => inviteFind.setQuery(e.target.value)}
                  placeholder="🔍 Search players by name, email or phone…"
                  style={{ width: "100%", padding: "10px 12px", borderRadius: 9, border: "1px solid #2a2a2a", background: "#141414", color: "#fff", fontSize: 13, boxSizing: "border-box" }}
                />
                {(inviteFind.loading || inviteFind.results.length > 0) && inviteFind.isSearching && (
                  <div style={{ position: "absolute", zIndex: 5, top: "calc(100% + 4px)", left: 0, right: 0, background: "#161616", border: "1px solid #2a2a2a", borderRadius: 10, maxHeight: 240, overflowY: "auto", boxShadow: "0 8px 24px rgba(0,0,0,0.5)" }}>
                    {inviteFind.loading && inviteFind.results.length === 0 ? (
                      <div style={{ padding: "10px 12px", fontSize: 12, color: "#888" }}>Searching…</div>
                    ) : inviteFind.results.length === 0 ? (
                      <div style={{ padding: "10px 12px", fontSize: 12, color: "#888" }}>No players found</div>
                    ) : inviteFind.results.map((p) => {
                      const added = inviteRows.some((x) => x.playerId === p._id);
                      return (
                        <button
                          key={p._id}
                          type="button"
                          disabled={added}
                          onClick={() => addSearchInvitee(p)}
                          style={{ width: "100%", display: "flex", alignItems: "center", gap: 10, padding: "9px 12px", background: "transparent", border: "none", borderBottom: "1px solid #202020", color: added ? "#666" : "#eee", cursor: added ? "default" : "pointer", textAlign: "left" }}
                        >
                          <span style={{ flexShrink: 0, width: 28, height: 28, borderRadius: "50%", background: "#242424", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, fontWeight: 700, color: "#c8ff3e", overflow: "hidden" }}>
                            {p.profileImage ? <img src={resolveImageUrl(p.profileImage)} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : (p.name?.[0] || "?").toUpperCase()}
                          </span>
                          <span style={{ minWidth: 0, flex: 1 }}>
                            <span style={{ display: "block", fontSize: 13, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{p.name}</span>
                            <span style={{ display: "block", fontSize: 11, color: "#777", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                            {[p.phone, p.email].filter(Boolean).join(" · ")}{typeof p.totalGamesPlayed === "number" ? ` · ${p.totalGamesPlayed}g` : ""}
                          </span>
                          </span>
                          <span style={{ flexShrink: 0, fontSize: 12, color: added ? "#666" : "#c8ff3e", fontWeight: 700 }}>{added ? "✓ Added" : "+ Add"}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <ListQuickAdd
                gameId={inviteGame._id}
                purpose="invite"
                organiserId={organiserId}
                activeIds={listsUsed(inviteRows)}
                pickedKeys={new Set(inviteRows.map((r) => pickedKey({ playerId: r.playerId, phone: r.phone })))}
                onAdd={addInviteList}
                onRemove={removeInviteList}
              />

              {inviteRegLoading ? (
                <div style={{ fontSize: 12, color: "#888", marginBottom: 10 }}>Loading venue regulars…</div>
              ) : inviteRegulars.length > 0 && (
                <div style={{ marginBottom: 12 }}>
                  <div style={{ fontSize: 11, color: "#777", marginBottom: 6 }}>Venue regulars — tap to add</div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {inviteRegulars.map((r) => {
                      const added = !!r.id && inviteRows.some((x) => x.playerId === r.id);
                      return (
                        <button
                          key={r.id || r.name}
                          type="button"
                          disabled={added}
                          onClick={() => addRegularInvitee(r)}
                          style={{ fontSize: 12, fontWeight: 600, color: added ? "#666" : "#ddd", background: added ? "#1a1a1a" : "#1c1f16", border: `1px solid ${added ? "#333" : "rgba(200,255,62,0.25)"}`, borderRadius: 20, padding: "5px 11px", cursor: added ? "default" : "pointer" }}
                        >
                          {added ? "✓ " : "+ "}{r.name} <span style={{ color: "#888" }}>· {r.games}g</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
                <input
                  value={inviteName}
                  onChange={(e) => setInviteName(e.target.value)}
                  placeholder="Name"
                  style={{ flex: 1, minWidth: 0, padding: "10px 12px", borderRadius: 9, border: "1px solid #2a2a2a", background: "#141414", color: "#fff", fontSize: 13 }}
                />
                <input
                  value={invitePhone}
                  onChange={(e) => setInvitePhone(e.target.value)}
                  placeholder="Phone"
                  inputMode="tel"
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addManualInvitee(); } }}
                  style={{ width: 130, padding: "10px 12px", borderRadius: 9, border: "1px solid #2a2a2a", background: "#141414", color: "#fff", fontSize: 13 }}
                />
                <button type="button" onClick={addManualInvitee} style={{ flexShrink: 0, padding: "0 14px", borderRadius: 9, border: "1px solid rgba(200,255,62,0.3)", background: "rgba(200,255,62,0.08)", color: "#c8ff3e", fontWeight: 700, cursor: "pointer" }}>Add</button>
              </div>

              {inviteRows.length > 0 && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 12 }}>
                  {inviteRows.map((r, i) => (
                    <span key={i} style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600, color: "#eee", background: "#1c1c1c", border: "1px solid #333", borderRadius: 20, padding: "4px 6px 4px 11px" }}>
                      {r.name}{r.phone ? ` · ${r.phone}` : ""}
                      <button onClick={() => removeInviteRow(i)} style={{ background: "none", border: "none", color: "#888", cursor: "pointer", fontSize: 14, lineHeight: 1 }}>✕</button>
                    </span>
                  ))}
                </div>
              )}

              {inviteRows.length >= 2 && (
                <div style={{ marginTop: -4, marginBottom: 12 }}>
                  <SaveAsList
                    key={inviteGame._id}
                    defaultName={defaultListName(inviteGame.title)}
                    playerIds={inviteRows.filter((r) => r.playerId).map((r) => r.playerId as string)}
                    contacts={inviteRows.filter((r) => !r.playerId && r.phone).map((r) => ({ name: r.name, phone: r.phone as string }))}
                    via="invite"
                  />
                </div>
              )}

              <button
                disabled={inviteRows.length === 0 || inviteSending}
                onClick={submitInvites}
                style={{ width: "100%", padding: 11, borderRadius: 9, border: "none", fontWeight: 800, marginBottom: 20,
                  background: inviteRows.length === 0 ? "#2a2a2a" : "#c8ff3e",
                  color: inviteRows.length === 0 ? "#888" : "#000",
                  cursor: inviteRows.length === 0 || inviteSending ? "not-allowed" : "pointer", opacity: inviteSending ? 0.7 : 1 }}
              >
                {inviteSending ? "Sending…" : inviteRows.length === 0 ? "Add someone to invite" : `Send ${inviteRows.length} invite${inviteRows.length !== 1 ? "s" : ""}`}
              </button>

              {/* ── Shared invite link ── */}
              <div style={{ fontSize: 12, fontWeight: 700, color: "#c8ff3e", textTransform: "uppercase", letterSpacing: 0.4, marginBottom: 8 }}>Shared invite link</div>
              {inviteGame.inviteLinkToken ? (
                <div style={{ border: "1px solid #262626", borderRadius: 10, padding: 12, marginBottom: 20 }}>
                  <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 10 }}>
                    <input
                      readOnly
                      value={inviteLinkUrl(inviteGame.inviteLinkToken)}
                      onFocus={(e) => e.currentTarget.select()}
                      style={{ flex: 1, minWidth: 0, padding: "9px 11px", borderRadius: 8, border: "1px solid #2a2a2a", background: "#0e0e0e", color: inviteGame.inviteLinkEnabled === false ? "#666" : "#bbb", fontSize: 12 }}
                    />
                    <button type="button" onClick={() => copyInviteLink(inviteGame.inviteLinkToken)}
                      style={{ flexShrink: 0, padding: "9px 12px", borderRadius: 8, border: "1px solid rgba(200,255,62,0.3)", background: "rgba(200,255,62,0.08)", color: "#c8ff3e", fontWeight: 700, fontSize: 12, cursor: "pointer" }}>Copy</button>
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                    <button type="button" disabled={linkBusy}
                      onClick={() => manageLink({ enabled: !(inviteGame.inviteLinkEnabled !== false) })}
                      style={{ padding: "6px 12px", borderRadius: 8, border: "1px solid #333", background: "transparent", color: inviteGame.inviteLinkEnabled === false ? "#c8ff3e" : "#f87171", fontWeight: 700, fontSize: 12, cursor: linkBusy ? "not-allowed" : "pointer" }}>
                      {inviteGame.inviteLinkEnabled === false ? "Enable link" : "Disable link"}
                    </button>
                    <button type="button" disabled={linkBusy}
                      onClick={() => manageLink({ regenerate: true })}
                      style={{ padding: "6px 12px", borderRadius: 8, border: "1px solid #333", background: "transparent", color: "#bbb", fontWeight: 700, fontSize: 12, cursor: linkBusy ? "not-allowed" : "pointer" }}>
                      ↻ Regenerate
                    </button>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, marginLeft: "auto" }}>
                      <input
                        type="number" min={1} placeholder="No limit" value={maxJoinsInput}
                        onChange={(e) => setMaxJoinsInput(e.target.value)}
                        style={{ width: 92, padding: "6px 9px", borderRadius: 8, border: "1px solid #2a2a2a", background: "#141414", color: "#fff", fontSize: 12 }}
                      />
                      <button type="button" disabled={linkBusy}
                        onClick={() => manageLink({ maxJoins: maxJoinsInput.trim() === "" ? null : Number(maxJoinsInput) })}
                        style={{ padding: "6px 12px", borderRadius: 8, border: "1px solid #333", background: "transparent", color: "#bbb", fontWeight: 700, fontSize: 12, cursor: linkBusy ? "not-allowed" : "pointer" }}>
                        Set cap
                      </button>
                    </span>
                  </div>
                  <div style={{ fontSize: 11, color: "#777", marginTop: 8 }}>
                    {inviteGame.inviteLinkEnabled === false
                      ? (isPrivateInvite
                          ? "Link is off — nobody can join through it."
                          : "Link is off — players can still join from browse.")
                      : inviteGame.requiresApproval
                        ? "Anyone with this link sends a join request for your approval."
                        : "Anyone with this link joins instantly (subject to slots)."}
                    {inviteGame.inviteLinkMaxJoins != null && ` · ${linkJoins}/${inviteGame.inviteLinkMaxJoins} link joins used`}
                  </div>
                </div>
              ) : (
                <div style={{ padding: 12, marginBottom: 20, fontSize: 12, color: "#888", background: "rgba(255,255,255,0.03)", borderRadius: 10, border: "1px solid #222" }}>
                  No link yet — <button type="button" disabled={linkBusy} onClick={() => manageLink({ regenerate: true })} style={{ background: "none", border: "none", color: "#c8ff3e", fontWeight: 700, cursor: "pointer", padding: 0 }}>generate one</button> to share.
                </div>
              )}

              {/* ── Requests to approve (public & private) ── */}
              {pending.length > 0 && (
                <div style={{ marginBottom: 12 }}>
                  <div style={{ fontSize: 11, color: "#f59e0b", marginBottom: 6, fontWeight: 700 }}>Requests to approve</div>
                  <div style={{ border: "1px solid #262626", borderRadius: 10 }}>
                    {pending.map((inv, i) => {
                      // 'approved_unpaid' = already approved, waiting on the player to pay.
                      const awaitingPayment = inv.status === 'approved_unpaid';
                      // The player's wallet does not currently cover the fee.
                      //
                      // This used to BLOCK approval, which stranded anyone who
                      // could not pay in a state nothing could clear. It no longer
                      // does — an approval the wallet cannot cover parks at
                      // 'approved_unpaid' and the player tops up and settles it
                      // themselves. So this is a heads-up, not a gate: refusing to
                      // approve a player with an empty wallet would only make them
                      // recharge before you had even said yes.
                      const willNeedToPay = !awaitingPayment && inv.canAfford === false;
                      const shortfall = Math.round((inv.walletShortfallPaise || 0) / 100);
                      return (
                      <div key={inv._id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 12px", borderBottom: i < pending.length - 1 ? "1px solid #1c1c1c" : "none" }}>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ fontSize: 14, fontWeight: 600, color: "#eee" }}>{nameOf(inv)}</div>
                          <div style={{ fontSize: 11, color: (awaitingPayment || willNeedToPay) ? "#f59e0b" : "#777" }}>
                            {awaitingPayment
                              ? "Approved — waiting for the player to complete payment"
                              : willNeedToPay
                                ? (shortfall > 0
                                    ? `Wallet is short by ₹${shortfall} — they'll be asked to top up once you approve.`
                                    : "Wallet won't cover the fee — they'll be asked to top up once you approve.")
                                : invitedByText(inv)}
                          </div>
                        </div>
                        {inv.token && (
                          <button
                            onClick={() => copyInviteLink(inv.token)}
                            title="Copy invite link"
                            style={{ flexShrink: 0, padding: "6px 9px", borderRadius: 8, border: "1px solid #333", background: "transparent", color: "#bbb", fontSize: 13, cursor: "pointer" }}
                          >🔗</button>
                        )}
                        <button
                          disabled={!!inviteActionId}
                          onClick={() => respondToInvite(inv._id, "reject")}
                          style={{ flexShrink: 0, padding: "6px 12px", borderRadius: 8, border: "1px solid rgba(248,113,113,0.35)", background: "transparent", color: "#f87171", fontWeight: 700, fontSize: 12, cursor: "pointer" }}
                        >
                          {inviteActionId === inv._id + "reject" ? "…" : "Reject"}
                        </button>
                        {awaitingPayment ? (
                          <button
                            disabled
                            title="Approved already — waiting for the player to complete payment"
                            style={{ flexShrink: 0, padding: "6px 14px", borderRadius: 8, border: "1px solid #333", background: "transparent", color: "#666", fontWeight: 700, fontSize: 12, cursor: "not-allowed" }}
                          >
                            Awaiting payment
                          </button>
                        ) : (
                          <button
                            disabled={!!inviteActionId}
                            onClick={() => respondToInvite(inv._id, "approve")}
                            title={willNeedToPay ? "They'll be asked to pay the balance before their spot is locked" : undefined}
                            style={{ flexShrink: 0, padding: "6px 14px", borderRadius: 8, border: "none", background: "#c8ff3e", color: "#000", fontWeight: 800, fontSize: 12, cursor: "pointer" }}
                          >
                            {inviteActionId === inv._id + "approve" ? "…" : "Approve"}
                          </button>
                        )}
                      </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {sent.length > 0 && (
                <>
                  <div style={{ fontSize: 12, fontWeight: 700, color: "#c8ff3e", textTransform: "uppercase", letterSpacing: 0.4, margin: "4px 0 8px" }}>
                    Invitations <span style={{ color: "#777" }}>({sent.length})</span>
                  </div>
                  <div style={{ border: "1px solid #262626", borderRadius: 10 }}>
                    {sent.map((inv, i) => (
                      <div key={inv._id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, padding: "10px 12px", borderBottom: i < sent.length - 1 ? "1px solid #1c1c1c" : "none" }}>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 14, fontWeight: 600, color: "#eee" }}>{nameOf(inv)}</div>
                          <div style={{ fontSize: 11, color: "#777" }}>{invitedByText(inv)}</div>
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                          {inv.token && ['invited', 'approved_unpaid'].includes(inv.status) && (
                            <button
                              onClick={() => copyInviteLink(inv.token)}
                              title="Copy invite link"
                              style={{ flexShrink: 0, padding: "5px 8px", borderRadius: 8, border: "1px solid #333", background: "transparent", color: "#bbb", fontSize: 12.5, cursor: "pointer" }}
                            >🔗</button>
                          )}
                          {badge(inv.status)}
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}

              {pending.length === 0 && sent.length === 0 && (
                <div style={{ padding: 16, textAlign: "center", color: "#999", fontSize: 13, background: "rgba(255,255,255,0.03)", borderRadius: 10, border: "1px solid #222" }}>
                  No invitations yet — add players above to get started.
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {fetchError && (
        <div style={{
          marginBottom: 14,
          background: "rgba(248,113,113,0.08)",
          border: "1px solid rgba(248,113,113,0.28)",
          color: "#fda4af",
          borderRadius: 10,
          padding: "10px 12px",
          fontSize: 13,
          fontWeight: 600,
        }}>
          {fetchError}
        </div>
      )}

      {/* Tab Navigation */}
      <div className="tabs-section">
        <div className="tab-navigation">
          <Link
            href={`/dashboard/organizer/${organiserId}`}
            className={`tab-btn ${view === 'upcoming' ? 'active' : ''}`}
            aria-current={view === 'upcoming' ? 'page' : undefined}
          >
            <span className="tab-icon">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>
              </svg>
            </span>
            <span className="tab-text">Upcoming Events</span>
            <span className="tab-badge">{scopeCounts?.upcoming ?? upcomingGames.length}</span>
          </Link>
          <Link
            href={`/dashboard/organizer/${organiserId}/past-events`}
            className={`tab-btn ${view === 'past' ? 'active' : ''}`}
            aria-current={view === 'past' ? 'page' : undefined}
          >
            <span className="tab-icon">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
              </svg>
            </span>
            <span className="tab-text">Past Events</span>
            <span className="tab-badge">{scopeCounts?.past ?? pastGames.length}</span>
            {(postGameSummary?.attention ?? 0) > 0 && (
              <span className="tab-badge tab-badge-attention" title="Past games waiting on you — a decision, attendance or ratings">
                {postGameSummary!.attention} to review
              </span>
            )}
          </Link>
        </div>
      </div>

      {/* Past Events groups — what is left to do after each game. Outside the
          filter bar's games.length guard: a group with nothing in it still has
          to be leavable. */}
      {view === 'past' && postGameSummary && (
        <div className="postgame-groups" role="group" aria-label="Filter past games by what is left to do">
          <button
            type="button"
            className={`postgame-group ${postGameFilter === 'all' ? 'active' : ''}`}
            onClick={() => setPostGameFilter('all')}
          >
            All
          </button>
          {POST_GAME_GROUPS.map((g) => (
            <button
              key={g.key}
              type="button"
              title={g.hint}
              className={`postgame-group ${g.attention ? 'attention' : ''} ${postGameFilter === g.key ? 'active' : ''}`}
              onClick={() => setPostGameFilter(g.key)}
            >
              {g.label}
              <span className="postgame-group-count">{postGameSummary.counts[g.key] ?? 0}</span>
            </button>
          ))}
          <span className="postgame-groups-note">Last {postGameSummary.windowDays} days</span>
        </div>
      )}

      {/* Filter / Search Bar — kept while a filter is on, or an empty result
          would take away the controls needed to undo it. */}
      {!loading && (games.length > 0 || hasActiveFilters || (view === 'upcoming' && plannedGames.length > 0)) && (
        <div className="filter-bar">
          <div className="filter-search-wrap">
            <svg className="filter-search-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>
            </svg>
            <input
              className="filter-search-input"
              type="text"
              placeholder="Search by title, venue, city, format…"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button className="filter-search-clear" onClick={() => setSearchQuery('')} title="Clear search">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
                </svg>
              </button>
            )}
          </div>

          {view === 'upcoming' && (plannedGames.length > 0 || showKind !== 'all') && (
            <select
              className="filter-select"
              value={showKind}
              onChange={e => setShowKind(e.target.value as ShowKind)}
              title="Planned = recurring games not created yet (next 30 days)"
              aria-label="Show live games, planned recurring games, or both"
            >
              <option value="all">Live + planned ({(scopeCounts?.upcoming ?? 0) + plannedGames.length})</option>
              <option value="live">Live only ({scopeCounts?.upcoming ?? 0})</option>
              <option value="planned">Planned only ({plannedGames.length})</option>
            </select>
          )}

          <select
            className="filter-select"
            value={plannedOnly ? 'all' : filterStatus}
            onChange={e => setFilterStatus(e.target.value)}
            disabled={plannedOnly}
            title={plannedOnly ? "Planned games have no status until they go live" : undefined}
          >
            <option value="all">All Status</option>
            {STATUS_OPTIONS[view].map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>

          <select className="filter-select" value={filterFormat} onChange={e => setFilterFormat(e.target.value)}>
            <option value="all">All Formats</option>
            {allFormatsWithPlanned.map(f => <option key={f} value={f}>{f}</option>)}
          </select>

          {seriesOptions.length > 0 && (
            <select className="filter-select" value={filterSeries} onChange={e => setFilterSeries(e.target.value)} title="Which recurring schedule a game comes from">
              <option value="all">All Schedules</option>
              <option value="recurring">Any recurring</option>
              {!plannedOnly && <option value="one-off">One-off games</option>}
              {seriesOptions.map((sr) => (
                <option key={sr._id} value={sr._id}>
                  {sr.name}{sr.status && sr.status !== 'active' ? ` (${sr.status})` : ''}
                </option>
              ))}
            </select>
          )}

          <select className="filter-select filter-sort" value={sortBy} onChange={e => setSortBy(e.target.value)}>
            <option value="date-asc">Date ↑</option>
            <option value="date-desc">Date ↓</option>
            <option value="fee-asc">Fee ↑</option>
            <option value="fee-desc">Fee ↓</option>
            <option value="players-desc">Most Players</option>
          </select>

          {hasActiveFilters && (
            <button className="filter-clear-btn" onClick={clearFilters} title="Clear all filters">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
              </svg>
              Clear
            </button>
          )}

          <span className="filter-result-count">
            {plannedOnly ? (
              <>{plannedShown.length} / {plannedGames.length} planned</>
            ) : (
              <>
                {listTotal}
                {' '}/{' '}
                {(view === 'upcoming' ? scopeCounts?.upcoming : scopeCounts?.past) ?? listTotal} events
                {view === 'upcoming' && showKind === 'all' && plannedGames.length > 0 && (
                  <> · {plannedShown.length} planned</>
                )}
              </>
            )}
          </span>
        </div>
      )}

      {/* Table Section */}
      {/* <div className="table-section"> */}
        {loading ? (
          <div className="loading-container">
            <div className="spinner"></div>
            <p>Loading events...</p>
          </div>
        ) : view === 'upcoming' ? (
          upcomingItems.length === 0 ? (
            <div className="empty-state">
              <div className="empty-icon">
                <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.4 }}>
                  <rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>
                </svg>
              </div>
              {hasActiveFilters ? (
                <>
                  <h3>No events match your filters</h3>
                  <p>Try adjusting your search or filters</p>
                  <button className="btn-primary" onClick={clearFilters}>Clear Filters</button>
                </>
              ) : plannedOnly ? (
                <>
                  <h3>No planned recurring games</h3>
                  <p>Nothing is scheduled to go live in the next 30 days</p>
                  <button className="btn-primary" onClick={() => setShowKind('all')}>Show all events</button>
                </>
              ) : (
                <>
                  <h3>No upcoming events</h3>
                  <p>{showKind === 'live' && plannedGames.length ? `${plannedGames.length} planned recurring game${plannedGames.length === 1 ? " is" : "s are"} hidden` : "Create your first event to get started"}</p>
                  {showKind === 'live' && plannedGames.length ? (
                    <button className="btn-primary" onClick={() => setShowKind('all')}>Show planned games</button>
                  ) : (
                    <button className="btn-primary" disabled={!canCreate} title={createPerm.note || undefined}
                      onClick={() => router.push(`/dashboard/organizer/${organiserId}/create-event`)}>
                      <span>+ </span>Create Event
                    </button>
                  )}
                </>
              )}
            </div>
          ) : (
            <>
            <div className="games-list" style={refiltering ? { opacity: 0.55, transition: "opacity .15s" } : undefined} aria-busy={refiltering}>
              {visibleItems.map((item) => {
                if (item.kind === 'planned') {
                  const p = item.planned;
                  const menuKey = `planned-${p.occurrenceId}`;
                  return (
                    <PlannedGameCard
                      key={menuKey}
                      p={p}
                      scheduleHref={`/dashboard/organizer/${organiserId}/recurring?series=${p.series._id}`}
                      isMenuOpen={openMenuGameId === menuKey}
                      onToggleMenu={() => setOpenMenuGameId(openMenuGameId === menuKey ? null : menuKey)}
                      busy={plannedBusyId === p.occurrenceId}
                      onMove={() => { setMovingPlanned(p); setOpenMenuGameId(null); }}
                      onEdit={() => openPlannedEdit(p)}
                      onCreateNow={() => {
                        setOpenMenuGameId(null);
                        // A clean date is created straight away; one that clashes
                        // is asked about first, because creating it overrides the
                        // clash the card is warning about.
                        if (p.goLiveState === 'blocked' || p.conflicts.length > 0) setCreatingPlanned(p);
                        else createPlannedNow(p);
                      }}
                      onCancelDate={() => { setSkippingPlanned(p); setOpenMenuGameId(null); }}
                    />
                  );
                }
                const game = item.game;
                return (
                <GameCard
                key={game._id}
                game={game}
                seriesName={game.recurringSeries ? seriesNameById.get(String(game.recurringSeries)) ?? "Recurring" : undefined}
                isMenuOpen={openMenuGameId === game._id}
                onToggleMenu={() => setOpenMenuGameId(openMenuGameId === game._id ? null : game._id)}
                onPlayers={() => {
                  setSelectedGame(game);
                  setShowPlayersModal(true);
                }}
                onEdit={() => {
                  setSelectedGame(game);
                  setShowEditModal(true);
                }}
                onConfirm={() => handleConfirmGame(game._id)}
                onSwitch={() => requestSwitchFormat(game)}
                onSOS={() => requestSendSos(game)}
                onWithdraw={() => handleOrganiserWithdraw(game._id)}
                onComplete={() => {
                  setPostGameTarget(game);
                  setShowPostGameModal(true);
                }}
                onCancel={() => openCancelModal(game)}
                onInvite={()=>openInviteModal(game)}
                onManageCoOrgs={() => { setCoOrgGame(game); setOpenMenuGameId(null); }}
                onFacilitators={() => { setFacilitatorGame(game); setOpenMenuGameId(null); }}
                onTeamHistory={() => { setTeamHistoryGame(game); setOpenMenuGameId(null); }}
                onSosHistory={() => { setSosHistoryGame(game); setOpenMenuGameId(null); }}
              />
                );
              })}
          </div>
            {/* Scrolling to here shows the next 10 cards, live and planned
                together. The button is the fallback for keyboard users and
                for anything without IntersectionObserver. */}
            {moreToShow && (
              <div className="kk-load-more" ref={sentinelRef}>
                <button type="button" className="kk-load-more-btn" onClick={showMore} disabled={loadingMore}>
                  {loadingMore ? "Loading…" : "Show more events"}
                </button>
                <span className="kk-load-more-count" aria-live="polite">
                  {visibleItems.length} of {upcomingTotal}
                </span>
              </div>
            )}
            </>
          )
        ) : (
          filteredPast.length === 0 ? (
            <div className="empty-state">
              <div className="empty-icon">
                <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.4 }}>
                  <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
                </svg>
              </div>
              {hasActiveFilters ? (
                <>
                  <h3>No events match your filters</h3>
                  <p>Try adjusting your search or filters</p>
                  <button className="btn-primary" onClick={clearFilters}>Clear Filters</button>
                </>
              ) : (
                <>
                  <h3>No past events yet</h3>
                  <p>Completed events will appear here</p>
                </>
              )}
            </div>
          ) : (
            <>
            <div className="games-list" style={refiltering ? { opacity: 0.55, transition: "opacity .15s" } : undefined} aria-busy={refiltering}>
              {filteredPast.map((game) => (
                <GameCard
                  key={game._id}
                  game={game}
                  variant="past"
                  isMenuOpen={openMenuGameId === game._id}
                  onToggleMenu={() => setOpenMenuGameId(openMenuGameId === game._id ? null : game._id)}
                  onPlayers={() => {
                    setSelectedGame(game);
                    setShowPlayersModal(true);
                  }}
                  onComplete={() => {
                    setPostGameTarget(game);
                    setShowPostGameModal(true);
                  }}
                  onCancel={() => openCancelModal(game)}
                  onTeamHistory={() => { setTeamHistoryGame(game); setOpenMenuGameId(null); }}
                  onSosHistory={() => { setSosHistoryGame(game); setOpenMenuGameId(null); }}
                />
              ))}
            </div>
            {/* Scrolling to here reveals the next page. The button is the
                fallback for keyboard users and for anything without
                IntersectionObserver. */}
            {hasMorePage && (
              <div className="kk-load-more" ref={sentinelRef}>
                <button type="button" className="kk-load-more-btn" onClick={loadMore} disabled={loadingMore}>
                  {loadingMore ? "Loading…" : "Show more events"}
                </button>
                <span className="kk-load-more-count" aria-live="polite">
                  {shownGames.length} of {listTotal}
                </span>
              </div>
            )}
            </>
          )
        )}
     
      {/* </div> */}

      {/* Modals */}
      {showEditModal && selectedGame && (
        <EditEventModal
          gameId={selectedGame._id}
          initialData={selectedGame}
          onClose={() => {
            setShowEditModal(false);
            setSelectedGame(null);
          }}
          onSuccess={() => {
            fetchGames({ silent: true });
          }}
          onParticipationChange={() => fetchGames({ silent: true })}
        />
      )}

      {coOrgGame && (
        <CoOrganiserModal
          gameId={coOrgGame._id}
          gameTitle={coOrgGame.title}
          initialCoOrganisers={coOrgGame.coOrganisers || []}
          onClose={() => setCoOrgGame(null)}
          onChanged={() => fetchGames({ silent: true })}
        />
      )}

      {facilitatorGame && (
        <FacilitatorsModal
          gameId={facilitatorGame._id}
          gameTitle={facilitatorGame.title}
          onClose={() => setFacilitatorGame(null)}
          onChanged={() => fetchGames({ silent: true })}
        />
      )}

      {showPlayersModal && selectedGame && (
        <PlayerDetailsModal
          gameId={selectedGame._id}
          gameName={selectedGame.title}
          gameStatus={selectedGame.status}
          matchRecording={selectedGame.matchRecording}
          players={selectedGame.registrations || []}
          waitlist={selectedGame.waitlist || []}
          guestWaitlist={selectedGame.guestWaitlist || []}
          totalSlots={selectedGame.totalSlots}
          spotsRemaining={typeof selectedGame.spotsRemaining === 'number' ? selectedGame.spotsRemaining : undefined}
          organiserIsPlaying={Boolean(selectedGame.organiserIsPlaying)}
          scheduledAt={selectedGame.scheduledAt}
          venue={selectedGame.turf?.name}
          location={selectedGame.turf?.address?.city || selectedGame.turf?.location || ''}
          feeInPaise={selectedGame.feeInPaise}
          format={selectedGame.format}
          reportingMinsBeforeGame={selectedGame.reportingMinsBeforeGame}
          hostInfo={selectedGame.hostInfo || null}
          pricing={selectedGame.pricing || null}
          hasTeams={Boolean(selectedGame.teamDistributionRun)}
          shareGame={selectedGame}
          pendingRequests={(selectedGame.invitations || []).filter((i: any) => i.status === "pending").length}
          // Invite is where a private game's link is turned on and join requests
          // are approved — view-only co-organisers can do neither.
          onOpenInvite={selectedGame.myRole === "view" ? undefined : () => {
            const g = selectedGame;
            setShowPlayersModal(false);
            setSelectedGame(null);
            openInviteModal(g);
          }}
          organiserNames={organiserNamesOf(selectedGame)}
          autoTeamsState={{
            // Absent reads as ON, as it does on the backend (utils/autoTeams.js).
            on: selectedGame.autoTeamDistribution !== false,
            announced: Boolean(selectedGame.publishedTeamSheet || selectedGame.autoTeams?.sentAt),
            teamsPublished: Boolean(selectedGame.teamsPublished),
            awaitingPublish: selectedGame.autoTeams?.awaitingPublish || null,
            failedAt: selectedGame.autoTeams?.failedAt || null,
            failReason: selectedGame.autoTeams?.failReason || null,
            promptedAt: selectedGame.autoTeams?.promptedAt || null,
            minPlayers: typeof selectedGame.minPlayers === "number" ? selectedGame.minPlayers : null,
          }}
          onToggleOrganiserPlaying={() => handleOrganiserWithdraw(selectedGame._id)}
          onRemoveRegistration={async (regId) => {
            await handleRemoveRegistration(selectedGame._id, regId);
          }}
          onRefresh={() => refreshSelectedGame(false)}
          // Merged, not replaced: callers send either a full game (add-player,
          // add-guest, approve) or just the fields they changed, and a partial
          // patch must not blank out the rest of the game.
          onGameUpdate={(updated) => {
            patchGames((g) => g._id === updated._id ? { ...g, ...updated } : g);
            setSelectedGame((prev: any) => prev?._id === updated._id ? { ...prev, ...updated } : prev);
          }}
          isRefreshing={modalRefreshing}
          onClose={() => {
            setShowPlayersModal(false);
            setSelectedGame(null);
          }}
        />
      )}

      {showPostGameModal && postGameTarget && (
        <PostGameModal
          game={postGameTarget}
          // Attendance may already have been saved on the way out, which moves
          // the game to its next group — refresh rather than wait for the poll.
          onClose={() => { setShowPostGameModal(false); setPostGameTarget(null); fetchGames({ silent: true }); }}
          onDone={() => {
            setShowPostGameModal(false);
            setPostGameTarget(null);
            showToast("success", "Ratings Saved!", "Post-game report complete.");
            fetchGames({ silent: true });
          }}
        />
      )}

      {showCancelModal && cancelTargetGame && (
        <div className="modal-overlay" onClick={() => { setShowCancelModal(false); setCancelTargetGame(null); setCancelMessage(""); }}>
          <div className="modal-content" style={{ maxWidth: 440 }} onClick={(e) => e.stopPropagation()}>
            {/* Header: warning icon + title + summary */}
            <div style={{ display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center", gap: 12 }}>
              <div
                style={{
                  width: 56,
                  height: 56,
                  borderRadius: "50%",
                  background: "rgba(192,57,43,0.14)",
                  border: "1px solid rgba(192,57,43,0.45)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontSize: 28,
                  lineHeight: 1,
                }}
              >
                ⚠️
              </div>
              <h2 style={{ margin: 0, fontSize: 20, fontWeight: 700, color: "#fff", letterSpacing: "-0.01em" }}>
                Cancel this event?
              </h2>
              <p style={{ margin: 0, color: "#9ca3af", fontSize: 14, lineHeight: 1.55 }}>
                You're about to cancel <strong style={{ color: "#fff" }}>{cancelTargetGame.title}</strong>.
                All registered players will be <strong style={{ color: "#fff" }}>refunded</strong> and notified by email.
              </p>
            </div>

            {/* Message field */}
            <div style={{ marginTop: 22 }}>
              <label style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 8, color: "#d1d5db" }}>
                Message to players <span style={{ color: "#6b7280", fontWeight: 400 }}>(optional)</span>
              </label>
              <textarea
                rows={4}
                value={cancelMessage}
                onChange={(e) => setCancelMessage(e.target.value)}
                placeholder="e.g. Due to bad weather, we're unable to host this event. Apologies for the inconvenience."
                style={{
                  width: "100%",
                  background: "rgba(0,0,0,0.35)",
                  border: "1px solid rgba(255,255,255,0.12)",
                  color: "#fff",
                  borderRadius: 8,
                  padding: "10px 12px",
                  fontSize: 13,
                  lineHeight: 1.5,
                  resize: "vertical",
                  boxSizing: "border-box",
                  outline: "none",
                }}
                onFocus={(e) => (e.currentTarget.style.borderColor = "rgba(192,57,43,0.6)")}
                onBlur={(e) => (e.currentTarget.style.borderColor = "rgba(255,255,255,0.12)")}
              />
              <p style={{ margin: "8px 0 0", color: "#6b7280", fontSize: 12, lineHeight: 1.4 }}>
                This note is included in the cancellation email each player receives.
              </p>
            </div>

            {/* Actions */}
            <div style={{ display: "flex", gap: 10, marginTop: 24 }}>
              <button
                type="button"
                onClick={() => { setShowCancelModal(false); setCancelTargetGame(null); setCancelMessage(""); }}
                disabled={cancellingId === cancelTargetGame._id}
                style={{
                  flex: 1,
                  padding: "11px 16px",
                  borderRadius: 8,
                  cursor: cancellingId === cancelTargetGame._id ? "not-allowed" : "pointer",
                  background: "rgba(255,255,255,0.06)",
                  border: "1px solid rgba(255,255,255,0.14)",
                  color: "#e5e7eb",
                  fontWeight: 600,
                  fontSize: 14,
                }}
              >
                Go Back
              </button>
              <button
                type="button"
                className="btn-cancel-confirm"
                disabled={cancellingId === cancelTargetGame._id}
                onClick={() => handleCancelGame(cancelTargetGame._id, cancelMessage)}
                style={{
                  flex: 1,
                  padding: "11px 16px",
                  borderRadius: 8,
                  background: "#c0392b",
                  color: "#fff",
                  border: "none",
                  fontWeight: 600,
                  fontSize: 14,
                  cursor: cancellingId === cancelTargetGame._id ? "not-allowed" : "pointer",
                  opacity: cancellingId === cancelTargetGame._id ? 0.7 : 1,
                }}
              >
                {cancellingId === cancelTargetGame._id ? "Cancelling…" : "Confirm Cancel"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
