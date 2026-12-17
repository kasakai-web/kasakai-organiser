"use client";

// Co-organisers for a recurring schedule. Unlike CoOrganiserModal, which saves
// each change to one game straight away, this edits a list in the form: it is
// sent with the schedule on Save, every game the schedule creates starts with
// it, and the schedule's upcoming games pick up whatever changed.

import { useEffect, useRef, useState } from "react";
import { buildApiUrl, getSession, resolveImageUrl } from "@/utils/api";
import type { SeriesCoOrganiser, SeriesCoOrganiserPerson } from "@/utils/recurring";

interface Props {
  value: SeriesCoOrganiser[];
  onChange: (next: SeriesCoOrganiser[]) => void;
}

const ACCENT = "#c8ff3e";

const personOf = (c: SeriesCoOrganiser): SeriesCoOrganiserPerson | null =>
  c.organiser && typeof c.organiser === "object" ? c.organiser : null;
export const coOrganiserIdOf = (c: SeriesCoOrganiser): string =>
  typeof c.organiser === "string" ? c.organiser : c.organiser?._id ?? "";

export function SeriesCoOrganisersField({ value, onChange }: Props) {
  const [search, setSearch] = useState("");
  const [results, setResults] = useState<SeriesCoOrganiserPerson[]>([]);
  const [searching, setSearching] = useState(false);
  const [addPermission, setAddPermission] = useState<"view" | "edit">("edit");

  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const q = search.trim();
    if (timer.current) clearTimeout(timer.current);
    if (q.length < 2) { setResults([]); setSearching(false); return; }
    setSearching(true);
    timer.current = setTimeout(async () => {
      try {
        const { token } = getSession();
        const res = await fetch(buildApiUrl(`/api/v1/organisers/search?q=${encodeURIComponent(q)}`), {
          headers: { Authorization: `Bearer ${token}` },
        });
        const json = await res.json();
        setResults(res.ok && json.success ? json.data || [] : []);
      } catch {
        setResults([]);
      } finally {
        setSearching(false);
      }
    }, 300);
    return () => { if (timer.current) clearTimeout(timer.current); };
  }, [search]);

  const has = (id: string) => value.some((c) => coOrganiserIdOf(c) === id);

  const add = (o: SeriesCoOrganiserPerson) => {
    if (has(o._id)) return;
    onChange([...value, { organiser: o, permission: addPermission }]);
    setSearch("");
    setResults([]);
  };
  const setPermission = (id: string, permission: "view" | "edit") =>
    onChange(value.map((c) => (coOrganiserIdOf(c) === id ? { ...c, permission } : c)));
  const remove = (id: string) => onChange(value.filter((c) => coOrganiserIdOf(c) !== id));

  const avatar = (o: SeriesCoOrganiserPerson | null) => (
    <span style={{ flexShrink: 0, width: 30, height: 30, borderRadius: "50%", background: "#242424", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, fontWeight: 700, color: ACCENT, overflow: "hidden" }}>
      {o?.profileImage
        ? <img src={resolveImageUrl(o.profileImage)} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
        : (o?.name?.[0] || "?").toUpperCase()}
    </span>
  );

  return (
    <div>
      <div style={{ display: "flex", gap: 8, alignItems: "stretch", marginBottom: 10 }}>
        <div style={{ position: "relative", flex: 1, minWidth: 0 }}>
          <input
            className="form-input"
            value={search}
            onChange={(ev) => setSearch(ev.target.value)}
            placeholder="Search organisers by name, email or phone…"
          />
          {search.trim().length >= 2 && (
            <div style={{ position: "absolute", zIndex: 5, top: "calc(100% + 4px)", left: 0, right: 0, background: "#161616", border: "1px solid #2a2a2a", borderRadius: 10, maxHeight: 240, overflowY: "auto", boxShadow: "0 8px 24px rgba(0,0,0,0.5)" }}>
              {searching && results.length === 0 ? (
                <div style={{ padding: "10px 12px", fontSize: 12, color: "#888" }}>Searching…</div>
              ) : results.length === 0 ? (
                <div style={{ padding: "10px 12px", fontSize: 12, color: "#888" }}>No organisers found</div>
              ) : (
                results.map((o) => {
                  const added = has(o._id);
                  return (
                    <button
                      key={o._id}
                      type="button"
                      disabled={added}
                      onClick={() => add(o)}
                      style={{ width: "100%", display: "flex", alignItems: "center", gap: 10, padding: "9px 12px", background: "transparent", border: "none", borderBottom: "1px solid #202020", color: added ? "#666" : "#eee", cursor: added ? "default" : "pointer", textAlign: "left" }}
                    >
                      {avatar(o)}
                      <span style={{ minWidth: 0, flex: 1 }}>
                        <span style={{ display: "block", fontSize: 13, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{o.name}</span>
                        <span style={{ display: "block", fontSize: 11, color: "#777" }}>{o.phone || o.email || ""}</span>
                      </span>
                      <span style={{ flexShrink: 0, fontSize: 12, color: added ? "#666" : ACCENT, fontWeight: 700 }}>{added ? "✓ Added" : "+ Add"}</span>
                    </button>
                  );
                })
              )}
            </div>
          )}
        </div>
        <select
          className="form-select"
          style={{ width: "auto", flexShrink: 0 }}
          value={addPermission}
          onChange={(ev) => setAddPermission(ev.target.value as "view" | "edit")}
          title="Permission for newly added co-organisers"
        >
          <option value="edit">Edit</option>
          <option value="view">View</option>
        </select>
      </div>

      {value.length === 0 ? (
        <div className="field-hint">No co-organisers. Games from this schedule are run by you alone.</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {value.map((c) => {
            const id = coOrganiserIdOf(c);
            const o = personOf(c);
            return (
              <div key={id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "9px 12px", background: "#161616", border: "1px solid #232323", borderRadius: 11 }}>
                {avatar(o)}
                <span style={{ minWidth: 0, flex: 1 }}>
                  <span style={{ display: "block", fontSize: 13, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", color: "#eee" }}>
                    {o?.name || "Organiser"}
                  </span>
                  <span style={{ display: "block", fontSize: 11, color: "#777" }}>{o?.phone || o?.email || ""}</span>
                </span>
                <select
                  className="form-select"
                  style={{ width: "auto", flexShrink: 0, padding: "6px 8px", fontSize: 12 }}
                  value={c.permission}
                  onChange={(ev) => setPermission(id, ev.target.value as "view" | "edit")}
                >
                  <option value="edit">Edit</option>
                  <option value="view">View</option>
                </select>
                <button
                  type="button"
                  onClick={() => remove(id)}
                  title="Remove co-organiser"
                  style={{ flexShrink: 0, background: "none", border: "none", color: "#f87171", fontSize: 16, cursor: "pointer", lineHeight: 1, padding: 4 }}
                >
                  ✕
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
