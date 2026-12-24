import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { useStoreThreads } from "../use-store.js";
import { anchorPoint, captureAnchor, resolveAnchor } from "../../anchor/index.js";
import type { LocalIdentity } from "../../core/identity.js";
import type { CommentStore } from "../../core/store.js";
import type { PokeThread } from "../../core/types.js";
import { clampToViewport } from "../util.js";
import { Composer } from "./Composer.js";
import { NamePrompt } from "./NamePrompt.js";
import { Sidebar } from "./Sidebar.js";
import { ThreadCard } from "./ThreadCard.js";

interface OverlayProps {
  store: CommentStore;
  /** Host element to ignore clicks on (Poke's own shadow host). */
  hostEl: Element;
  /** Browser-local identity, when Poke is managing one. */
  identity: LocalIdentity | null;
  /**
   * Called when the viewer picks a comment that lives on another page. The host
   * should route there (its own router, ideally). If not provided, Poke does a
   * full `location.assign(pageId)` — works when pageId is a real path.
   */
  onNavigate?: (pageId: string) => void;
  /**
   * Start shrunk to the small launcher button instead of the full toolbar
   * pill. The toolbar (and pinned comments) take over as soon as there is
   * something to interact with, and shrink back to the launcher when idle.
   */
  startCollapsed?: boolean;
}

type Draft = {
  anchor: ReturnType<typeof captureAnchor>;
  point: { x: number; y: number };
};

const LAUNCHER_POSITION_KEY = "poke:launcher-position";
const LAUNCHER_SIZE = 40;

interface LauncherPosition {
  x: number;
  y: number;
}

function readLauncherPosition(): LauncherPosition | null {
  try {
    const raw = window.localStorage.getItem(LAUNCHER_POSITION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LauncherPosition>;
    return typeof parsed.x === "number" && typeof parsed.y === "number"
      ? { x: parsed.x, y: parsed.y }
      : null;
  } catch {
    return null;
  }
}

function clampLauncher(p: LauncherPosition): LauncherPosition {
  return {
    x: Math.min(Math.max(p.x, 0), Math.max(window.innerWidth - LAUNCHER_SIZE, 0)),
    y: Math.min(
      Math.max(p.y, 0),
      Math.max(window.innerHeight - LAUNCHER_SIZE, 0),
    ),
  };
}

/** Point in *viewport* coords for a thread, or null if we can't place it. */
function pinViewportPoint(thread: PokeThread): { x: number; y: number } | null {
  const { element } = resolveAnchor(thread.anchor);
  if (element) {
    const p = anchorPoint(element, thread.anchor);
    return { x: p.x - window.scrollX, y: p.y - window.scrollY };
  }
  // Fallback: last known absolute position.
  const v = thread.anchor.viewport;
  return { x: v.x - window.scrollX, y: v.y - window.scrollY };
}

export function Overlay({
  store,
  hostEl,
  identity,
  onNavigate,
  startCollapsed,
}: OverlayProps) {
  const [, force] = useState(0);
  const rerender = useCallback(() => force((n) => n + 1), []);

  // Threads, kept live via a synchronous store subscription.
  // `page` -> pins on the current route; `all` -> the sidebar list.
  const { page: threads, all: allThreads } = useStoreThreads(store);

  const [mode, setMode] = useState<"idle" | "comment">("idle");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(!!startCollapsed);
  const [launcherPos, setLauncherPos] = useState<LauncherPosition | null>(() =>
    readLauncherPosition(),
  );
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);
  const justDraggedRef = useRef(false);
  // Once the viewer has shrunk Poke to the launcher at least once, the
  // expanded toolbar stays anchored to that same corner instead of jumping
  // back to the centred pill.
  const [launcherMode, setLauncherMode] = useState(!!startCollapsed);
  const [hoverRect, setHoverRect] = useState<DOMRect | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  // The browser-local identity only counts while it is still the store's
  // user. Once the host app supplies a real user in real time (setUser —
  // the app may not have known who was signed in when Poke initialised),
  // the local identity and its name prompt step aside.
  const effectiveIdentity =
    identity && store.user.id === identity.id ? identity : null;

  // Name gate: when an unnamed viewer submits, stash the action and show the
  // name prompt; run the action once they've picked a name.
  const needsName = !!effectiveIdentity && !effectiveIdentity.isNamed;
  const [pendingAction, setPendingAction] = useState<(() => void) | null>(null);
  const [editingName, setEditingName] = useState(false);

  const withName = (action: () => void) => {
    if (needsName) setPendingAction(() => action);
    else action();
  };

  const saveName = (name: string) => {
    effectiveIdentity?.setName(name);
    if (effectiveIdentity) store.setUser(effectiveIdentity.user);
    setEditingName(false);
    const next = pendingAction;
    setPendingAction(null);
    next?.();
  };

  // A host-supplied user arriving while the name prompt is open makes the
  // prompt pointless: close it and run whatever it was gating, now
  // attributed to that user.
  useEffect(() => {
    if (effectiveIdentity || (!pendingAction && !editingName)) return;
    const next = pendingAction;
    setPendingAction(null);
    setEditingName(false);
    next?.();
  }, [effectiveIdentity, pendingAction, editingName]);

  // Re-render on scroll/resize so pins track the elements they're anchored to.
  useEffect(() => {
    const onScroll = () => rerender();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, [rerender]);

  // Comment-mode: hover highlight + capture click on the host page.
  useEffect(() => {
    if (mode !== "comment") {
      setHoverRect(null);
      return;
    }

    const isOurs = (t: EventTarget | null) =>
      t instanceof Node && hostEl.contains(t);

    const onMove = (e: PointerEvent) => {
      if (isOurs(e.target)) {
        setHoverRect(null);
        return;
      }
      const el = e.target as HTMLElement | null;
      setHoverRect(el ? el.getBoundingClientRect() : null);
    };

    const onClick = (e: MouseEvent) => {
      if (isOurs(e.target)) return;
      const el = e.target as HTMLElement | null;
      if (!el) return;
      e.preventDefault();
      e.stopPropagation();
      const anchor = captureAnchor(el, { clientX: e.clientX, clientY: e.clientY });
      setDraft({ anchor, point: { x: e.clientX, y: e.clientY } });
      setMode("idle");
      setActiveId(null);
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMode("idle");
    };

    document.addEventListener("pointermove", onMove, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointermove", onMove, true);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [mode, hostEl]);

  const openCount = threads.filter((t) => t.status === "open").length;
  const activeThread = activeId
    ? threads.find((t) => t.id === activeId)
    : undefined;

  // Collapsed = the small launcher button is showing instead of the toolbar
  // pill. Anything interactive (a draft, an open thread, the sidebar, the
  // name prompt, comment mode) forces the toolbar back, so collapsing only
  // ever describes the idle state.
  const showLauncher =
    collapsed &&
    mode === "idle" &&
    !draft &&
    !activeId &&
    !sidebarOpen &&
    !pendingAction &&
    !editingName;

  const clampedLauncherPos = launcherPos ? clampLauncher(launcherPos) : null;

  // Dragging the launcher repositions it; a plain click (no real movement)
  // still expands the toolbar. The dropped spot persists in this browser
  // until the launcher is dragged again.
  const onLauncherPointerDown = (e: PointerEvent) => {
    // A fresh press clears any stale drag flag (e.g. from a pointercancel
    // that never produced a click), so it cannot eat this press's click.
    justDraggedRef.current = false;
    const el = e.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: rect.left,
      originY: rect.top,
      moved: false,
    };
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* not a real pointer (tests) — dragging still works via bubbling */
    }
  };

  const draggedPosition = (
    drag: NonNullable<typeof dragRef.current>,
    e: PointerEvent,
  ): LauncherPosition =>
    clampLauncher({
      x: drag.originX + (e.clientX - drag.startX),
      y: drag.originY + (e.clientY - drag.startY),
    });

  const onLauncherPointerMove = (e: PointerEvent) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    setLauncherPos(draggedPosition(drag, e));
  };

  const onLauncherPointerEnd = (e: PointerEvent) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    dragRef.current = null;
    if (!drag.moved) return;
    justDraggedRef.current = true;
    const pos = draggedPosition(drag, e);
    setLauncherPos(pos);
    try {
      window.localStorage.setItem(LAUNCHER_POSITION_KEY, JSON.stringify(pos));
    } catch {
      /* storage unavailable — the spot lasts for this page only */
    }
  };

  // Drag listeners attach in an effect (and detach on cleanup) rather than
  // as JSX props: Preact only wires up the lowercase `onpointerdown`
  // spelling at runtime, which its JSX types do not offer. The handlers
  // only touch refs and stable state setters, so the copies captured here
  // stay correct between attaches.
  const launcherElRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    const el = launcherElRef.current;
    if (!el || !showLauncher) return;
    el.addEventListener("pointerdown", onLauncherPointerDown);
    el.addEventListener("pointermove", onLauncherPointerMove);
    el.addEventListener("pointerup", onLauncherPointerEnd);
    el.addEventListener("pointercancel", onLauncherPointerEnd);
    return () => {
      el.removeEventListener("pointerdown", onLauncherPointerDown);
      el.removeEventListener("pointermove", onLauncherPointerMove);
      el.removeEventListener("pointerup", onLauncherPointerEnd);
      el.removeEventListener("pointercancel", onLauncherPointerEnd);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showLauncher]);

  // The expanded toolbar grows out of wherever the launcher currently sits:
  // right-aligned with it, above it in the lower half of the screen and
  // below it in the upper half.
  const launcherToolbarStyle = clampedLauncherPos
    ? {
        // Right-align with the launcher, but never so far left that the
        // toolbar (up to ~360px wide) would spill off the left edge.
        right: Math.max(
          8,
          Math.min(
            window.innerWidth - (clampedLauncherPos.x + LAUNCHER_SIZE),
            Math.max(window.innerWidth - 360, 8),
          ),
        ),
        ...(clampedLauncherPos.y > window.innerHeight / 2
          ? {
              bottom: window.innerHeight - clampedLauncherPos.y + 8,
              top: "auto" as const,
            }
          : {
              top: clampedLauncherPos.y + LAUNCHER_SIZE + 8,
              bottom: "auto" as const,
            }),
      }
    : undefined;

  const commitDraft = (body: string) => {
    if (!draft) return;
    withName(async () => {
      const created = await store.createThread({ anchor: draft.anchor, body });
      setDraft(null);
      setActiveId(created.id);
    });
  };

  const commitReply = (threadId: string, body: string) => {
    withName(() => void store.reply(threadId, body));
  };

  const focusThread = (t: PokeThread, samePage: boolean) => {
    if (!samePage) {
      // The comment is on another route. Hand off to the host's router, or
      // fall back to a hard navigation. Poke re-inits on the new page and the
      // pin will be there.
      if (onNavigate) onNavigate(t.pageId);
      else window.location.assign(t.pageId);
      return;
    }
    setActiveId(t.id);
    setSidebarOpen(false);
    const p = pinViewportPoint(t);
    // If the pin is off-screen, scroll the page to bring it into view.
    if (p && (p.y < 0 || p.y > window.innerHeight)) {
      window.scrollTo({
        top: window.scrollY + p.y - window.innerHeight / 2,
        behavior: "smooth",
      });
    }
  };

  return (
    <div
      ref={rootRef}
      class="poke-root"
      data-mode={mode}
      onClick={() => {
        setActiveId(null);
        setDraft(null);
      }}
    >
      {mode === "comment" && hoverRect && (
        <div
          class="poke-hover-outline"
          style={{
            left: hoverRect.left,
            top: hoverRect.top,
            width: hoverRect.width,
            height: hoverRect.height,
          }}
        />
      )}

      {/* pins */}
      {threads.map((t) => {
        const p = pinViewportPoint(t);
        if (!p) return null;
        const lost = t.resolution ? !t.resolution.found : false;
        const n = threads.indexOf(t) + 1;
        return (
          <button
            key={t.id}
            class={`poke-pin${activeId === t.id ? " poke-pin--active" : ""}`}
            data-status={t.status}
            data-lost={lost ? "true" : "false"}
            style={{ left: p.x, top: p.y }}
            title={t.messages[0]?.body ?? ""}
            onClick={(e) => {
              e.stopPropagation();
              setActiveId(activeId === t.id ? null : t.id);
              setDraft(null);
              setSidebarOpen(false);
            }}
          >
            {n}
          </button>
        );
      })}

      {/* draft composer — hidden once the name gate takes over: its content is
          already captured in the pending action's closure, and showing both at
          once looks like two stacked dialogs. */}
      {draft &&
        !pendingAction &&
        (() => {
          const pos = clampToViewport(draft.point.x + 12, draft.point.y + 12, 320, 200);
          return (
            <div class="poke-card" style={pos} onClick={(e) => e.stopPropagation()}>
              <div class="poke-card__head">
                <span class="poke-card__title">New comment</span>
                <button
                  class="poke-iconbtn"
                  onClick={() => setDraft(null)}
                  title="Discard"
                >
                  ✕
                </button>
              </div>
              <Composer
                onSubmit={commitDraft}
                onCancel={() => setDraft(null)}
                submitLabel="Comment"
              />
            </div>
          );
        })()}

      {/* active thread */}
      {activeThread &&
        (() => {
          const p = pinViewportPoint(activeThread);
          if (!p) return null;
          const pos = clampToViewport(p.x + 16, p.y - 40, 320, 340);
          return (
            <ThreadCard
              thread={activeThread}
              currentUser={store.user}
              style={pos}
              onReply={(body) => commitReply(activeThread.id, body)}
              onResolveToggle={() =>
                store.setStatus(
                  activeThread.id,
                  activeThread.status === "resolved" ? "open" : "resolved",
                )
              }
              onDelete={() => {
                store.deleteThread(activeThread.id);
                setActiveId(null);
              }}
              onClose={() => setActiveId(null)}
            />
          );
        })()}

      {/* name prompt — either gating a pending comment/reply, or an explicit
          "set / change name" from the toolbar */}
      {(pendingAction || editingName) && (
        <NamePrompt
          title={editingName ? "Your name" : "Add your name to comment"}
          initial={effectiveIdentity?.name ?? ""}
          style={clampToViewport(
            window.innerWidth / 2 - 160,
            window.innerHeight - 260,
            320,
            220,
          )}
          onSubmit={saveName}
          onCancel={() => {
            setPendingAction(null);
            setEditingName(false);
          }}
        />
      )}

      <Sidebar
        open={sidebarOpen}
        threads={allThreads}
        currentPageId={store.pageId}
        activeId={activeId}
        onClose={() => setSidebarOpen(false)}
        onSelect={focusThread}
      />

      {/* toolbar — or, when collapsed and idle, just the launcher button */}
      {showLauncher ? (
        <button
          class="poke-launcher"
          title="Open Poke comments (drag to move)"
          aria-label="Open Poke comments"
          style={
            clampedLauncherPos
              ? {
                  left: clampedLauncherPos.x,
                  top: clampedLauncherPos.y,
                  right: "auto",
                  bottom: "auto",
                }
              : undefined
          }
          ref={(el) => {
            launcherElRef.current = el;
          }}
          onClick={(e) => {
            e.stopPropagation();
            if (justDraggedRef.current) {
              justDraggedRef.current = false;
              return;
            }
            setCollapsed(false);
          }}
        >
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
          </svg>
          {openCount > 0 && (
            <span class="poke-launcher__badge">{openCount}</span>
          )}
        </button>
      ) : (
        <div
          class={`poke-toolbar${launcherMode ? " poke-toolbar--corner" : ""}`}
          style={launcherMode ? launcherToolbarStyle : undefined}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            class={`poke-btn${mode === "comment" ? " poke-btn--primary" : ""}`}
            onClick={() => {
              setCollapsed(false);
              setMode(mode === "comment" ? "idle" : "comment");
              setDraft(null);
              setActiveId(null);
            }}
          >
            {mode === "comment" ? "● Click an element…" : "💬 Comment"}
          </button>
          <span class="poke-count" title="open on this page">
            {openCount} here
            {allThreads.length > threads.length
              ? ` · ${allThreads.length} in app`
              : ""}
          </span>
          <button
            class="poke-btn poke-btn--ghost"
            onClick={() => setSidebarOpen((v) => !v)}
          >
            ☰ All
          </button>
          {effectiveIdentity && (
            <span class="poke-identity">
              {effectiveIdentity.isNamed ? (
                <>
                  <span>{effectiveIdentity.name}</span>
                  <button onClick={() => setEditingName(true)}>change</button>
                </>
              ) : (
                <button onClick={() => setEditingName(true)}>Set your name</button>
              )}
            </span>
          )}
          <button
            class="poke-iconbtn poke-collapse"
            title="Collapse Poke"
            aria-label="Collapse Poke"
            onClick={() => {
              setMode("idle");
              setDraft(null);
              setActiveId(null);
              setSidebarOpen(false);
              setLauncherMode(true);
              setCollapsed(true);
            }}
          >
            ˅
          </button>
        </div>
      )}
    </div>
  );
}
