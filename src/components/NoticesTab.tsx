"use client";

import { useMemo, useState } from "react";
import { Bell, BellOff, BookOpen, CheckCheck, ExternalLink, Pin, RefreshCw, Search, TriangleAlert, X } from "lucide-react";
import { BoardIcon } from "./BoardIcon";
import { cn, EmptyState, Pill } from "./ui";
import { isNewNotice } from "@/lib/client/notices";
import { relative } from "@/lib/client/time";
import type { AlertCategories, CoursePost, Notice, NoticeSource } from "@/lib/client/types";
import { summarize } from "@/lib/client/classSummary";
import { boardInfo, SOURCE_LABEL } from "@/lib/client/types";

/** "classes": PLATO and NESPA announcements (owner only). */
type Filter = "all" | "classes" | NoticeSource;
const PAGE = 20;

type Props = {
  now: number;
  notices: Notice[];
  /** The boards this device shows (already applied to `notices`). */
  boards: NoticeSource[];
  readIds: Set<string>;
  loading: boolean;
  error: boolean;
  updatedAt: number;
  staleSources: string[];
  alerts: AlertCategories;
  alertsReady: boolean;
  onOpenNotice: (id: string) => void;
  onMarkRead: (ids: string[], value?: boolean) => void;
  /** Marks these read, with an Undo. */
  onMarkAllRead: (ids: string[]) => void;
  onRetry: () => void;
  openSettings: () => void;
  /** Class announcements (PLATO/NESPA); empty unless this is the owner's device. */
  posts: CoursePost[];
  /** Owner device with PLATO or NESPA set up: the Classes tab shows, even in a quiet week. */
  classesOn: boolean;
  onOpenPost: (post: CoursePost) => void;
};

export function NoticesTab(p: Props) {
  const [chosen, setFilter] = useState<Filter>("all");
  // A board hidden in Settings can't stay selected here.
  const hasClasses = p.classesOn;
  const filter: Filter = chosen === "all" || p.boards.includes(chosen) || (chosen === "classes" && hasClasses) ? chosen : "all";
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE);

  const classPosts = useMemo(() => {
    const q = query.trim().toLowerCase();
    return p.posts.filter(
      (x) => (!unreadOnly || !p.readIds.has(x.id)) && (!q || x.title.toLowerCase().includes(q) || (x.excerpt ?? "").toLowerCase().includes(q) || x.course.toLowerCase().includes(q)),
    );
  }, [p.posts, p.readIds, unreadOnly, query]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (filter === "classes") return [];
    return p.notices.filter(
      (n) =>
        (filter === "all" || n.source === filter) &&
        (!unreadOnly || !p.readIds.has(n.id)) &&
        (!q || n.title.toLowerCase().includes(q)),
    );
  }, [p.notices, p.readIds, filter, unreadOnly, query]);

  const unreadInView = (filter === "classes" ? classPosts : filtered).filter((n) => !p.readIds.has(n.id));
  const counts: Record<string, number> = { all: 0 };
  for (const n of p.notices) {
    if (p.readIds.has(n.id)) continue;
    counts.all++;
    counts[n.source] = (counts[n.source] ?? 0) + 1;
  }
  counts.classes = p.posts.filter((x) => !p.readIds.has(x.id)).length;

  const alertOn =
    filter === "all" ? p.boards.length > 0 && p.boards.every((b) => p.alerts.boards.includes(b)) : filter === "classes" ? p.alerts.courses : p.alerts.boards.includes(filter);

  return (
    <div className="flex flex-col gap-4 pb-4">
      <div className="flex items-end justify-between gap-3">
        <div>
          <h1 className="font-pixel text-3xl font-bold text-foreground">Notices</h1>
          <p className="text-sm font-bold text-muted-foreground">
            {counts.all} unread{p.updatedAt ? ` · updated ${relative(p.updatedAt, p.now)}` : ""}
          </p>
        </div>
        {p.alertsReady && (
          <button
            onClick={p.openSettings}
            className={cn(
              "cozy-btn flex items-center gap-1.5 px-3 py-1.5 text-xs font-extrabold",
              alertOn ? "bg-primary text-primary-foreground" : "bg-card text-muted-foreground",
            )}
          >
            {alertOn ? <Bell size={14} /> : <BellOff size={14} />} Alerts {alertOn ? "on" : "off"}
          </button>
        )}
      </div>

      <div
        className="flex gap-2 overflow-x-auto -mx-1 px-1 pt-1 pb-1.5"
        role="tablist"
        aria-label="Notice board"
        onKeyDown={(e) => {
          // Arrow keys move between boards, like any tab list.
          if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
          const tabs = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
          const i = tabs.indexOf(document.activeElement as HTMLButtonElement);
          if (i < 0) return;
          e.preventDefault();
          const next = tabs[(i + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length];
          next.focus();
          next.click();
        }}
      >
        {(["all", ...p.boards, ...(hasClasses ? ["classes"] : [])] as Filter[]).map((f) => (
          <button
            key={f}
            role="tab"
            aria-selected={filter === f}
            tabIndex={filter === f ? 0 : -1}
            onClick={() => {
              setFilter(f);
              setLimit(PAGE);
            }}
            className={cn(
              "flex-1 min-w-fit whitespace-nowrap flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-xl text-sm font-extrabold border-2 border-border transition-[background-color,color,transform,box-shadow] duration-150 active:translate-x-0.5 active:translate-y-0.5 active:shadow-none",
              filter === f
                ? "bg-primary text-primary-foreground shadow-[3px_3px_0px_var(--color-border)] -translate-y-0.5"
                : "bg-card text-muted-foreground shadow-[2px_2px_0px_var(--color-border)] hover:bg-muted",
            )}
          >
            {f === "classes" ? <BookOpen size={15} className="hidden min-[360px]:inline shrink-0" /> : f !== "all" && <BoardIcon source={f} size={15} className="hidden min-[360px]:inline shrink-0" />}
            {f === "all" ? "All" : f === "classes" ? "Classes" : boardInfo(f)?.short ?? f}
            {(counts[f] ?? 0) > 0 && <span className="text-[11px] tabular-nums opacity-80">{counts[f]}</span>}
          </button>
        ))}
      </div>

      <div className="flex gap-2 items-center">
        <label className="relative flex-1">
          <span className="sr-only">Search notices</span>
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <input
            id="notice-search"
            aria-keyshortcuts="/"
            type="search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setLimit(PAGE);
            }}
            placeholder="Search notices"
            className="w-full bg-card border-2 border-border rounded-xl pl-9 pr-9 py-2 text-base sm:text-sm font-bold"
          />
          {query && (
            <button onClick={() => setQuery("")} className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-muted-foreground" aria-label="Clear search">
              <X size={14} />
            </button>
          )}
        </label>
        <button
          onClick={() => setUnreadOnly((v) => !v)}
          aria-pressed={unreadOnly}
          className={cn("cozy-btn px-3 py-2 text-xs font-extrabold", unreadOnly ? "bg-primary text-primary-foreground" : "bg-card text-muted-foreground")}
        >
          Unread
        </button>
      </div>

      {p.staleSources.length > 0 && (
        <p className="text-xs font-bold text-muted-foreground flex items-center gap-1.5">
          <TriangleAlert size={14} />
          The {p.staleSources.map((s) => SOURCE_LABEL[s] ?? s).join(" and ")} site didn&apos;t respond on the last check, so its list may be a little behind.
        </p>
      )}

      {unreadInView.length > 1 && (
        <button onClick={() => p.onMarkAllRead(unreadInView.map((n) => n.id))} className="self-end text-sm font-bold text-primary flex items-center gap-1.5 hover:underline">
          <CheckCheck size={16} /> Mark {unreadInView.length} as read
        </button>
      )}

      {filter === "classes" ? (
        classPosts.length === 0 ? (
          <EmptyState title={query ? "No matches" : unreadOnly ? "No unread announcements" : "No class announcements"}>
            {query ? `Nothing matches "${query}".` : unreadOnly ? "You've read everything here." : "Nothing from PLATO or NESPA in the last three weeks."}
          </EmptyState>
        ) : (
          <ul className="flex flex-col gap-2.5" aria-label="Class announcements">
            {classPosts.slice(0, limit).map((x) => {
              const isRead = p.readIds.has(x.id);
              const summary = summarize(x.excerpt, 140);
              return (
                <li key={x.id} className={cn("cozy-card pressable bg-card flex items-stretch", isRead && "opacity-65 border-dashed shadow-none")}>
                  <button onClick={() => p.onOpenPost(x)} className="press-target flex-1 min-w-0 text-left p-3.5 flex gap-3 items-start">
                    <span className="w-9 h-9 rounded-xl bg-background border-2 border-border flex items-center justify-center shrink-0" aria-hidden>
                      <BookOpen size={16} className="text-secondary" />
                    </span>
                    <span className="flex-1 min-w-0">
                      <span className={cn("block font-bold text-foreground leading-snug", isRead && "font-semibold")}>
                        {x.title}
                        {isRead && <span className="sr-only"> (read)</span>}
                      </span>
                      {summary && <span className="block text-sm font-semibold text-muted-foreground mt-1 leading-snug">{summary}</span>}
                      <span className="flex flex-wrap items-center gap-1.5 mt-1.5">
                        {!isRead && <Pill tone="secondary">New</Pill>}
                        <span className="text-xs font-bold text-muted-foreground">
                          {x.source === "NESPA" ? "NESPA" : `PLATO · ${x.course}`}
                          {x.postedAt ? ` · ${relative(x.postedAt, p.now)}` : ""}
                        </span>
                      </span>
                    </span>
                    <ExternalLink size={15} className="text-muted-foreground shrink-0 mt-1" aria-hidden />
                  </button>
                  <button
                    onClick={() => p.onMarkRead([x.id], !isRead)}
                    className="px-3 border-l-2 border-dashed border-border/30 text-muted-foreground hover:text-primary"
                    aria-label={isRead ? `Mark "${x.title}" as unread` : `Mark "${x.title}" as read`}
                    title={isRead ? "Mark as unread" : "Mark as read"}
                  >
                    <CheckCheck size={18} className={isRead ? "text-secondary" : ""} />
                  </button>
                </li>
              );
            })}
          </ul>
        )
      ) : p.loading && p.notices.length === 0 ? (
        <ul className="flex flex-col gap-2.5" aria-busy="true" aria-label="Loading notices">
          {Array.from({ length: 5 }, (_, i) => (
            <li key={i} className="cozy-card bg-card p-4 h-[74px] animate-pulse" />
          ))}
        </ul>
      ) : p.error && p.notices.length === 0 ? (
        <EmptyState title="Couldn't load notices">
          <button onClick={p.onRetry} className="font-bold text-primary inline-flex items-center gap-1 hover:underline">
            <RefreshCw size={14} /> Try again
          </button>
        </EmptyState>
      ) : filtered.length === 0 ? (
        <EmptyState title={query ? "No matches" : unreadOnly ? "No unread notices" : "No notices yet"}>
          {query ? `Nothing matches "${query}".` : unreadOnly ? "You've read everything here." : "Check back soon."}
        </EmptyState>
      ) : (
        <ul className="flex flex-col gap-2.5">
          {filtered.slice(0, limit).map((n) => {
            const isRead = p.readIds.has(n.id);
            return (
              <li key={n.id} className={cn("cozy-card pressable bg-card flex items-stretch", isRead && "opacity-65 border-dashed shadow-none")}>
                <button onClick={() => p.onOpenNotice(n.id)} className="press-target flex-1 min-w-0 text-left p-3.5 flex gap-3 items-start">
                  <span className="w-9 h-9 rounded-xl bg-background border-2 border-border flex items-center justify-center shrink-0" aria-hidden>
                    <BoardIcon source={n.source} size={16} className="text-primary" />
                  </span>
                  <span className="flex-1 min-w-0">
                    <span className={cn("block font-bold text-foreground leading-snug", isRead && "font-semibold")}>
                      {n.title}
                      {isRead && <span className="sr-only"> (read)</span>}
                    </span>
                    <span className="flex flex-wrap items-center gap-1.5 mt-1.5">
                      {!isRead && isNewNotice(n, p.now) && <Pill tone="primary">New</Pill>}
                      {n.pinned && (
                        <Pill>
                          <Pin size={10} /> Pinned
                        </Pill>
                      )}
                      <span className="text-xs font-bold text-muted-foreground">
                        {SOURCE_LABEL[n.source]} · {n.date}
                      </span>
                    </span>
                  </span>
                </button>
                <button
                  onClick={() => p.onMarkRead([n.id], !isRead)}
                  className="px-3 border-l-2 border-dashed border-border/30 text-muted-foreground hover:text-primary"
                  aria-label={isRead ? `Mark "${n.title}" as unread` : `Mark "${n.title}" as read`}
                  title={isRead ? "Mark as unread" : "Mark as read"}
                >
                  <CheckCheck size={18} className={isRead ? "text-secondary" : ""} />
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {(filter === "classes" ? classPosts.length : filtered.length) > limit && (
        <button onClick={() => setLimit((l) => l + PAGE)} className="cozy-btn bg-card font-extrabold py-2.5 text-sm">
          Show {Math.min(PAGE, (filter === "classes" ? classPosts.length : filtered.length) - limit)} more
        </button>
      )}
    </div>
  );
}
