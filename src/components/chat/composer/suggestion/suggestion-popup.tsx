"use client"

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react"
import { createPortal } from "react-dom"

import { isImeCompositionKey } from "@/lib/ime-composition"
import { cn } from "@/lib/utils"

import { ReferenceIcon } from "../badges/reference-badge"
import { middleTruncateReferenceText } from "../reference-display"
import type {
  ReferenceSearchController,
  ReferenceGroupKind,
} from "../reference-search-controller"
import type { ReferenceAttrs, ReferenceKind } from "../types"
import type { MentionRenderState } from "./mention-suggestion"
import { placeAnchoredPopup, readViewport } from "./popup-position"
import type { SuggestionItem, SuggestionPopupHandle } from "./types"

// Tab order in the panel: agent first (per product decision), then the rest in
// their usual order. This is a *display* order; the search provider keeps its
// own (file-first) group order, which other code/tests depend on. `skill` is
// intentionally absent — skills, commands and experts are inserted via the `/`
// and `$` triggers, not the `@` panel.
const TAB_ORDER: readonly ReferenceGroupKind[] = [
  "agent",
  "file",
  "session",
  "commit",
]

// English fallbacks for the tab labels; the host injects localized ones. `skill`
// is kept for type completeness (`ReferenceKind`) though it is not a shown tab.
const DEFAULT_TAB_LABELS: Record<ReferenceKind, string> = {
  agent: "Agents",
  delegation_profile: "Agents",
  assistant: "Assistants",
  file: "Files",
  session: "Sessions",
  commit: "Commits",
  skill: "Skills",
}

const DEFAULT_INVALID_PATTERN = "Invalid search pattern"
const DEFAULT_SOURCE_ERROR = "Search failed"
const DEFAULT_PROFILE_ERROR = "Could not load profiles"

// Commit-synchronous in the browser so the panel is positioned before paint (no
// flash at a stale spot); a no-op-safe passive effect during the static-export
// prerender where `useLayoutEffect` would warn.
const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect

/**
 * Is the anchor sitting in a subtree the app has hidden *without unmounting*?
 *
 * The workbench keeps conversations mounted and covers them: the route overlay
 * (Automations, Tasks, …) marks the conversation `invisible` + `inert`, the
 * inactive conversation tab gets the same `invisible`, and so does the
 * conversation column when the file view is maximized. `visibility` inherits,
 * so an ancestor's `invisible` reads straight off the anchor's own computed
 * style. The panel can't rely on that inheritance itself — it portals to
 * `body`, outside the hidden subtree — so it has to ask, and mirror the answer.
 * (The `/` menu renders in-tree and gets this for free; matching it is the
 * point.)
 *
 * `checkVisibility` additionally covers a `display:none` ancestor, which no
 * inherited property can express. Where it is missing (jsdom, pre-17.4 WebKit)
 * the inherited-visibility read still covers every hide this app performs.
 */
function isAnchorHidden(el: HTMLElement): boolean {
  if (typeof el.checkVisibility === "function") {
    return !el.checkVisibility({
      visibilityProperty: true,
      contentVisibilityAuto: true,
    })
  }
  const style = getComputedStyle(el)
  return style.visibility === "hidden" || style.display === "none"
}

/**
 * `id` of the listbox element and of each option. The editor's contentEditable
 * (which keeps DOM focus) points `aria-controls` at the listbox and
 * `aria-activedescendant` at the active option, the standard combobox pattern
 * for a popup that doesn't take focus. Option ids are namespaced by tab so the
 * id always resolves to a currently-mounted element (only the active tab's
 * options are rendered). Only one panel is open at a time, so ids never collide.
 */
export const MENTION_LISTBOX_ID = "mention-listbox"
export const mentionOptionId = (kind: ReferenceKind, index: number) =>
  `mention-option-${kind}-${index}`

/**
 * Preserve selection by URI across rank/page updates. When the URI is gone,
 * fall to the same index, then walk backward to the nearest selectable survivor.
 */
export function reconcileSelectedUri(
  previousUri: string | null,
  previousIndex: number,
  nextItems: SuggestionItem[]
): string | null {
  if (
    previousUri &&
    nextItems.some(
      (entry) => entry.reference.uri === previousUri && entry.selectable
    )
  ) {
    return previousUri
  }
  const sameIndex = nextItems[previousIndex]
  if (sameIndex?.selectable) return sameIndex.reference.uri
  for (
    let index = Math.min(previousIndex - 1, nextItems.length - 1);
    index >= 0;
    index--
  ) {
    if (nextItems[index].selectable) return nextItems[index].reference.uri
  }
  return null
}

function firstSelectableUri(items: SuggestionItem[]): string | null {
  return items.find((entry) => entry.selectable)?.reference.uri ?? null
}

function indexOfUri(items: SuggestionItem[], uri: string | null): number {
  if (!uri) return 0
  const index = items.findIndex((entry) => entry.reference.uri === uri)
  return index >= 0 ? index : 0
}

function visibleItemsForSelection(
  items: SuggestionItem[],
  selectedUri: string | null
): SuggestionItem[] {
  if (!selectedUri) return items
  const selected = items.find((entry) => entry.reference.uri === selectedUri)
  if (!selected) return items
  // Controller already caps membership; if a future path reorders past a local
  // display cap this keeps the active row visible by dropping the last other.
  if (items.some((entry) => entry.reference.uri === selectedUri)) {
    return items
  }
  return items
}

interface ConfirmationCapture {
  controller: ReferenceSearchController
  query: string
  from: number
  to: number
  uri: string
}

export interface SuggestionPopupProps {
  /** Live trigger state (query/range/caret rect). */
  state: MentionRenderState
  /** Independent-source controller that owns search + confirmation. */
  controller: ReferenceSearchController
  /** Insert the chosen reference, replacing the trigger range. */
  onSelect: (
    reference: ReferenceAttrs,
    range: { from: number; to: number }
  ) => void
  /** Dismiss the panel without inserting. */
  onClose: () => void
  emptyLabel?: string
  loadingLabel?: string
  /** Accessible name for the listbox / tablist. */
  listboxLabel?: string
  /** Builds the live-region result count announcement. */
  countLabel?: (count: number) => string
  /** Non-selectable hint shown under a tab whose matches were capped. */
  moreLabel?: string
  /** A row closing the assistants tab, opening where they are managed. */
  manageAssistants?: { label: string; open: () => void }
  /** Localized per-kind tab labels (English fallbacks apply when omitted). */
  tabLabels?: Partial<Record<ReferenceKind, string>>
  /** Optional invalid-regex chrome (Task 10 supplies localized values). */
  invalidPatternLabel?: string
  /** Optional per-group source failure chrome. */
  sourceErrorLabel?: string
  /** Optional profile-catalog failure chrome. */
  profileErrorLabel?: string
  /**
   * The composer box the panel lines up with. When given, the panel adopts that
   * box's width and left edge and opens above it — the same geometry as the
   * host's own `/` command menu, so both panels read as one affordance. Without
   * it the panel keeps its fixed width and hugs the caret.
   */
  anchorRef?: RefObject<HTMLElement | null>
  /**
   * Reports the active option's element id (or null when nothing is
   * selectable), so the host can mirror it onto the editor's
   * `aria-activedescendant`. Must be referentially stable.
   */
  onActiveOptionChange?: (optionId: string | null) => void
  /**
   * True while the host editor has an IME composition in flight. Pointer
   * confirmation has no KeyboardEvent, so the host supplies this check.
   */
  isEditorComposing?: () => boolean
  /**
   * Restrict the panel to these groups (tabs and auto-targeting). Omitted means
   * every group. A host that only accepts files (the roundtable topic) passes
   * `["file"]`.
   */
  allowedKinds?: readonly ReferenceGroupKind[]
  /**
   * Display order from Settings → General. Kinds this controller does not
   * search (assistants, skills) are skipped. Omitted keeps {@link TAB_ORDER}.
   */
  tabs?: readonly ReferenceKind[]
}

/**
 * The unified `@` panel: tabbed, keyboard-navigable suggestions positioned at
 * the caret. Selection is URI-stable across independent source pages and
 * re-ranks; confirmation goes through {@link ReferenceSearchController}.
 * An optional composer anchor supplies the shared `/`-menu geometry.
 */
export const SuggestionPopup = forwardRef<
  SuggestionPopupHandle,
  SuggestionPopupProps
>(function SuggestionPopup(
  {
    state,
    controller,
    onSelect,
    onClose,
    emptyLabel = "No matches",
    loadingLabel = "Searching…",
    listboxLabel = "Mentions",
    countLabel = (count) => `${count} results`,
    moreLabel = "More results — keep typing to filter",
    tabLabels = DEFAULT_TAB_LABELS,
    invalidPatternLabel = DEFAULT_INVALID_PATTERN,
    sourceErrorLabel = DEFAULT_SOURCE_ERROR,
    profileErrorLabel = DEFAULT_PROFILE_ERROR,
    manageAssistants,
    anchorRef,
    onActiveOptionChange,
    isEditorComposing,
    allowedKinds,
    tabs,
  },
  ref
) {
  const tabOrder = useMemo<readonly ReferenceGroupKind[]>(() => {
    const preferred = (tabs ?? TAB_ORDER).filter(
      (kind): kind is ReferenceGroupKind =>
        (TAB_ORDER as readonly string[]).includes(kind)
    )
    const base = preferred.length > 0 ? preferred : TAB_ORDER
    if (!allowedKinds) return base
    const filtered = base.filter((kind) => allowedKinds.includes(kind))
    return filtered.length > 0 ? filtered : base
  }, [allowedKinds, tabs])
  const subscribe = useCallback(
    (listener: () => void) => controller.subscribe(listener),
    [controller]
  )
  const getSnapshot = useCallback(() => controller.getSnapshot(), [controller])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  const [selectedUri, setSelectedUri] = useState<string | null>(null)
  // The tab the user explicitly chose (via Tab/click), or null to auto-follow
  // the first non-empty tab while no selectable selection anchors the current one.
  const [pinnedTab, setPinnedTab] = useState<ReferenceGroupKind | null>(null)
  const [confirmingUri, setConfirmingUri] = useState<string | null>(null)
  const [pos, setPos] = useState<{
    left: number
    top: number
    placement: "above" | "below"
  } | null>(null)
  // Width adopted from the anchor box (0 = no anchor / not measured yet, where
  // the panel keeps its own `w-80`).
  const [boxWidth, setBoxWidth] = useState(0)
  // The host is mounted but hidden (see `isAnchorHidden`): the panel goes
  // invisible with it rather than closing, so returning to the conversation
  // brings it back exactly as the in-tree `/` menu does.
  const [anchorHidden, setAnchorHidden] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  const selectedIndexRef = useRef(0)
  const autoTabRef = useRef<ReferenceGroupKind>(tabOrder[0])
  const captureRef = useRef<ConfirmationCapture | null>(null)
  const confirmingUriRef = useRef<string | null>(null)
  const stateRef = useRef(state)
  const controllerRef = useRef(controller)
  const onSelectRef = useRef(onSelect)
  const onCloseRef = useRef(onClose)

  useEffect(() => {
    stateRef.current = state
    controllerRef.current = controller
    onSelectRef.current = onSelect
    onCloseRef.current = onClose
  })

  // Publish the exact query synchronously so bare `@` paints catalog rows
  // before the first paint — no legacy aggregate debounce.
  useIsomorphicLayoutEffect(() => {
    controller.setQuery(state.query)
  }, [controller, state.query])

  const groupByKind = useMemo(
    () =>
      new Map(
        (Object.keys(snapshot.groups) as ReferenceGroupKind[]).map((kind) => [
          kind,
          snapshot.groups[kind],
        ])
      ),
    [snapshot.groups]
  )

  const firstNonEmpty = useMemo(
    () =>
      tabOrder.find((kind) => (groupByKind.get(kind)?.items.length ?? 0) > 0) ??
      tabOrder[0],
    [groupByKind, tabOrder]
  )

  // Auto-target the first non-empty tab until the user pins one, but never jump
  // away from a group that still holds a selectable selection (R-selection).
  const activeTab: ReferenceGroupKind = useMemo(() => {
    if (pinnedTab) return pinnedTab
    const current = autoTabRef.current
    const currentItems = groupByKind.get(current)?.items ?? []
    const hasSelectableSelection =
      selectedUri != null &&
      currentItems.some(
        (entry) => entry.reference.uri === selectedUri && entry.selectable
      )
    if (hasSelectableSelection) return current
    autoTabRef.current = firstNonEmpty
    return firstNonEmpty
  }, [pinnedTab, firstNonEmpty, groupByKind, selectedUri])

  const activeGroup = groupByKind.get(activeTab) ?? null
  const activeKind: string | undefined = activeGroup?.kind
  const flat = useMemo(
    () => visibleItemsForSelection(activeGroup?.items ?? [], selectedUri),
    [activeGroup?.items, selectedUri]
  )
  const loading = Boolean(activeGroup?.loading) && flat.length === 0

  // Reconcile URI selection whenever the active tab's items change.
  useIsomorphicLayoutEffect(() => {
    const previousUri = selectedUri
    const previousIndex = selectedIndexRef.current
    const next = reconcileSelectedUri(previousUri, previousIndex, flat)
    selectedIndexRef.current = indexOfUri(flat, next)
    if (next !== previousUri) {
      setSelectedUri(next)
    }
  }, [flat, activeTab])

  // Feed selection into the controller for cache pins + validation.
  useEffect(() => {
    controller.setSelectedUri(selectedUri)
  }, [controller, selectedUri])

  // Scroll the active option into view.
  useEffect(() => {
    listRef.current
      ?.querySelector('[role="option"][data-active="true"]')
      ?.scrollIntoView({ block: "nearest" })
  }, [selectedUri, activeTab])

  const selectedIndex = useMemo(
    () => indexOfUri(flat, selectedUri),
    [flat, selectedUri]
  )

  // Mirror the active option's id to the host (→ editor `aria-activedescendant`).
  useEffect(() => {
    const active =
      selectedUri &&
      flat.some(
        (entry) => entry.reference.uri === selectedUri && entry.selectable
      )
    onActiveOptionChange?.(
      active ? mentionOptionId(activeTab, selectedIndex) : null
    )
  }, [activeTab, selectedIndex, selectedUri, flat, onActiveOptionChange])

  // Position the panel within the viewport. Measure the rendered panel (a
  // `visibility:hidden` box still has layout), read the *live* anchor — the
  // composer box when the host named one, else the caret rect — then clamp/flip
  // via the pure helper. A layout effect runs before paint, so the panel never
  // flashes at a wrong spot. `state` is a fresh object each keystroke and the
  // height tracks `stale`/`flat.length`/`activeTab`, so this re-anchors as the
  // caret moves, results load, and tabs switch; resize + capture-phase scroll
  // listeners re-anchor on window resize, editor scroll, or page scroll while
  // the panel is open.
  //
  // With an anchor box the width is adopted BEFORE the height is measured, in
  // two passes: a fixed panel with no width shrinks to its content, and a row
  // that fits on one line there can wrap once the (different) composer width
  // lands — measuring first would place the panel using a height it is about to
  // outgrow. The panel stays hidden through both passes.
  const repositionRef = useRef<() => void>(() => {})
  useIsomorphicLayoutEffect(() => {
    if (typeof window === "undefined") return
    const reposition = () => {
      const panel = listRef.current
      if (!panel) return
      const anchorEl = anchorRef?.current ?? null
      // Ask before measuring: a hidden host keeps its layout box (that is what
      // `visibility` means), so the geometry below would look perfectly healthy
      // and the panel would keep painting over whatever covered its host.
      // Freeze instead — the observers below fire again when the host returns.
      const hidden = anchorEl ? isAnchorHidden(anchorEl) : false
      setAnchorHidden(hidden)
      if (hidden) return
      const box = anchorEl?.getBoundingClientRect() ?? null
      if (box && Math.abs(box.width - boxWidth) > 0.5) {
        // Pass one. `boxWidth` is a dep, so this effect re-runs against the
        // re-laid-out panel and falls through below.
        setBoxWidth(box.width)
        return
      }
      const rect = panel.getBoundingClientRect()
      const caret = state.getClientRect?.() ?? null
      const anchor = box
        ? { left: box.left, top: box.top, bottom: box.bottom }
        : caret
          ? { left: caret.left, top: caret.top, bottom: caret.bottom }
          : null
      setPos(
        placeAnchoredPopup(
          anchor,
          { width: box ? box.width : rect.width, height: rect.height },
          readViewport()
        )
      )
    }
    repositionRef.current = reposition
    reposition()
  }, [
    state,
    loading,
    flat.length,
    activeTab,
    snapshot.patternError,
    anchorRef,
    boxWidth,
  ])

  // Re-anchoring triggers, kept in their own effect so they are wired once per
  // anchor instead of being torn down and rebuilt on every keystroke (the
  // measure above re-runs per keystroke by design; these drive the latest one
  // through a ref).
  useIsomorphicLayoutEffect(() => {
    if (typeof window === "undefined") return
    const run = () => repositionRef.current()
    window.addEventListener("resize", run)
    window.addEventListener("scroll", run, true)
    // The on-screen keyboard sliding up is a visual-viewport event and nothing
    // else: iOS never resizes the layout viewport for it, so neither `resize`
    // nor `scroll` above fires and the panel would keep the geometry it was
    // opened with — which is to say, the half now hidden behind the keyboard.
    const visual = window.visualViewport ?? null
    visual?.addEventListener("resize", run)
    visual?.addEventListener("scroll", run)
    const anchorEl = anchorRef?.current ?? null
    let resizeObserver: ResizeObserver | null = null
    let mutationObserver: MutationObserver | null = null
    let frame = 0
    if (anchorEl) {
      // Layout-driven geometry changes — the sidebar collapsing, a resizable
      // panel being dragged, the composer growing a line — fire neither
      // `resize` nor `scroll`. Without this the panel keeps a stale width and
      // left edge until the next keystroke happens to re-run the measure.
      if (typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(run)
        resizeObserver.observe(anchorEl)
      }
      // A keep-alive hide only flips a class on an ancestor: no resize, no
      // scroll, and IntersectionObserver ignores `visibility` outright. The
      // ancestor chain's attributes are the only signal that the host went
      // away, so watch them (filtered, and only up this one chain).
      if (typeof MutationObserver !== "undefined") {
        mutationObserver = new MutationObserver(run)
        for (let el: HTMLElement | null = anchorEl; el; el = el.parentElement) {
          mutationObserver.observe(el, {
            attributes: true,
            attributeFilter: ["class", "style", "inert", "hidden"],
          })
        }
      }
      // A move with no resize has no event at all — not `resize`, not `scroll`,
      // and ResizeObserver is deaf to it by definition. The sidebar animating
      // open slides the centred (`chat-content-w`) welcome composer sideways
      // at a constant width, so nothing above would fire and the panel would
      // sit at the old left edge for the rest of its life; an animation also
      // has no "done" event the ancestor mutation could stand in for. Watch the
      // box per frame and re-measure only when it actually moved — one rect
      // read per frame, and only while the panel is open.
      if (typeof requestAnimationFrame !== "undefined") {
        let last = anchorEl.getBoundingClientRect()
        const watch = () => {
          frame = requestAnimationFrame(watch)
          const rect = anchorEl.getBoundingClientRect()
          if (
            rect.left === last.left &&
            rect.top === last.top &&
            rect.width === last.width &&
            rect.height === last.height
          ) {
            return
          }
          last = rect
          run()
        }
        frame = requestAnimationFrame(watch)
      }
    }
    return () => {
      window.removeEventListener("resize", run)
      window.removeEventListener("scroll", run, true)
      visual?.removeEventListener("resize", run)
      visual?.removeEventListener("scroll", run)
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
      if (frame) cancelAnimationFrame(frame)
    }
  }, [anchorRef])

  // Invalidate in-flight confirmation when the owning controller/query/range
  // identity changes (a settled old promise must not insert at a remapped range).
  useEffect(() => {
    const capture = captureRef.current
    if (!capture) return
    if (
      capture.controller !== controller ||
      capture.query !== state.query ||
      capture.from !== state.range.from ||
      capture.to !== state.range.to
    ) {
      captureRef.current = null
    }
  }, [controller, state.query, state.range.from, state.range.to])

  useEffect(() => {
    return () => {
      captureRef.current = null
      confirmingUriRef.current = null
    }
  }, [])

  const selectCandidate = useCallback(
    async (uri: string, range: { from: number; to: number }) => {
      if (confirmingUriRef.current != null) return
      // Pointer path has no KeyboardEvent — refuse while IME is composing.
      if (isEditorComposing?.()) return
      const live = stateRef.current
      const activeController = controllerRef.current
      const target = flat.find((entry) => entry.reference.uri === uri)
      if (!target?.selectable) return

      const capture: ConfirmationCapture = {
        controller: activeController,
        query: live.query,
        from: range.from,
        to: range.to,
        uri,
      }
      captureRef.current = capture
      confirmingUriRef.current = uri
      setConfirmingUri(uri)

      let result: ReferenceAttrs | null = null
      try {
        result = await activeController.confirmCandidate(uri)
      } catch {
        result = null
      }

      // Clear confirming only when this exact attempt settles.
      if (confirmingUriRef.current === uri) {
        confirmingUriRef.current = null
        setConfirmingUri(null)
      }

      // Drop if the capture was invalidated (controller/query/range remapped).
      if (captureRef.current !== capture) return
      captureRef.current = null

      const current = stateRef.current
      const currentController = controllerRef.current
      if (
        currentController !== capture.controller ||
        current.query !== capture.query ||
        current.range.from !== capture.from ||
        current.range.to !== capture.to
      ) {
        return
      }

      if (result) {
        onSelectRef.current(result, {
          from: capture.from,
          to: capture.to,
        })
      }
      // Known-negative (null): keep picker open; snapshot reconcile moves
      // selection to the nearest survivor.
    },
    [flat, isEditorComposing]
  )

  const moveSelection = useCallback(
    (delta: number) => {
      const selectable = flat
        .map((entry, index) => ({ entry, index }))
        .filter(({ entry }) => entry.selectable)
      if (selectable.length === 0) return
      const currentPos = selectable.findIndex(
        ({ entry }) => entry.reference.uri === selectedUri
      )
      const from = currentPos >= 0 ? currentPos : 0
      const next =
        selectable[(from + delta + selectable.length) % selectable.length]
      selectedIndexRef.current = next.index
      setSelectedUri(next.entry.reference.uri)
    },
    [flat, selectedUri]
  )

  const switchTab = useCallback(
    (kind: ReferenceGroupKind) => {
      setPinnedTab(kind)
      const items = groupByKind.get(kind)?.items ?? []
      const uri = firstSelectableUri(items)
      selectedIndexRef.current = indexOfUri(items, uri)
      setSelectedUri(uri)
    },
    [groupByKind]
  )

  useImperativeHandle(
    ref,
    (): SuggestionPopupHandle => ({
      onKeyDown: (event) => {
        // Return control to IME: no navigation, confirm, or dismiss mid-compose.
        if (
          event.isComposing ||
          event.keyCode === 229 ||
          isEditorComposing?.()
        ) {
          return false
        }
        // Mid-composition the key is the IME's: on WebKit the Enter that picks
        // a CJK candidate arrives after `compositionend`, so the plugin's
        // `allow` gate has already reopened and only the event itself says so.
        if (isImeCompositionKey(event)) return false
        switch (event.key) {
          case "ArrowDown":
            moveSelection(1)
            return true
          case "ArrowUp":
            moveSelection(-1)
            return true
          case "Tab": {
            const dir = event.shiftKey ? -1 : 1
            const at = tabOrder.indexOf(activeTab)
            const next =
              tabOrder[(at + dir + tabOrder.length) % tabOrder.length]
            switchTab(next)
            return true
          }
          case "Enter": {
            // Consume duplicate confirmation, but let an empty/loading panel
            // decline Enter so mobile editors keep their newline.
            if (confirmingUriRef.current != null) return true
            if (!selectedUri) return false
            void selectCandidate(selectedUri, state.range)
            return true
          }
          case "Escape":
            // stopPropagation so workspace Escape-to-close-tab does not also
            // fire. ProseMirror always preventDefault()s Escape on its own.
            event.stopPropagation()
            onClose()
            return true
          default:
            return false
        }
      },
    }),
    [
      moveSelection,
      activeTab,
      switchTab,
      selectedUri,
      selectCandidate,
      onClose,
      isEditorComposing,
      state.range,
      tabOrder,
    ]
  )

  const activeLabel = tabLabels[activeTab] ?? DEFAULT_TAB_LABELS[activeTab]
  const truncated = activeGroup?.truncated === true
  const groupError = activeGroup?.error
  const liveStatus = loading
    ? loadingLabel
    : flat.length === 0
      ? `${activeLabel}: ${emptyLabel}`
      : truncated
        ? `${activeLabel}: ${countLabel(flat.length)} ${moreLabel}`
        : `${activeLabel}: ${countLabel(flat.length)}`

  return createPortal(
    <div
      style={{
        position: "fixed",
        left: pos?.left ?? 0,
        top: pos?.top ?? 0,
        // Hidden until the first measure positions it (avoids a flash at 0,0),
        // and again whenever the host is hidden-but-mounted — the portal sits
        // outside the subtree the app hid, so this stands in for the
        // `visibility` it would have inherited in place.
        visibility: pos && !anchorHidden ? "visible" : "hidden",
        zIndex: 50,
        // The panel portals to `body`, and a modal Radix layer (a Dialog
        // hosting the composer) sets `pointer-events: none` on `body` — only
        // the layer itself is re-enabled. Without this the panel is
        // click-dead there and the press lands on the document instead, which
        // the layer reads as an outside press and closes itself. Radix's
        // outside test walks the REACT tree, so a press that does reach the
        // panel is correctly seen as inside the host. While the host is hidden
        // this pairs `pointer-events: none` with the `visibility` above, the
        // same pairing the app uses on a hidden conversation tab — belt and
        // braces against a descendant that declares its own `visibility:
        // visible` (Monaco's diff panes do exactly that, see globals.css).
        pointerEvents: anchorHidden ? "none" : "auto",
      }}
      data-placement={pos?.placement}
    >
      <div
        ref={listRef}
        data-testid="mention-popup"
        style={{
          // Match the composer box when one was named; `w-80` below is the
          // no-anchor fallback (and covers the pre-measure frame, which is
          // hidden anyway).
          width: boxWidth || undefined,
        }}
        // Cap to the viewport (minus the 8px×2 edge margin = 1rem) so the panel
        // always fits on small windows; the tab strip stays pinned and only the
        // option list scrolls. The positioner clamps placement, this bounds size.
        className={cn(
          "flex max-h-[min(18rem,calc(100dvh_-_1rem))] max-w-[calc(100vw_-_1rem)] flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-lg",
          activeTab === "file" ? "w-[52rem]" : "w-80"
        )}
      >
        <div
          role="tablist"
          aria-label={listboxLabel}
          aria-orientation="horizontal"
          className="flex shrink-0 gap-0.5 overflow-x-auto border-b border-border p-1"
        >
          {tabOrder.map((kind) => {
            const isActive = kind === activeTab
            const count = groupByKind.get(kind)?.items.length ?? 0
            return (
              <button
                key={kind}
                type="button"
                role="tab"
                tabIndex={-1}
                aria-selected={isActive}
                aria-controls={MENTION_LISTBOX_ID}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => switchTab(kind)}
                className={cn(
                  "flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
                  isActive
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:bg-accent/50"
                )}
              >
                <span>{tabLabels[kind] ?? DEFAULT_TAB_LABELS[kind]}</span>
                {count > 0 && (
                  <span className="rounded bg-muted px-1 text-[0.7rem] tabular-nums text-muted-foreground">
                    {count}
                  </span>
                )}
              </button>
            )
          })}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-1">
          {snapshot.patternError && (
            <div className="px-2 py-1 text-xs text-destructive">
              {invalidPatternLabel}
            </div>
          )}
          {groupError === "profile" && (
            <div className="px-2 py-1 text-xs text-destructive">
              {profileErrorLabel}
            </div>
          )}
          {groupError === "source" && (
            <div className="px-2 py-1 text-xs text-destructive">
              {sourceErrorLabel}
            </div>
          )}
          {loading ? (
            <div className="px-2 py-3 text-sm text-muted-foreground">
              {loadingLabel}
            </div>
          ) : flat.length === 0 ? (
            <div className="px-2 py-3 text-sm text-muted-foreground">
              {emptyLabel}
            </div>
          ) : null}
          <div
            id={MENTION_LISTBOX_ID}
            role="listbox"
            aria-label={`${listboxLabel}: ${activeLabel}`}
          >
            {flat.map((entry, index) => {
              const active = entry.reference.uri === selectedUri
              const disabled = !entry.selectable
              const label = entry.reference.label || entry.reference.id
              const displayLabel = middleTruncateReferenceText(label)
              const displayDetail = entry.detail
                ? middleTruncateReferenceText(entry.detail)
                : null
              return (
                <button
                  key={entry.reference.uri}
                  type="button"
                  id={mentionOptionId(activeTab, index)}
                  role="option"
                  aria-selected={active}
                  aria-disabled={disabled || undefined}
                  data-active={active}
                  data-uri={entry.reference.uri}
                  data-confirming={
                    confirmingUri === entry.reference.uri || undefined
                  }
                  disabled={disabled}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start text-sm",
                    disabled && "cursor-not-allowed opacity-50",
                    active && !disabled
                      ? "bg-accent text-accent-foreground"
                      : !disabled && "hover:bg-accent/50"
                  )}
                  onMouseDown={(event) => {
                    event.preventDefault()
                    if (disabled) return
                    void selectCandidate(entry.reference.uri, state.range)
                  }}
                  onMouseEnter={() => {
                    if (disabled) return
                    selectedIndexRef.current = index
                    setSelectedUri(entry.reference.uri)
                  }}
                >
                  <ReferenceIcon data={entry.reference} variant="option" />
                  <span className="min-w-0 truncate" title={label}>
                    {displayLabel}
                  </span>
                  {displayDetail && (
                    <span
                      className="min-w-0 grow basis-24 truncate text-xs text-muted-foreground"
                      title={entry.detail ?? undefined}
                    >
                      {displayDetail}
                    </span>
                  )}
                </button>
              )
            })}
          </div>
          {truncated && (
            <div
              aria-hidden
              className="px-2 py-1 text-xs italic text-muted-foreground"
            >
              {moreLabel}
            </div>
          )}
          {manageAssistants && activeKind === "assistant" ? (
            // Not an option: a way out of the panel, to where the
            // assistants are managed.
            <button
              type="button"
              data-mention-manage-assistants
              className="mt-0.5 flex w-full items-center rounded-md border-t border-border/50 px-2 py-1.5 text-start text-xs text-muted-foreground hover:bg-accent/50 hover:text-foreground"
              onMouseDown={(event) => {
                event.preventDefault()
                onClose()
                manageAssistants.open()
              }}
            >
              {manageAssistants.label}
            </button>
          ) : null}
        </div>
      </div>
      <div role="status" aria-live="polite" className="sr-only">
        {liveStatus}
      </div>
    </div>,
    document.body
  )
})
