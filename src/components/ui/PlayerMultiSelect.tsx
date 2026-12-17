"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { buildApiUrl, getSession, resolveImageUrl } from "@/utils/api";
import "./PlayerMultiSelect.css";

export interface PlayerOption {
  id: string;
  name: string;
  /** Their photo, when they have one — two players called Rahul look alike as text. */
  profileImage?: string | null;
  /** A second line to tell people apart when there is no photo (masked phone, games). */
  detail?: string;
}

type SearchResponse = {
  success?: boolean;
  data?: Array<{ _id: string; name?: string; profileImage?: string | null; phone?: string; totalGamesPlayed?: number }>;
};

const SEARCH_DEBOUNCE_MS = 200;
// Answers already fetched, by search term, shared by every picker on the page:
// a ratings table has two pickers per row, and an organiser typing "rah" into
// the next row should not wait for the same answer again.
const SEARCH_CACHE_TTL_MS = 2 * 60 * 1000;
const searchCache = new Map<string, { at: number; results: PlayerOption[] }>();

// Teammate lists already fetched, by the caller's key (one per player being
// rated): the Play with and Play against pickers on a row ask for the same list,
// and re-opening a picker should not wait for it again.
const TEAMMATES_TTL_MS = 2 * 60 * 1000;
const teammatesCache = new Map<string, { at: number; list: Promise<PlayerOption[]> }>();
const loadTeammates = (key: string, load: () => Promise<PlayerOption[]>) => {
  const hit = teammatesCache.get(key);
  if (hit && Date.now() - hit.at < TEAMMATES_TTL_MS) return hit.list;
  const list = load().catch((err) => { teammatesCache.delete(key); throw err; });
  teammatesCache.set(key, { at: Date.now(), list });
  return list;
};

const lastDigits = (phone?: string) => {
  const d = (phone || "").replace(/\D/g, "");
  return d.length >= 4 ? `••${d.slice(-4)}` : "";
};

const toOption = (p: NonNullable<SearchResponse["data"]>[number]): PlayerOption => ({
  id: String(p._id),
  name: p.name || "Unknown player",
  profileImage: p.profileImage || null,
  detail: [lastDigits(p.phone), p.totalGamesPlayed ? `${p.totalGamesPlayed} games` : ""].filter(Boolean).join(" · ") || undefined,
});

/**
 * A small round photo, or the player's initials when there is none (or it
 * fails). A photo is clickable and opens full size — the face sits inside the
 * row's "add" button and the chip, so the click is stopped here and never
 * reaches them: looking at someone must not pick them.
 */
function PlayerFace({ option, size, onZoom }: {
  option: PlayerOption;
  size: number;
  onZoom?: (src: string, name: string) => void;
}) {
  const [failed, setFailed] = useState(false);
  const src = option.profileImage && !failed ? resolveImageUrl(option.profileImage) : "";
  const initials = (option.name || "?").trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
  const style = { width: size, height: size, fontSize: Math.round(size * 0.4) };
  if (!src) return <span className="pms-face" style={style} aria-hidden="true">{initials}</span>;
  const zoom = (e: React.SyntheticEvent) => {
    e.preventDefault();
    e.stopPropagation();
    onZoom?.(src, option.name);
  };
  return (
    <span
      className={`pms-face${onZoom ? " zoomable" : ""}`}
      style={style}
      role={onZoom ? "button" : undefined}
      tabIndex={onZoom ? 0 : undefined}
      aria-label={onZoom ? `View ${option.name}'s photo` : undefined}
      title={onZoom ? `View ${option.name}'s photo` : undefined}
      onClick={onZoom ? zoom : undefined}
      onKeyDown={onZoom ? (e) => { if (e.key === "Enter" || e.key === " ") zoom(e); } : undefined}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt="" loading="lazy" onError={() => setFailed(true)} />
    </span>
  );
}

/** The photo full size, over everything. Click anywhere or press Escape to close. */
function PhotoZoom({ src, name, onClose, boxRef }: {
  src: string;
  name: string;
  onClose: () => void;
  boxRef: React.RefObject<HTMLDivElement | null>;
}) {
  // Focus the overlay so Escape reaches IT — left on the menu's search box,
  // Escape would close the menu and leave the photo up.
  useEffect(() => { boxRef.current?.focus(); }, [boxRef]);
  return (
    <div
      ref={boxRef}
      className="pms-zoom"
      role="dialog"
      aria-label={`${name}'s photo`}
      tabIndex={-1}
      onClick={onClose}
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt={name} />
      <span className="pms-zoom-name">{name}</span>
    </div>
  );
}
const MIN_SEARCH_CHARS = 2;
const MENU_HEIGHT = 300;
const MENU_MIN_WIDTH = 240;

/**
 * Pick several players.
 *
 * Selections show as removable chips rather than collapsing into "Ana (+3)":
 * the whole point of a pairing column is being able to read who is paired with
 * whom while scanning down it, and a count you have to open a menu to expand
 * defeats that.
 *
 * The menu is rendered through a portal and positioned against the viewport.
 * Both places this is used sit inside a horizontally scrolling table, and
 * `overflow-x: auto` forces the other axis to `auto` too — so an
 * absolutely-positioned menu gets clipped by the table rather than floating
 * over it. A portal is the only way out of that box.
 *
 * `suggestions` are shown the moment the menu opens, before anything is typed.
 * Almost every pairing an organiser makes is between two of their own regulars,
 * so making them type first to see anyone is friction with no payoff. Typing
 * then searches wider, through `remoteSearch`.
 */
export function PlayerMultiSelect({
  variant,
  selected,
  options = [],
  suggestions = [],
  teammates,
  onToggle,
  remoteSearch = false,
  excludeIds = [],
  disabled = false,
  addLabel = "Add",
  emptyLabel = "NA",
}: {
  variant: "with" | "against";
  selected: PlayerOption[];
  /** A complete candidate list the caller already holds — no searching needed. */
  options?: PlayerOption[];
  /** Shown before anything is typed, when the full list is too big to hold. */
  suggestions?: PlayerOption[];
  /**
   * The people who have played alongside the player this picker is for, loaded
   * when the menu first opens and listed FIRST, under their own heading —
   * a pairing is between two people who have shared a pitch. `key` names the
   * list (one per player) so both pickers on a row share one request.
   */
  teammates?: { key: string; load: () => Promise<PlayerOption[]> };
  onToggle: (option: PlayerOption) => void;
  remoteSearch?: boolean;
  excludeIds?: string[];
  disabled?: boolean;
  addLabel?: string;
  emptyLabel?: string;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<PlayerOption[]>([]);
  const [searching, setSearching] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const [pos, setPos] = useState<{ top: number; left: number; width: number; flip: boolean } | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const zoomRef = useRef<HTMLDivElement>(null);
  const [zoomed, setZoomed] = useState<{ src: string; name: string } | null>(null);
  const openZoom = (src: string, name: string) => setZoomed({ src, name });

  useEffect(() => setMounted(true), []);

  const [mates, setMates] = useState<{ key: string; list: PlayerOption[] } | null>(null);
  const [matesState, setMatesState] = useState<"idle" | "loading" | "failed">("idle");
  const matesKey = teammates?.key;
  // The loader is read through a ref: callers may hand a fresh function every
  // render, and the KEY is what says which list this is.
  const matesLoadRef = useRef(teammates?.load);
  useEffect(() => { matesLoadRef.current = teammates?.load; });
  const matesList = mates && mates.key === matesKey ? mates.list : null;
  useEffect(() => {
    const load = matesLoadRef.current;
    if (!isOpen || !matesKey || !load || matesList) return;
    let live = true;
    setMatesState("loading");
    loadTeammates(matesKey, load)
      .then((list) => { if (live) { setMates({ key: matesKey, list }); setMatesState("idle"); } })
      .catch(() => { if (live) setMatesState("failed"); });
    return () => { live = false; };
  }, [isOpen, matesKey, matesList]);

  const place = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const roomBelow = window.innerHeight - r.bottom;
    // Open upwards only when below genuinely will not fit AND above is roomier,
    // so a row near the bottom of a long table stays usable.
    const flip = roomBelow < MENU_HEIGHT && r.top > roomBelow;
    const width = Math.max(r.width, MENU_MIN_WIDTH);
    setPos({
      top: flip ? r.top - 6 : r.bottom + 6,
      // Keep the menu on screen when the trigger sits against the right edge.
      left: Math.min(r.left, Math.max(8, window.innerWidth - width - 8)),
      width,
      flip,
    });
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    place();
    // `capture` so scrolling the TABLE moves the menu too, not just the window.
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [isOpen, place]);

  useEffect(() => {
    if (!isOpen) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target) || zoomRef.current?.contains(target)) return;
      setIsOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [isOpen]);

  // Debounced remote lookup. The AbortController matters more than the debounce:
  // without it a slow early keystroke can land after a fast later one and
  // overwrite the results with stale names.
  useEffect(() => {
    if (!remoteSearch || !isOpen) return;

    const term = query.trim();
    if (term.length < MIN_SEARCH_CHARS) {
      setResults([]);
      setSearching(false);
      return;
    }

    const key = term.toLowerCase();
    const cached = searchCache.get(key);
    if (cached && Date.now() - cached.at < SEARCH_CACHE_TTL_MS) {
      setResults(cached.results);
      setSearching(false);
      return;
    }

    const controller = new AbortController();
    // Shown at once, not after the debounce, so the list never looks finished
    // while the wider search is still out.
    setSearching(true);
    const timer = setTimeout(async () => {
      const { token } = getSession();
      if (!token) { setSearching(false); return; }
      try {
        const res = await fetch(
          buildApiUrl(`/api/v1/organisers/search-players?q=${encodeURIComponent(term)}`),
          { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal }
        );
        const data: SearchResponse = await res.json();
        if (res.ok && data.success) {
          const found = (data.data || []).map(toOption);
          searchCache.set(key, { at: Date.now(), results: found });
          setResults(found);
        }
      } catch {
        /* aborted or offline — leave the previous results alone */
      } finally {
        if (!controller.signal.aborted) setSearching(false);
      }
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, remoteSearch, isOpen]);

  const selectedIds = useMemo(() => new Set(selected.map((s) => s.id)), [selected]);
  const excluded = useMemo(() => new Set(excludeIds), [excludeIds]);
  const term = query.trim().toLowerCase();

  // Whatever the caller gave us, plus whatever the server found, deduped and
  // with anything already picked or ruled out taken away.
  const mateIds = useMemo(() => new Set((matesList || []).map((m) => m.id)), [matesList]);
  const candidates = useMemo(() => {
    const matches = (o: PlayerOption) => !term || o.name.toLowerCase().includes(term);
    // Teammates lead; anyone else the caller offered follows.
    const local = [...(matesList || []), ...(options.length > 0 ? options : suggestions)].filter(matches);
    const merged: PlayerOption[] = [];
    const seen = new Set<string>();
    const remoteById = new Map(results.map((r) => [r.id, r]));
    for (const opt of [...local, ...results]) {
      if (seen.has(opt.id) || selectedIds.has(opt.id) || excluded.has(opt.id)) continue;
      seen.add(opt.id);
      const remote = remoteById.get(opt.id);
      merged.push(remote && remote !== opt
        ? { ...opt, profileImage: opt.profileImage || remote.profileImage, detail: opt.detail || remote.detail }
        : opt);
    }
    return merged;
  }, [matesList, options, suggestions, results, term, selectedIds, excluded]);
  const firstMate  = candidates.findIndex((c) => mateIds.has(c.id));
  const firstOther = mateIds.size > 0 ? candidates.findIndex((c) => !mateIds.has(c.id)) : -1;

  useEffect(() => { setHighlight(0); }, [term, isOpen]);

  const close = () => { setIsOpen(false); setQuery(""); };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") { event.preventDefault(); close(); return; }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setHighlight((h) => Math.min(h + 1, candidates.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setHighlight((h) => Math.max(h - 1, 0));
    } else if (event.key === "Enter" && candidates[highlight]) {
      event.preventDefault();
      onToggle(candidates[highlight]);
    }
  };

  const isWith = variant === "with";
  const tone = isWith ? "pms-with" : "pms-against";

  const menu = pos && (
    <div
      ref={menuRef}
      className={`pms-menu ${tone}`}
      style={{
        top: pos.top,
        left: pos.left,
        minWidth: pos.width,
        transform: pos.flip ? "translateY(-100%)" : undefined,
      }}
      onKeyDown={onKeyDown}
    >
      <div className="pms-search-wrap">
        <input
          className="pms-search"
          placeholder={remoteSearch ? "Search players…" : "Filter…"}
          value={query}
          autoFocus
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
        />
      </div>

      <div className="pms-list">
        {candidates.length > 0 ? (
          <>
          {matesState === "loading" && !term && (
            <div className="pms-searching">Finding who they&apos;ve played with…</div>
          )}
          {candidates.map((opt, i) => (
            <React.Fragment key={opt.id}>
            {i === firstMate && <div className="pms-section">Played with them</div>}
            {i === firstOther && firstMate >= 0 && <div className="pms-section">Others</div>}
            <button
              type="button"
              className={`pms-option ${i === highlight ? "highlighted" : ""}`}
              onMouseEnter={() => setHighlight(i)}
              onClick={() => onToggle(opt)}
            >
              <PlayerFace option={opt} size={28} onZoom={openZoom} />
              <span className="pms-option-text">
                <span className="pms-option-name">{opt.name}</span>
                {opt.detail && <span className="pms-option-detail">{opt.detail}</span>}
              </span>
              <span className="pms-option-add">+</span>
            </button>
            </React.Fragment>
          ))}
          {searching && <div className="pms-searching">Searching all players…</div>}
          </>
        ) : (
          <div className="pms-empty">
            {searching
              ? "Searching…"
              : matesState === "loading" && !term
                ? "Finding who they've played with…"
              : term
                ? "No players found"
                : remoteSearch
                  ? "Start typing to find anyone else"
                  : "No other players"}
          </div>
        )}
      </div>

      {selected.length > 0 && (
        <div className="pms-footer">
          {selected.length} selected · remove with the ✕ on a chip
        </div>
      )}
    </div>
  );

  return (
    <div className="pms-root">
      {selected.length > 0 ? (
        <div className="pms-chips">
          {selected.map((opt) => (
            <span key={opt.id} className={`pms-chip ${tone}`}>
              <PlayerFace option={opt} size={18} onZoom={openZoom} />
              <span className="pms-chip-name" title={opt.name}>{opt.name}</span>
              <button
                type="button"
                className="pms-chip-remove"
                disabled={disabled}
                aria-label={`Remove ${opt.name}`}
                title={`Remove ${opt.name}`}
                onClick={() => onToggle(opt)}
              >
                ✕
              </button>
            </span>
          ))}
        </div>
      ) : (
        // Nothing picked reads as NA at a glance, without opening anything.
        <span className="pms-na">{emptyLabel}</span>
      )}

      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        className={`pms-trigger ${tone} ${selected.length > 0 ? "compact" : ""}`}
        aria-expanded={isOpen}
        onClick={() => (isOpen ? close() : setIsOpen(true))}
      >
        <span className="pms-trigger-plus">+</span>
        <span>{addLabel}</span>
      </button>

      {mounted && isOpen && menu && createPortal(menu, document.body)}
      {mounted && zoomed && createPortal(
        <PhotoZoom src={zoomed.src} name={zoomed.name} boxRef={zoomRef} onClose={() => setZoomed(null)} />,
        document.body,
      )}
    </div>
  );
}

export default PlayerMultiSelect;
