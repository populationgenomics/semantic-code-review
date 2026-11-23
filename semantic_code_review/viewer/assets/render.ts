// Diff renderer + fold-state machinery.
//
// Owns the layout pass that turns DATA into the on-page DOM: PR
// panel, file blocks, hunk headers, the side-by-side row grid, gap
// chips for unchanged context, the span gutter's bars and text, the label tree
// a collapsed fold shows and the comment manifest a collapsed hunk or file
// carries, refs, smell pills. Carries the fold state too
// (STATE.fold / overrides / renderedDiffs cache) because all of that
// exists to feed the renderer, and binds the user inputs that drive it
// (fold-slider buttons, keyboard 1-3, hash sync).
//
// Other modules attach to surfaces this module creates:
//   - sidebar.ts mutates pill state but reads from .file / .hunk
//   - folds.ts attaches chevrons to the per-half row elements stashed
//     on each .diff and .gap-expansion container; this module hands it
//     the labels a collapsed region shows (`_foldLabels`)
//   - comments.ts replays its comment rows after each renderAll
//   - annotations.ts hosts the row-annotation DOM
//   - explainer_panel.ts hosts a second render of one file, beside the
//     document; it takes the per-file renderer from here as a callback,
//     so the dependency runs one way
//   - console.ts owns the transcript drawer, which this module's Esc
//     chain collapses (render.ts → console.ts, as boot.ts wires it)

import { Annotations } from "./annotations";
import { Comments, type ThreadSummary } from "./comments";
import { Console } from "./console";
import { Explainer } from "./explainer";
import { ExplainerPanel, type PanelHost } from "./explainer_panel";
import { FileRows } from "./file_rows";
import { FileTextCache, type FileText } from "./file_text";
import { Folds, type FoldLabels } from "./folds";
import { Prefs } from "./prefs";
import { Progress } from "./progress";
import { Rendered, type PaneState } from "./rendered";
import { Sidebar } from "./sidebar";
import { Stack } from "./stack";
import { blockDiff, matchRanges, wrapRanges, type CharRange } from "./text_highlight";
import { ViewState, type Ledger, type RegionRef } from "./view_state";

// --- Module state --------------------------------------------------------

// The collapse ladder (ADR 0008): the diff's own units at decreasing
// detail — file headers, hunk headers, code. `code` is the bottom rung,
// where the three affordances live: the expand chip hides, the definition
// chevron folds, the span labels.
type FoldMode = "files" | "hunks" | "code";
const _FOLD_MODES: readonly FoldMode[] = ["files", "hunks", "code"];

// Which renderer owns the main pane. Orthogonal to FoldMode, not a
// fifth value of it (ADR 0007): overview mode hides nothing, it
// replaces the pane, so `fold` and the per-item overrides are left
// exactly as the reviewer set them and the return trip needs no latch.
type ViewMode = "diff" | "overview";

interface RenderState {
  fold: FoldMode;
  mode: ViewMode;
  overrides: Record<string, boolean>;
  renderedDiffs: Record<string, HTMLElement>;
  rendered: PaneState;
  /** The focus: the hunks the last focus gesture asked to see — a sidebar
   *  pill click, or the explainer's "Open in diff" — or null. A focused
   *  hunk renders open to its code, and its file open, whatever the
   *  level (ADR 0008: the one reveal that unfolds). Ephemeral: the slider
   *  and entering overview mode clear it; it is never an override, so it
   *  neither reaches the URL hash nor outlives the gesture. */
  focus: ReadonlySet<string> | null;
}

let _data: ViewerData = {
  version: "1", run_id: "", pr: {} as PRBlock, smells_catalogue: {}, files: [], groups: [], symbols: [],
  counterpart: "claude", listening: false,
};
let _smells: Record<string, SmellCatalogueEntry> = {};
// The focused symbol's name, highlighted search-style across every diff
// line, or null when no symbol pill is active. Newly rendered cells pick
// it up in _renderContent; setSymbolSearch repaints cells already in the
// DOM. See setSymbolSearch / sidebar's active-pill callback.
let _symbolSearch: string | null = null;
// Whether the span gutter is folded to its bars alone — its text column
// zero wide, the rationales hidden, the bars and dots still showing where
// every span is. A reading preference like the fold level, global across
// files and panes, kept in the server-side prefs (`Prefs`) rather than
// the hash: it is the reader's, not the link's, and it outlives the run.
// Default expanded.
let _gutterCollapsed = false;
const _GUTTER_FOLD_KEY = "scr-gutter-fold";
// Whether the change explainer exists for this review (`--no-augment`
// and `[augment].explainer = false` both switch it off server-side).
// Gates the mode entirely: with it false there is no button, and a
// `mode=overview` left in the URL is ignored rather than painting a
// pane whose only control 409s.
let _explainerEnabled = false;
// Set by renderInit. A repaint asked for before it would paint the
// empty default diff and, worse, sync the hash from default state,
// overwriting the fold level and mode the URL carries. Nothing is lost
// by dropping it — renderInit paints, so an early request is coalesced
// into that one. The explainer's boot-time load is what gets here
// first: its repaint hook is wired before the renderer.
let _initialised = false;
const _state: RenderState = {
  fold: "hunks",
  mode: "diff",
  overrides: Object.create(null),
  renderedDiffs: Object.create(null),
  rendered: Rendered.newPaneState(),
  focus: null,
};

// What a render pass reads its per-item state from, and where a fold
// click in it repaints. Two exist: the diff pane's, and the
// overview-mode detail panel's.
interface PaneScope {
  /** Per-item fold overrides, over the collapse level's defaults. The
   *  panel keeps its own: a reference read beside the document must not
   *  move the folds waiting in the diff (ADR 0007's free return trip). */
  overrides: Record<string, boolean>;
  /** Cache of live per-hunk `.diff` nodes, or null for a pass that must
   *  build fresh — a node cannot be in two trees, so the panel neither
   *  reads nor writes the diff pane's. */
  cache: Record<string, HTMLElement> | null;
  /** Whether the sidebar's hunk filter applies. It does not in the
   *  panel: a reference addresses a file whether or not the filter the
   *  reviewer left in the diff covers it. */
  filtered: boolean;
  /** The hunks a focus gesture opened (`RenderState.focus`), or null.
   *  The panel has none: `openReference` seeds its overrides instead. */
  focus: ReadonlySet<string> | null;
  /** Rendered mode's view state (ADR 0004) for this pane: which `.md`
   *  files are flipped, and their fold level / reveals. Per-pane for the
   *  same reason `overrides` is. */
  rendered: PaneState;
  /** What this pane's reviewer has disclosed — the regions revealed, the
   *  definitions folded — re-applied by every paint of a file. The diff
   *  pane's is the tab's stored record; the panel's is its own, in
   *  memory, so a region opened beside the document never opens in the
   *  diff (ADR 0007's free return trip). */
  ledger: Ledger;
  repaint: () => void;
}

/** The diff pane's scope. Built per pass rather than held, because a
 *  reset reassigns `_state.overrides`; every handler carrying a scope is
 *  rebuilt by the render that follows. */
function _diffScope(): PaneScope {
  return {
    overrides: _state.overrides,
    cache: _state.renderedDiffs,
    filtered: true,
    focus: _state.focus,
    rendered: _state.rendered,
    ledger: ViewState,
    repaint: render,
  };
}

// The detail panel's scope. `openReference` seeds the overrides per
// reference; a fold click inside the panel repaints the panel alone.
const _panelScope: PaneScope = {
  overrides: Object.create(null),
  cache: null,
  filtered: false,
  focus: null,
  rendered: Rendered.newPaneState(),
  ledger: ViewState.transient(),
  repaint: () => ExplainerPanel.repaint(),
};

// The ledger each rendered `.file` was painted against, for the
// re-attaches that reach a file through its node alone — a chip's
// expand, a summary landing from another tab, the comment store
// changing. A node is in one pane, so this is the pane's ledger.
const _FILE_LEDGER = new WeakMap<HTMLElement, Ledger>();

function _ledgerOf(fileEl: HTMLElement): Ledger {
  const ledger = _FILE_LEDGER.get(fileEl);
  if (!ledger) throw new Error(`${fileEl.dataset.id}: file node was not painted by _renderFile`);
  return ledger;
}

function _isFocused(scope: PaneScope, hunkId: string): boolean {
  return scope.focus !== null && scope.focus.has(hunkId);
}

// --- Public API ----------------------------------------------------------

/** Wire input handlers + restore state from URL hash + run initial
 *  render. Called once at boot from viewer.js. Resets the rendered-
 *  diff cache + fold overrides so a re-boot (tests, future hot
 *  reload) starts fresh. */
function renderInit(data: ViewerData): void {
  _data = data;
  _smells = data.smells_catalogue || {};
  _explainerEnabled = data.explainer === true;
  _initialised = true;
  _state.fold = "hunks";
  _state.mode = _initialMode();
  _state.overrides = Object.create(null);
  _state.renderedDiffs = Object.create(null);
  _state.rendered = Rendered.newPaneState();
  // A filter restored from the view state is not a gesture: the diff opens
  // at its level, filtered, with nothing focused.
  _state.focus = null;
  _applyGutterFold(_readGutterFold());
  _wireInputs();
  _restoreHash();
  render();
  // Being in the mode is what queues the sections a document left
  // pending, however the mode was reached — the alternative is a
  // default-opened document that sits unwritten behind per-section
  // buttons. Never the skeleton: with no document `generateAllPending`
  // does nothing, and buying one stays on the press.
  if (_state.mode === "overview") Explainer.generateAllPending();
}

/** The mode the viewer opens in, before the URL hash gets a say.
 *
 *  A document that already exists is the natural first screen: it is
 *  what the reviewer generated last time, and showing it spends nothing
 *  (ADR 0007's addendum — a cache hit adds no budget). With no document
 *  the diff stays the default, because entering the mode is what buys
 *  the skeleton and that spend is the reviewer's to initiate. */
function _initialMode(): ViewMode {
  return _explainerEnabled && Explainer.hasDocument() ? "overview" : "diff";
}

/** Re-render the entire app DOM. Cheap-ish — STATE.renderedDiffs
 *  caches the per-hunk .diff so this isn't quadratic on revisits. */
function render(): void {
  if (!_initialised) return;
  const app = document.getElementById("app");
  if (!app) return;
  if (_state.mode === "overview") {
    _renderOverviewMode(app);
    return;
  }
  // The panel is a cell of the overview split, so leaving the mode takes
  // it with the split.
  ExplainerPanel.unmount();
  app.innerHTML = "";
  Sidebar.setSectionTree(null);
  const scope = _diffScope();
  app.appendChild(_renderPRPanel(_data.pr));
  for (const f of _data.files) {
    const el = _renderFile(f, scope);
    if (el) app.appendChild(el);   // focused render drops files with no surviving hunk
  }
  Sidebar.render();
  Sidebar.applyFilter();
  _updateStatus();
  _syncHash();
  _updateSliderButtons();
  Comments.renderAll();
  // Annotation arrows attached during render were sized while the
  // tree was still detached. The viewport watcher hooks
  // window-resize + fonts.ready for post-mount reflow; double-RAF a
  // fresh pass for the first paint.
  Annotations.watchViewport();
  requestAnimationFrame(() => {
    Annotations.reflowAll();
    requestAnimationFrame(() => Annotations.reflowAll());
  });
}

/** Replace one hunk's DOM in place. Drops the renderedDiffs cache
 *  entry first so attachLineNotes / fold placement re-run against
 *  the (possibly different) row set. Called from the SSE patchers
 *  in viewer.js when a `hunk` event arrives.
 *
 *  A no-op in overview mode, which has no diff pane: the only `.hunk` on
 *  the page is the detail panel's, rendered off its own scope and
 *  outside the node cache, and patching it here would move a cached node
 *  into it. The panel picks the new annotation up when the reference is
 *  opened again. */
function renderHunkReplace(file: FileBlock, hunkIdx: number): void {
  if (_state.mode === "overview") return;
  const h = file.hunks[hunkIdx];
  if (!h) return;
  delete _state.renderedDiffs[h.id];
  // Under an active filter the file body is the focused merged diff
  // (header-less .hunk wrappers), not the normal hunk layout — a
  // surgical swap would inject a full hunk header. Fall back to a full
  // re-render, which rebuilds the focused body correctly.
  if (Sidebar.activeHunkIds() !== null) { render(); return; }
  const fresh = _renderHunk(h, file, _diffScope());
  const existing = document.querySelector(
    '.hunk[data-id="' + _cssEscape(h.id) + '"]',
  );
  if (existing && existing.parentNode) {
    existing.parentNode.replaceChild(fresh, existing);
  }
}

/** Re-render just the header of one hunk (intent slot + meta).
 *  Used by the hunk-start SSE handler to flip the "queued"
 *  placeholder to "analysing…" without rebuilding the diff body.
 *  Skipped in overview mode, for the reason renderHunkReplace is. */
function repaintHunkHeader(hunkId: string): void {
  if (_state.mode === "overview") return;
  const node = document.querySelector(
    '.hunk[data-id="' + _cssEscape(hunkId) + '"]',
  );
  if (!node) return;
  const oldHdr = node.querySelector(".hunk-header");
  if (!oldHdr) return;
  const parts = hunkId.replace("H", "").split("_").map(Number);
  const [fi, hi] = parts;
  const f = _data.files && _data.files[fi];
  const h = f && f.hunks && f.hunks[hi];
  if (!h) return;
  const scope = _diffScope();
  const fresh = _renderHunkHeader(h, _hunkFolded(scope, h), f, scope);
  oldHdr.replaceWith(fresh);
}

/** Drop the cached `.diff` element for a hunk. Called by SSE
 *  patchers before they replace the surrounding hunk DOM. */
function clearRenderedDiffCache(hunkId: string): void {
  delete _state.renderedDiffs[hunkId];
}

// --- Fold state ---------------------------------------------------------

function _defaultFileFolded(): boolean    { return _state.fold === "files"; }
/** An open hunk is its code; only `code` opens hunks. */
function _defaultHunkFolded(): boolean    { return _state.fold !== "code"; }

/** A hunk's fold state before any override: the level's default, or open
 *  when a focus asks for its code. */
function _hunkBaseline(scope: PaneScope, h: HunkBlock): boolean {
  return _isFocused(scope, h.id) ? false : _defaultHunkFolded();
}
/** A file's: the level's default, or open for a focused hunk in it — the
 *  code asked for must be on screen at `files` too. */
function _fileBaseline(scope: PaneScope, f: FileBlock): boolean {
  return f.hunks.some((h) => _isFocused(scope, h.id)) ? false : _defaultFileFolded();
}
/** A hunk's visible fold state: an override the reviewer set wins over
 *  the baseline. */
function _hunkFolded(scope: PaneScope, h: HunkBlock): boolean {
  return _isFolded(scope, h.id, _hunkBaseline(scope, h));
}
function _fileFolded(scope: PaneScope, f: FileBlock): boolean {
  return _isFolded(scope, f.id, _fileBaseline(scope, f));
}

function _isFolded(scope: PaneScope, id: string, fallback: boolean): boolean {
  return Object.prototype.hasOwnProperty.call(scope.overrides, id)
    ? scope.overrides[id] : fallback;
}

/** Flip an item's fold. An override records a departure from the
 *  baseline, not a state: toggling back to it drops the override, so an
 *  item the reviewer merely opened and closed again is the level's to
 *  fold. */
function _toggleFold(scope: PaneScope, id: string, baseline: boolean): void {
  const next = !_isFolded(scope, id, baseline);
  if (next === baseline) delete scope.overrides[id];
  else scope.overrides[id] = next;
  scope.repaint();
}

/** Pick a collapse level, from the slider or keys 1-3. A bulk action, not
 *  a reset: the reviewer's hand-set folds stand — a file folded away
 *  because it will not be read stays shut when the rest opens to code.
 *  Reset is the one control that retracts them. The focus does clear:
 *  the slider says what every hunk, focused or not, folds to.
 *
 *  In overview mode this also leaves the mode: the document is not shown
 *  at a collapse level, so a reviewer reaching for the zoom while reading
 *  it is asking for the diff at that zoom — ADR 0007's "read the
 *  document, drop into the ladder" loop. `setMode` is the same exit the
 *  Overview button runs, and it repaints. */
function _setGlobalFold(fold: FoldMode): void {
  _state.fold = fold;
  _state.focus = null;
  if (_state.mode === "overview") {
    setMode("diff");
    return;
  }
  render();
}

/** Paint the explainer's document into the main pane and swap the
 *  sidebar to its section tree.
 *
 *  The pane is a split: the document, and the detail panel a reference
 *  opens beside it. Only the document half is written here — an open
 *  panel survives every repaint of the prose, and replays its own
 *  comments and annotations when its content changes.
 *
 *  `_state.fold` and `_state.overrides` are not touched, so leaving the
 *  mode restores the reviewer's zoom and their hand-set folds exactly. */
function _renderOverviewMode(app: HTMLElement): void {
  const pane = Explainer.renderPane();
  // A stack layer's guide to the whole stack leads the document (ADR
  // 0010). Loading it asks GitHub, so it waits for the mode's first paint.
  if (Stack.active()) {
    if (Stack.needsLoad()) void Stack.load();
    pane.prepend(Stack.renderSection());
  }
  ExplainerPanel.mount(app, pane, _PANEL_HOST);
  Sidebar.setSectionTree({
    sections: Explainer.sections(),
    activeId: Explainer.activeSectionId(),
    onPick: (id) => Explainer.setActiveSection(id),
    statusOf: (id) => Explainer.sectionStatus(id),
    lead: Stack.active() ? { label: Stack.label(), onPick: () => Stack.reveal() } : null,
  });
  Sidebar.render();
  _syncHash();
  _updateSliderButtons();
}

function setMode(mode: ViewMode): void {
  if (mode === "overview" && !_explainerEnabled) return;
  if (_state.mode === mode) return;
  _state.mode = mode;
  // Entering the mode clears the focus, as the slider does: it belongs
  // to a gesture the reviewer is stepping away from, and must not
  // survive the round trip.
  if (mode === "overview") _state.focus = null;
  render();
}

function mode(): ViewMode {
  return _state.mode;
}

/** Focus `hunkIds` in the diff: leave overview mode if in it, render them
 *  open to their code with their files open, and scroll to the first.
 *  The one reveal that unfolds (ADR 0008). Ephemeral — the slider folds
 *  them back to level, and nothing is written to the overrides or the
 *  hash. */
function _focus(hunkIds: Iterable<string>, scrollTo: string): void {
  setMode("diff");
  _state.focus = new Set(hunkIds);
  render();
  const el = document.querySelector('[data-id="' + _cssEscape(scrollTo) + '"]');
  if (el) el.scrollIntoView({ block: "start" });
}

/** The file a reference addresses. References are validated by
 *  membership server-side, so an id that resolves to nothing here is a
 *  bug rather than something a reviewer can cause. */
function _fileOfRef(ref: ExplainerRef): FileBlock {
  const idx = Number(ref.id.replace(/^[FH]/, "").split("_")[0]);
  const file = _data.files && _data.files[idx];
  if (!file) throw new Error(`reference ${ref.id} addresses no file in this diff`);
  return file;
}

/** "Open in diff" on a reference is a focus: the reader has seen it at
 *  the collapse level in the panel and is asking for the lines. A hunk
 *  reference focuses that hunk; a file reference focuses the file's
 *  hunks, as the Files-axis pill does. */
function focusRef(ref: ExplainerRef): void {
  const file = _fileOfRef(ref);
  if (ref.kind === "file") _focus(file.hunks.map((h) => h.id), file.id);
  else _focus([ref.id], ref.id);
}

// What the detail panel asks of the renderer. Injected rather than
// imported the other way, so explainer_panel.ts stays free of the
// renderer that hosts it.
const _PANEL_HOST: PanelHost = {
  renderFile: (ref) => {
    const el = _renderFile(_fileOfRef(ref), _panelScope);
    // `_renderFile` drops a file only under a sidebar filter, and the
    // panel's scope has none.
    if (el === null) throw new Error(`reference ${ref.id} rendered nothing`);
    return el;
  },
  openInDiff: focusRef,
};

/** A reference in the document was clicked.
 *
 *  In overview mode it opens beside the document rather than in place of
 *  it: the reader checks the code with the sentence that sent them there
 *  still on screen, and the document column keeps its DOM and its scroll
 *  position. Elsewhere — a reference reachable with no document painted
 *  — it is the jump the panel's "Open in diff" also runs. */
function openReference(ref: ExplainerRef): void {
  if (_state.mode !== "overview") {
    focusRef(ref);
    return;
  }
  const file = _fileOfRef(ref);
  const overrides: Record<string, boolean> = Object.create(null);
  // The file itself always opens: a panel showing a folded header shows
  // nothing. Under it the collapse level still holds, except for the
  // hunk a hunk reference names — that reference is the claim "read
  // these lines", so it opens to its code, as a focus does in the diff.
  overrides[file.id] = false;
  if (ref.kind === "hunk") overrides[ref.id] = false;
  _panelScope.overrides = overrides;
  ExplainerPanel.open(ref);
}

/** A sidebar pill was clicked. The pill's hunks become the focus — the
 *  filter narrows the diff to them, and the click is the request to see
 *  their code; "show all" (no pill) clears it. Boot wires this to the
 *  sidebar's onFilterChange. */
function applyFilterChange(): void {
  _state.focus = Sidebar.activeHunkIds();
  render();
}

// --- DOM helpers (private) ----------------------------------------------

const _SVG_NS = "http://www.w3.org/2000/svg";

function _el(tag: string, className: string | null, text?: string): HTMLElement {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}

function _chev(folded: boolean, extraClass?: string): SVGElement {
  const svg = document.createElementNS(_SVG_NS, "svg") as unknown as SVGElement;
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("chevron");
  if (extraClass) svg.classList.add(extraClass);
  if (!folded) svg.classList.add("open");
  const path = document.createElementNS(_SVG_NS, "path");
  path.setAttribute("d", "M4.25 2.75 L8 6 L4.25 9.25");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.75");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.appendChild(path);
  return svg;
}

interface SmellPromotion {
  /** Stable id of the source smell — "<container_id>:smell:<tag>". */
  smellId: string;
  file: string;
  side: "old" | "new";
  line: number;
}

/** Bucket the LLM's 0-100 confidence into a subtle three-star
 *  indicator that sits at the top-right of a hunk header. Returns
 *  null when no confidence was emitted (so the slot is invisible
 *  rather than rendering an empty rating). */
function _confidenceStars(confidence: number | null | undefined): HTMLElement | null {
  if (confidence == null) return null;
  // Buckets chosen so a model that hedges (<50) gets one star and a
  // confident answer (≥80) gets three. The middle band (50-79) is the
  // most common "I think so, not 100%" outcome.
  const filled = confidence >= 80 ? 3 : confidence >= 50 ? 2 : 1;
  const wrap = _el("span", "hunk-confidence");
  wrap.dataset.level = String(filled);
  wrap.title = `Model confidence ${confidence}/100`
    + (filled === 1 ? " — low, review carefully" : "");
  for (let i = 0; i < 3; i++) {
    const star = _el("span", "conf-star" + (i < filled ? " on" : ""));
    star.textContent = i < filled ? "★" : "☆";
    wrap.appendChild(star);
  }
  return wrap;
}

function _smellPill(smell: Smell, promotion?: SmellPromotion): HTMLElement {
  const def = _smells[smell.tag];
  const sev = def ? def.severity : "minor";
  const p = _el("span", `smell sev-${sev}`, smell.tag);
  p.title = smell.note || (def ? def.label : smell.tag);
  if (promotion) {
    // Skip rendering at all if the user has already promoted this smell
    // — the renderer treats a non-attached element as a no-op.
    if (Comments.isPromoted(promotion.smellId)) {
      p.style.display = "none";
    }
    p.dataset.smellId = promotion.smellId;
    p.classList.add("smell-promotable");
    p.title = `${smell.tag}${smell.note ? ` — ${smell.note}` : ""} (click to add as comment)`;
    p.addEventListener("click", (e) => {
      e.stopPropagation();
      const body = smell.note
        ? `${smell.tag}: ${smell.note}`
        : smell.tag;
      Comments.promote({
        derivedFrom: promotion.smellId, file: promotion.file, side: promotion.side, line: promotion.line, body,
      });
    });
  }
  return p;
}

function _esc(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;",
  }[c] || c));
}

function _cssEscape(s: string): string {
  const w = window as unknown as { CSS?: { escape?: (s: string) => string } };
  if (w.CSS && typeof w.CSS.escape === "function") return w.CSS.escape(s);
  return String(s).replace(/[^a-zA-Z0-9_-]/g, (c) => "\\" + c);
}

// --- Renderers ----------------------------------------------------------

function _renderPRPanel(pr: PRBlock): HTMLElement {
  const panel = _el("section", "pr-panel");
  panel.appendChild(_el("h2", null, "PR summary"));
  panel.appendChild(_el("p", null, pr.summary || "(no summary)"));
  if (pr.themes && pr.themes.length) {
    const themes = _el("div", "themes");
    for (const t of pr.themes) themes.appendChild(_el("span", null, t));
    panel.appendChild(themes);
  }
  return panel;
}

/** Render one file. Returns null only in the focused view for a file no
 *  surviving hunk touches (the caller drops it). A file body is an
 *  alternating sequence of live hunks and collapsible regions; which
 *  hunks are live depends on the active filter (see _renderFileBody). */
function _renderFile(f: FileBlock, scope: PaneScope): HTMLElement | null {
  const liveIds = scope.filtered ? Sidebar.activeHunkIds() : null;   // null → every hunk is live
  if (liveIds !== null && !f.hunks.some((h) => liveIds.has(h.id))) return null;
  const div = _el("div", "file");
  if (liveIds !== null) div.classList.add("filtered");
  div.dataset.id = f.id;
  _FILE_LEDGER.set(div, scope.ledger);
  const folded = _fileFolded(scope, f);
  div.classList.toggle("folded", folded);
  div.appendChild(_renderFileHeader(f, folded, scope));
  if (folded) {
    const manifest = _renderCommentManifest(Comments.threadsFor(f.path), (t) => _revealThread(f, t, scope));
    if (manifest) div.appendChild(manifest);
  } else {
    const body = _el("div", "file-body");
    if (Rendered.isOn(scope.rendered, f.id)) {
      // Rendered markdown mode is a separate body renderer: no diff
      // overview, no fold chevrons — just the rendered prose.
      Rendered.renderBody(scope.rendered, body, f, scope.repaint);
      div.appendChild(body);
    } else {
      const overview = _renderFileOverview(f);
      if (overview) body.appendChild(overview);
      _setGutterWidths(body, f);
      _renderFileBody(body, f, liveIds, scope);
      div.appendChild(body);
      // Run a file-level fold pass once the body is assembled.
      attachFileFolds(div, f);
    }
  }
  return div;
}

/** Lay out a file body as live hunks separated by collapsible regions.
 *  `liveIds` is the set of hunks rendered as full hunks (header + diff);
 *  null means every hunk is live (the normal, unfiltered view). Each
 *  region — before, between, and after the live hunks — folds its
 *  unchanged context and, under a filter, the demoted (non-live) hunks
 *  into one "expand" chip that opens to a continuous diff. A hunk and a
 *  demoted region are the same diff-row stream; the only difference is
 *  the chrome around it (an explanatory header vs. a bare collapse). */
function _renderFileBody(
  body: HTMLElement, f: FileBlock, liveIds: Set<string> | null, scope: PaneScope,
): void {
  const isLive = (h: HunkBlock): boolean => liveIds === null || liveIds.has(h.id);
  let curNew = 1;
  let curOld = 1;
  let emittedLive = false;

  const flush = (newEnd: number | null, position: "top" | "between" | "bottom"): void => {
    const demoted = f.hunks.filter(
      (h) => !isLive(h) && h.new_start >= curNew && (newEnd === null || h.new_start <= newEnd),
    );
    const region: DiffRegion = { position, newStart: curNew, oldStart: curOld, newEnd, demoted };
    if (_regionCount(region) === 0) return;
    body.appendChild(_renderRegion(f, region, scope));
  };

  for (const h of f.hunks.filter(isLive)) {
    flush(h.new_start - 1, emittedLive ? "between" : "top");
    body.appendChild(_renderHunk(h, f, scope));
    emittedLive = true;
    curNew = h.new_start + h.new_count;
    curOld = h.old_start + h.old_count;
  }
  flush(f.head_line_count, "bottom");
}

function _renderFileHeader(f: FileBlock, folded: boolean, scope: PaneScope): HTMLElement {
  const hdr = _el("div", "file-header");
  hdr.appendChild(_chev(folded));
  hdr.appendChild(_el("span", "file-path", f.path));
  hdr.appendChild(_el("span", "file-summary", f.summary || ""));
  const meta = _el("div", "file-meta");
  meta.appendChild(_el("span", "adds", `+${f.adds}`));
  meta.appendChild(_el("span", "dels", `-${f.dels}`));
  hdr.appendChild(meta);
  const smells = _uniqueFileSmells(f);
  if (smells.length) {
    const badge = _el("div", "file-meta");
    for (const sm of smells) badge.appendChild(_smellPill({ tag: sm, note: "" }));
    hdr.appendChild(badge);
  }
  if (Rendered.isMarkdown(f)) hdr.appendChild(_renderMdToggle(f, scope));
  hdr.addEventListener("click", () => _toggleFold(scope, f.id, _fileBaseline(scope, f)));
  return hdr;
}

/** Per-file toggle flipping a markdown file between the text diff and
 *  rendered mode. stopPropagation keeps the click off the header's
 *  fold handler; the toggle fetches (if needed) then re-renders. */
function _renderMdToggle(f: FileBlock, scope: PaneScope): HTMLElement {
  const on = Rendered.isOn(scope.rendered, f.id);
  const btn = _el("button", "md-toggle");
  btn.textContent = on ? "Diff" : "Rendered";
  btn.title = on ? "Show the text diff" : "Show the rendered markdown";
  btn.setAttribute("aria-pressed", on ? "true" : "false");
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    void Rendered.toggle(scope.rendered, f, scope.repaint);
  });
  return btn;
}

function _uniqueFileSmells(f: FileBlock): string[] {
  const s = new Set<string>();
  for (const h of f.hunks) {
    for (const sm of h.smells || []) s.add(sm.tag);
    for (const span of h.spans || []) for (const sm of span.smells || []) s.add(sm.tag);
  }
  return Array.from(s);
}

function _renderFileOverview(f: FileBlock): HTMLElement | null {
  const sym = f.symbols || { added: [], modified: [], removed: [] };
  const parts: string[] = [];
  if (sym.added && sym.added.length) parts.push(`<span class="label">added:</span>${_esc(sym.added.join(", "))}`);
  if (sym.modified && sym.modified.length) parts.push(`<span class="label">modified:</span>${_esc(sym.modified.join(", "))}`);
  if (sym.removed && sym.removed.length) parts.push(`<span class="label">removed:</span>${_esc(sym.removed.join(", "))}`);
  if (parts.length === 0) return null;
  const div = _el("div", "file-overview");
  div.innerHTML = parts.join("&nbsp;&nbsp;");
  return div;
}

// --- Collapsible diff regions -------------------------------------------
//
// A region is the folded counterpart of a hunk: the same diff-row stream,
// shown behind an "expand" chip instead of a hunk header. In the normal
// view a region holds only unchanged context between hunks; under a
// filter it also swallows the demoted (non-live) hunks, so their changes
// render inline when expanded.
//
// A region is laid out from the hunks' coordinates alone — its span and
// its row count need no text — and reads its unchanged lines from the
// file's full source (FileTextCache) when its chip is clicked. The diff
// carries hunks and their context; the rest of the file is fetched the
// first time a reviewer asks for any of it, whatever the file's size.

interface DiffRegion {
  position: "top" | "between" | "bottom";
  /** The region's first line, per side. The two advance together over
   *  unchanged context; a demoted hunk resets them to its own end. */
  newStart: number;
  oldStart: number;
  /** Last post-image line of the trailing context, inclusive. Null when
   *  the post-image's length is unknown (no head): nothing trails the
   *  last demoted hunk. */
  newEnd: number | null;
  /** Non-live hunks folded into the region, in file order. */
  demoted: HunkBlock[];
}

/** Visit a region's row stream in file order — unchanged context one
 *  (old, new) line pair at a time, demoted hunks as themselves. The one
 *  walk behind the chip's count, the expansion's rows and the region's
 *  identity, so the three agree. Returns the first line past the region
 *  on each side. */
function _walkRegion(
  region: DiffRegion, ctx: (oldLine: number, newLine: number) => void, hunk: (h: HunkBlock) => void,
): { oldNext: number; newNext: number } {
  let cn = region.newStart;
  let co = region.oldStart;
  const ctxTo = (upTo: number): void => {
    while (cn < upTo) { ctx(co, cn); co++; cn++; }
  };
  for (const h of region.demoted) {
    ctxTo(h.new_start);
    hunk(h);
    cn = h.new_start + h.new_count;
    co = h.old_start + h.old_count;
  }
  if (region.newEnd !== null) ctxTo(region.newEnd + 1);
  return { oldNext: co, newNext: cn };
}

function _regionCount(region: DiffRegion): number {
  let n = 0;
  _walkRegion(region, () => { n++; }, (h) => { n += (h.rows || []).length; });
  return n;
}

/** The region as the ledger records it: its boundaries on both sides.
 *  Laid out from the hunks' coordinates alone, like the region itself,
 *  so the same lines under the same filter identify the same region
 *  across paints and reloads; a filter that re-carves the file yields
 *  other boundaries, and a reveal recorded under it is left where it
 *  is until that filter is back. */
function _regionRef(region: DiffRegion): RegionRef {
  const end = _walkRegion(region, () => {}, () => {});
  return { old: [region.oldStart, end.oldNext - 1], new: [region.newStart, end.newNext - 1] };
}

/** A region as this paint shows it: expanded when the pane's ledger
 *  records it revealed and the text is here, else its chip — one that
 *  is already fetching when the region is recorded but the text is not
 *  yet cached (a first paint after a reload; a repaint while a click's
 *  fetch is in flight, which shares that fetch rather than starting a
 *  second). A recorded region the text cannot cover is dropped from the
 *  record and shown as a plain chip: the record is a hint. */
function _renderRegion(f: FileBlock, region: DiffRegion, scope: PaneScope): HTMLElement {
  const ref = _regionRef(region);
  if (!scope.ledger.isRevealed(f.id, ref)) return _renderRegionChip(f, region, scope);
  const cached = FileTextCache.cached(f.id);
  if (!cached) return _renderRegionChip(f, region, scope, { fetching: true });
  try {
    return _renderRegionExpansion(f, region, cached, scope);
  } catch (_) {
    scope.ledger.unreveal(f.id, ref);
    return _renderRegionChip(f, region, scope);
  }
}

/** The row stream for a region, its unchanged context read from the
 *  post-image. Unchanged lines are identical on both sides, so the head
 *  text serves every file that has one; a file with none (deleted) has
 *  nothing unchanged to disclose — its diff already carries every base
 *  line as a `del` row — so a region needing text the file lacks is an
 *  error, not a reason to read the other side.
 *
 *  Throws when the text is missing or shorter than the region: a
 *  dirty-tree review's head is the live checkout, and a file edited
 *  under the review may no longer reach the lines the diff recorded. */
function _regionRows(
  f: FileBlock, region: DiffRegion, text: FileText,
): { rows: RowBlock[]; marks: (_RowMarks | undefined)[] } {
  if (text.head === null) throw new Error(`${f.path}: no post-image text to expand`);
  const lines = FileTextCache.splitLines(text.head);
  const rows: RowBlock[] = [];
  const marks: (_RowMarks | undefined)[] = [];
  _walkRegion(region, (co, cn) => {
    if (cn > lines.length) {
      throw new Error(`${f.path}: line ${cn} is past the end of the file (${lines.length} lines)`);
    }
    const t = lines[cn - 1];
    rows.push({ kind: "ctx", old_line: co, new_line: cn, old_text: t, new_text: t });
    marks.push(undefined);
  }, (h) => {
    const hr = h.rows || [];
    const hm = _blockMarks(hr);
    for (let i = 0; i < hr.length; i++) { rows.push(hr[i]); marks.push(hm[i]); }
  });
  return { rows, marks };
}

/** The chip standing in for a region. A click records the reveal and
 *  expands the chip in place; when the file's text is not yet cached the
 *  chip fetches it first, showing the wait, and on failure says so,
 *  takes the reveal back and takes the click again. The fetch is the
 *  chip's, never the render pass's — a chip built `fetching` for a
 *  recorded region starts it as a click would.
 *
 *  A chip a repaint has since detached does nothing when its fetch
 *  lands: the chip the repaint built for the region is the one that
 *  expands, off the same fetch. */
function _renderRegionChip(
  f: FileBlock, region: DiffRegion, scope: PaneScope, opts: { fetching?: boolean } = {},
): HTMLElement {
  const ref = _regionRef(region);
  const chip = _el("div", "gap-chip");
  const count = _regionCount(region);
  const icon = region.position === "top" ? "⬆" : region.position === "bottom" ? "⬇" : "⋯";
  const word = count === 1 ? "line" : "lines";
  const label = region.position === "top" ? `expand ${count} ${word} above`
              : region.position === "bottom" ? `expand ${count} ${word} below`
              : `expand ${count} hidden ${word}`;
  const labelEl = _el("span", "gap-label", label);
  chip.appendChild(_el("span", "gap-icon", icon));
  chip.appendChild(labelEl);
  // A failure takes the reveal back. One the reviewer asked for is said
  // on the chip; one a paint attempted for a recorded region leaves a
  // plain chip — the reviewer did not click, so nothing is owed a reply.
  const fail = (e: unknown, asked: boolean): void => {
    scope.ledger.unreveal(f.id, ref);
    chip.classList.remove("loading");
    if (!asked) { labelEl.textContent = label; return; }
    chip.classList.add("failed");
    const why = e instanceof Error ? e.message : String(e);
    labelEl.textContent = `${label} — could not load: ${why} (click to retry)`;
  };
  const expand = (text: FileText, asked: boolean): void => {
    if (!chip.isConnected) return;
    let expansion: HTMLElement;
    try {
      expansion = _renderRegionExpansion(f, region, text, scope);
    } catch (e) {
      fail(e, asked);
      return;
    }
    chip.replaceWith(expansion);
    _refreshFileFolds(expansion, f);
  };
  const fetchThenExpand = (asked: boolean): void => {
    chip.classList.remove("failed");
    chip.classList.add("loading");
    labelEl.textContent = `${label} — loading…`;
    FileTextCache.load(f).then((text) => expand(text, asked), (e) => fail(e, asked));
  };
  chip.addEventListener("click", () => {
    if (chip.classList.contains("loading")) return;
    scope.ledger.reveal(f.id, ref);
    const cached = FileTextCache.cached(f.id);
    if (cached) { expand(cached, true); return; }
    fetchThenExpand(true);
  });
  if (opts.fetching) fetchThenExpand(false);
  return chip;
}

function _renderRegionExpansion(
  f: FileBlock, region: DiffRegion, text: FileText, scope: PaneScope,
): HTMLElement {
  const { rows, marks } = _regionRows(f, region, text);
  const container = _el("div", "gap-expansion");
  const collapse = _el("button", "gap-collapse", "× collapse");
  collapse.title = "Hide these lines again";
  collapse.addEventListener("click", () => {
    scope.ledger.unreveal(f.id, _regionRef(region));
    const chip = _renderRegionChip(f, region, scope);
    container.replaceWith(chip);
    _refreshFileFolds(chip, f);
  });
  container.appendChild(collapse);
  const { diff, oldEls, newEls } = _renderDiffRows(f, rows, marks);
  // The file-level fold walker (folds.ts) recovers the row stream + DOM
  // elements from the container.
  FileRows.record(container, { rows, oldEls, newEls });
  container.appendChild(diff);
  return container;
}

/** Render a diff-row stream into a `.diff` grid, pairing old/new rows.
 *  The single primitive behind both hunk bodies and region expansions —
 *  what differs between them is only the surrounding chrome. */
function _renderDiffRows(
  f: FileBlock, rows: RowBlock[], marks: (_RowMarks | undefined)[],
): { diff: HTMLElement; oldEls: HTMLElement[]; newEls: HTMLElement[] } {
  const diff = _el("div", "diff");
  const live = _liveSide(rows);
  if (live) diff.classList.add(`diff-only-${live}`);
  const halfOld = _el("div", "half half-old");
  const halfNew = _el("div", "half half-new");
  diff.appendChild(halfOld);
  diff.appendChild(halfNew);
  const oldEls: HTMLElement[] = [];
  const newEls: HTMLElement[] = [];
  for (let i = 0; i < rows.length; i++) {
    const pair = _renderRow(rows[i], f, marks[i]?.old, marks[i]?.new);
    (pair.old as { _scrPair?: HTMLElement })._scrPair = pair.new;
    (pair.new as { _scrPair?: HTMLElement })._scrPair = pair.old;
    halfOld.appendChild(pair.old);
    halfNew.appendChild(pair.new);
    oldEls.push(pair.old);
    newEls.push(pair.new);
  }
  return { diff, oldEls, newEls };
}

/** The side carrying every row of a stream, when the other side is empty
 *  for the stream's whole length — an added file's rows have no
 *  pre-image, a deleted file's no post-image. Null when the stream has
 *  content on both sides (or on neither), which is when both halves are
 *  worth their width.
 *
 *  Read off the rows rather than the file's role: the role speaks for the
 *  file, this speaks for the grid being built, and a region expansion is
 *  a stream of its own. */
function _liveSide(rows: RowBlock[]): "old" | "new" | null {
  let anyOld = false;
  let anyNew = false;
  for (const r of rows) {
    if (r.old_line !== null && r.old_line !== undefined) anyOld = true;
    if (r.new_line !== null && r.new_line !== undefined) anyNew = true;
    if (anyOld && anyNew) return null;
  }
  if (anyNew) return "new";
  if (anyOld) return "old";
  return null;
}

/** Re-run the file-level fold pass over the `.file` enclosing `el` —
 *  that pane's copy of the file, so a region expanded in the explainer's
 *  panel never re-folds the diff pane's. A no-op for a node a repaint
 *  has since detached. */
function _refreshFileFolds(el: HTMLElement, f: FileBlock): void {
  const fileEl = el.closest(".file") as HTMLElement | null;
  if (fileEl) attachFileFolds(fileEl, f);
}

// --- Hunk + diff body ---------------------------------------------------

function _renderHunk(h: HunkBlock, f: FileBlock, scope: PaneScope): HTMLElement {
  const div = _el("div", "hunk");
  div.dataset.id = h.id;
  const folded = _hunkFolded(scope, h);
  div.classList.toggle("folded", folded);
  div.appendChild(_renderHunkHeader(h, folded, f, scope));
  if (folded) {
    const manifest = _renderCommentManifest(_hunkThreads(h, f), (t) => _revealThread(f, t, scope));
    if (manifest) div.appendChild(manifest);
  } else {
    div.appendChild(_renderHunkDiff(h, f, scope));
    if (h.context) {
      const c = _el("div", "context-note");
      c.innerHTML = `<strong>context:</strong> ${_esc(h.context)}`;
      div.appendChild(c);
    }
    if (h.refs && h.refs.length) {
      div.appendChild(_renderRefs(h.refs));
    }
    // Spans attach to their rows when the code is shown: _attachSpans()
    // in _renderHunkDiff.
  }
  return div;
}

function _renderRefs(refs: Ref[]): HTMLElement {
  const div = _el("div", "refs");
  div.appendChild(_el("strong", null, "refs: "));
  for (const ref of refs) {
    div.appendChild(_buildRefLink(ref));
    if (ref.reason) div.appendChild(_el("span", "ref-reason", " " + ref.reason + " "));
  }
  return div;
}

function _buildRefLink(ref: Ref): HTMLElement {
  const pr = _data.pr || ({} as PRBlock);
  const sha = pr.head_sha || pr.base_sha || "HEAD";
  const a = document.createElement("a");
  a.className = "ref-link";
  a.href = pr.repo
    ? `https://github.com/${pr.repo}/blob/${sha}/${ref.path}#L${ref.line}`
    : "#";
  a.target = "_blank";
  a.rel = "noopener";
  a.textContent = `${ref.path}:${ref.line}`;
  a.title = ref.reason || "";
  return a;
}

function _renderHunkHeader(
  h: HunkBlock, folded: boolean, f: FileBlock, scope: PaneScope,
): HTMLElement {
  const hdr = _el("div", "hunk-header");
  hdr.appendChild(_chev(folded));
  hdr.appendChild(_el("span", "hunk-pos", h.header));
  let intent: HTMLElement;
  if (h.intent) {
    intent = _el("span", "hunk-intent", h.intent);
  } else if (_data.pending && !h._failed) {
    // Still streaming. Distinguish "queued, model hasn't looked yet"
    // (static, dim) from "running, model is working on it right now"
    // (pulse). State comes from the Progress module.
    const st = Progress.getHunkState(h.id);
    if (st === "running") {
      intent = _el("span", "hunk-intent pending", "analysing…");
    } else {
      intent = _el("span", "hunk-intent queued", "queued");
    }
  } else {
    intent = _el("span", "hunk-intent empty", "(no intent — may need re-run)");
  }
  hdr.appendChild(intent);
  const meta = _el("span", "hunk-meta");
  for (const sm of h.smells || []) meta.appendChild(_smellPill(sm, {
    smellId: `${h.id}:smell:${sm.tag}`,
    file: f.path, side: "new", line: h.new_start,
  }));
  if (h.context) {
    const icon = _el("span", "context-icon", "ⓘ");
    icon.title = h.context;
    meta.appendChild(icon);
  }
  const stars = _confidenceStars(h.confidence);
  if (stars) meta.appendChild(stars);
  hdr.appendChild(meta);
  hdr.addEventListener("click", (e) => {
    e.stopPropagation();
    _toggleFold(scope, h.id, _hunkBaseline(scope, h));
  });
  return hdr;
}

// --- The label tree: what a collapsed fold shows ----------------------------
//
// The labels on the rows a fold hid (ADR 0008: folding a region shows its
// label; hidden content is a manifest): every definition touched within
// them (a `FileBlock.fold_regions` entry with a name whose range holds a
// changed row), every annotation span with a row in them, and every
// reviewer comment thread on one of them, nested by containment over row
// indices and rendered as labelled rows. Row indices are the one
// coordinate all three share: a deleted definition has only pre-image
// lines, a span only post-image ones, a thread one line on one side.
// Nothing is synthesised for rows with none.

type LabelNode =
  | { kind: "definition"; region: FoldRegion; first: number; last: number; children: LabelNode[] }
  | { kind: "span"; span: AnnotationSpan; first: number; last: number; children: LabelNode[] }
  | { kind: "comment"; thread: ThreadSummary; first: number; last: number; children: LabelNode[] };

// Siblings of one extent, in order: the definition, the spans over it,
// the threads on it.
const _LABEL_KIND_ORDER: Record<LabelNode["kind"], number> = { definition: 0, span: 1, comment: 2 };

/** Whether `row` is the line a thread sits on, on the thread's side. */
function _rowCarries(row: RowBlock, thread: ThreadSummary): boolean {
  return thread.side === "new" ? row.new_line === thread.line : row.old_line === thread.line;
}

/** What the tree is being built for: the fold's chevron row, which stays
 *  visible above the rows it labels. A definition covering that row
 *  encloses the fold rather than sitting inside it; a span covering it
 *  has its bar and text on screen already. Neither is a hidden
 *  label. */
interface LabelScope {
  visibleRow: RowBlock;
}

/** Row-index extent, inclusive, of the rows `hit` selects; null when none. */
function _rowExtent(rows: RowBlock[], hit: (r: RowBlock) => boolean): { first: number; last: number } | null {
  let first = -1;
  let last = -1;
  for (let i = 0; i < rows.length; i++) {
    if (!hit(rows[i])) continue;
    if (first < 0) first = i;
    last = i;
  }
  return first < 0 ? null : { first, last };
}

/** The definitions touched within `rows`: named regions holding one of
 *  the changed rows. A region reached only by context rows is the
 *  neighbour the diff brushed past, not something the diff changed. */
function _touchedDefinitions(f: FileBlock, rows: RowBlock[], scope: LabelScope): LabelNode[] {
  const out: LabelNode[] = [];
  for (const region of f.fold_regions || []) {
    if (region.qualified_name === null) continue;
    if (Folds.rowInRegion(scope.visibleRow, region)) continue;
    if (!rows.some((r) => r.kind !== "ctx" && Folds.rowInRegion(r, region))) continue;
    const extent = _rowExtent(rows, (r) => Folds.rowInRegion(r, region));
    if (extent === null) continue;
    out.push({ kind: "definition", region, ...extent, children: [] });
  }
  return out;
}

/** Nest definitions, spans and threads by containment. Sorted outermost
 *  first — `(first, -last)`, then definition, span, comment for one
 *  extent — so a node is a child of the nearest open node that still
 *  covers it. A span covers nothing of exactly its extent: two spans of
 *  one extent are siblings (two notes on one line are two observations),
 *  and so are a one-line span and the thread on its line; a thread is a
 *  leaf. A span is drawn from whichever hunk carries it; one with no row
 *  here is simply elsewhere, and one still covering the visible line has
 *  its bar and text on screen already. A span whose intent the reviewer
 *  promoted is replaced by the comment, as its ticket is in the gutter.
 *  A thread is listed when its row is among the hidden ones; one on the
 *  chevron row hangs off a row still on screen. */
function _labelTree(f: FileBlock, rows: RowBlock[], scope: LabelScope): LabelNode[] {
  const nodes: LabelNode[] = _touchedDefinitions(f, rows, scope);
  for (const h of f.hunks) {
    for (const span of h.spans || []) {
      const shown = scope.visibleRow.new_line;
      if (shown != null && span.start <= shown && shown <= span.end) continue;
      if (_spanPromoted(span, h.id)) continue;
      const extent = _rowExtent(rows, (r) => r.new_line != null && span.start <= r.new_line && r.new_line <= span.end);
      if (extent === null) continue;
      nodes.push({ kind: "span", span, ...extent, children: [] });
    }
  }
  for (const thread of Comments.threadsFor(f.path)) {
    const extent = _rowExtent(rows, (r) => _rowCarries(r, thread));
    if (extent === null) continue;
    nodes.push({ kind: "comment", thread, ...extent, children: [] });
  }
  nodes.sort((a, b) => a.first - b.first || b.last - a.last
    || _LABEL_KIND_ORDER[a.kind] - _LABEL_KIND_ORDER[b.kind]);
  const roots: LabelNode[] = [];
  const open: LabelNode[] = [];
  for (const node of nodes) {
    while (open.length) {
      const top = open[open.length - 1];
      const same = top.first === node.first && top.last === node.last;
      const covers = top.kind !== "comment" && top.first <= node.first && node.last <= top.last
        && !(same && top.kind === "span");
      if (covers) break;
      open.pop();
    }
    const parent = open.length ? open[open.length - 1] : null;
    (parent ? parent.children : roots).push(node);
    open.push(node);
  }
  return roots;
}

/** The text a folded definition shows beside its name: the fold-summary
 *  pass's summary, else its opener line when the rows carry it. A
 *  definition whose opener the diff never reached shows its name alone;
 *  no row is fetched for a label. */
function _definitionText(region: FoldRegion, rows: RowBlock[]): string {
  if (region.summary) return region.summary;
  const opener = rows.find((r) => r.new_line != null && r.new_line === region.right_start)
    || rows.find((r) => r.old_line != null && r.old_line === region.left_start);
  if (!opener) return "";
  return (opener.new_line != null ? opener.new_text : opener.old_text).trim();
}

/** A label row was clicked, asking for the lines it paraphrases. */
type LabelPick = (node: LabelNode) => void;

function _renderLabelTree(f: FileBlock, rows: RowBlock[], scope: LabelScope, pick: LabelPick): HTMLElement | null {
  const nodes = _labelTree(f, rows, scope);
  if (!nodes.length) return null;
  const tree = _el("div", "label-tree");
  for (const node of nodes) tree.appendChild(_renderLabelNode(node, f, rows, pick));
  return tree;
}

/** One labelled row, its children indented beneath. */
function _renderLabelNode(node: LabelNode, f: FileBlock, rows: RowBlock[], pick: LabelPick): HTMLElement {
  if (node.kind === "comment") return _renderCommentLabel(node.thread, () => pick(node));
  const row = _el("div", `label-row label-${node.kind}`);
  row.appendChild(_chev(true));
  if (node.kind === "definition") {
    const { region } = node;
    row.dataset.def = region.qualified_name || "";
    const kind = region.kind ? `${region.kind} ` : "";
    row.appendChild(_el("span", "label-def", `${kind}${region.qualified_name}`));
    const text = _definitionText(region, rows);
    row.appendChild(_el("span", text ? "label-text" : "label-text empty", text));
  } else {
    const s = node.span;
    row.dataset.id = s.id;
    row.appendChild(_el("span", "label-range", s.start === s.end ? `+${s.start}` : `+${s.start}..+${s.end}`));
    row.appendChild(_el("span", s.intent ? "label-text" : "label-text empty", s.intent || "(no intent)"));
    for (const sm of s.smells || []) row.appendChild(_smellPill(sm, {
      smellId: `${s.id}:smell:${sm.tag}`, file: f.path, side: "new", line: s.start,
    }));
  }
  row.addEventListener("click", (e) => {
    e.stopPropagation();
    pick(node);
  });
  if (!node.children.length) return row;
  const wrap = _el("div", "label-node");
  wrap.appendChild(row);
  const children = _el("div", "label-children");
  for (const child of node.children) children.appendChild(_renderLabelNode(child, f, rows, pick));
  wrap.appendChild(children);
  return wrap;
}

/** A thread's label row — the one form a hidden thread takes, in a
 *  fold's label tree and in the manifest under a collapsed hunk or file:
 *  its line on its side, its state as the sidebar's dot draws it (filled
 *  while open, hollow once resolved — never colour alone), the root's
 *  first line cut with an ellipsis. `data-thread-id` is the rendered
 *  thread row's. */
function _renderCommentLabel(thread: ThreadSummary, pick: () => void): HTMLElement {
  const row = _el("div", "label-row label-comment");
  row.dataset.threadId = thread.id;
  row.appendChild(_chev(true));
  row.appendChild(_el("span", "label-range", `${thread.side === "new" ? "+" : "-"}${thread.line}`));
  const dot = _el("span", `thread-dot ${thread.resolved ? "all-resolved" : "has-unresolved"}`);
  dot.title = thread.resolved ? "resolved thread" : "unresolved thread";
  row.appendChild(dot);
  row.appendChild(_el("span", thread.text ? "label-text" : "label-text empty", thread.text || "(empty comment)"));
  row.title = thread.text;
  row.addEventListener("click", (e) => {
    e.stopPropagation();
    pick();
  });
  return row;
}

/** Where a thread is to be found within `pane`: its rendered row when
 *  that is on screen, else the label standing in for it (a collapsed
 *  definition's tree lists it), else null. */
function _threadTarget(pane: ParentNode, thread: ThreadSummary): HTMLElement | null {
  const sel = `[data-thread-id="${_cssEscape(thread.id)}"]`;
  const row = pane.querySelector<HTMLElement>(`.row-annotation${sel}`);
  if (row && row.style.display !== "none") return row;
  return pane.querySelector<HTMLElement>(`.label-comment${sel}`);
}

// --- The manifest under a collapsed hunk or file ---------------------------
//
// The `files` and `hunks` rungs are one-line summaries and name no span
// or definition (ADR 0008). The reviewer's threads are the exception:
// a collapsed hunk lists the threads on its rows, a collapsed file every
// thread on the file, each as the label row the tree uses. Nothing is
// rendered when there are none.

/** The threads on a hunk's rows, either side, in row order. */
function _hunkThreads(h: HunkBlock, f: FileBlock): ThreadSummary[] {
  const rows = h.rows || [];
  const placed: { thread: ThreadSummary; idx: number }[] = [];
  for (const thread of Comments.threadsFor(f.path)) {
    const idx = rows.findIndex((r) => _rowCarries(r, thread));
    if (idx >= 0) placed.push({ thread, idx });
  }
  return placed.sort((a, b) => a.idx - b.idx).map((p) => p.thread);
}

function _renderCommentManifest(
  threads: ThreadSummary[], pick: (thread: ThreadSummary) => void,
): HTMLElement | null {
  if (!threads.length) return null;
  const box = _el("div", "comment-manifest");
  for (const thread of threads) box.appendChild(_renderCommentLabel(thread, () => pick(thread)));
  return box;
}

/** A manifest row was clicked: open the file and the hunk carrying the
 *  thread's line in this pane, repaint, and bring the thread into view —
 *  its row, or the label a still-collapsed definition lists it under. A
 *  thread on a line no hunk carries opens the file alone. */
function _revealThread(f: FileBlock, thread: ThreadSummary, scope: PaneScope): void {
  scope.overrides[f.id] = false;
  const hunk = f.hunks.find((h) => (h.rows || []).some((r) => _rowCarries(r, thread)));
  if (hunk) scope.overrides[hunk.id] = false;
  scope.repaint();
  // One pane holds `.file` nodes at a time: the panel's in overview mode,
  // the diff's otherwise.
  const fileEl = document.querySelector<HTMLElement>(`.file[data-id="${_cssEscape(f.id)}"]`);
  const target = fileEl && _threadTarget(fileEl, thread);
  if (target) target.scrollIntoView({ block: "nearest" });
}

/** A thread's label row for a surface outside the diff — the Submit
 *  chooser lists what it would publish this way — with the reveal that
 *  opens the file and hunk carrying the thread and scrolls to it.
 *  `thread.text` is whatever the caller wants read (a reply's own first
 *  line), `thread.id` the rendered thread row to find. */
function renderCommentLabel(file: string, thread: ThreadSummary): HTMLElement {
  return _renderCommentLabel(thread, () => revealThread(file, thread));
}

function revealThread(file: string, thread: ThreadSummary): void {
  const f = _data.files.find((x) => x.path === file);
  if (!f) return;
  _revealThread(f, thread, _state.mode === "overview" ? _panelScope : _diffScope());
}

/** Rebuild what the comment store feeds, in place: the manifests under
 *  collapsed hunk and file headers, and every fold box's label tree
 *  (re-attaching the fold chrome rebuilds them in the state the rows are
 *  in). Boot wires this to the store's `onChange`: comments arrive after
 *  the first paint and change on every save, delete and promotion, and
 *  a full render for that would drop the reader's place. */
function refreshCommentManifests(): void {
  if (!_initialised) return;
  const scope = _state.mode === "overview" ? _panelScope : _diffScope();
  for (const fileEl of document.querySelectorAll<HTMLElement>(".file[data-id]")) {
    const f = _data.files.find((x) => x.id === fileEl.dataset.id);
    if (!f) throw new Error(`no file ${fileEl.dataset.id} in the data`);
    const folded = fileEl.classList.contains("folded");
    _replaceManifest(fileEl, ".file-header", folded
      ? _renderCommentManifest(Comments.threadsFor(f.path), (t) => _revealThread(f, t, scope)) : null);
    if (folded) continue;
    for (const hunkEl of fileEl.querySelectorAll<HTMLElement>(".hunk[data-id]")) {
      const h = f.hunks.find((x) => x.id === hunkEl.dataset.id);
      if (!h) throw new Error(`no hunk ${hunkEl.dataset.id} in ${f.id}`);
      _replaceManifest(hunkEl, ".hunk-header", hunkEl.classList.contains("folded")
        ? _renderCommentManifest(_hunkThreads(h, f), (t) => _revealThread(f, t, scope)) : null);
    }
    attachFileFolds(fileEl, f);
  }
}

/** Put `fresh` (or nothing) where `el`'s manifest goes: right after its
 *  header, replacing the one there. */
function _replaceManifest(el: HTMLElement, headerSelector: string, fresh: HTMLElement | null): void {
  el.querySelector(":scope > .comment-manifest")?.remove();
  if (!fresh) return;
  const header = el.querySelector(`:scope > ${headerSelector}`);
  if (!header) throw new Error(`${el.dataset.id}: no ${headerSelector}`);
  header.after(fresh);
}

// --- A collapsed fold's labels ---------------------------------------------

/** The labels a collapsed region shows (the `FoldLabels` folds.ts asks
 *  for): the tree over the rows the fold hid. Clicking one opens the fold
 *  and lands on what it names — a span's text, a thread's row, a
 *  definition's first row — found within this pane's copy of the file,
 *  so the explainer panel never scrolls the diff pane. */
function _foldLabels(f: FileBlock): FoldLabels {
  return (headerRow, bodyRows, open) => {
    const scope: LabelScope = { visibleRow: headerRow };
    let tree: HTMLElement | null = null;
    const pick: LabelPick = (node) => {
      open();
      const pane = tree?.closest(".file") ?? document;
      const rowOf = (side: "old" | "new"): HTMLElement =>
        side === "new" ? bodyRows[node.first].newEl : bodyRows[node.first].oldEl;
      let target: HTMLElement | null;
      if (node.kind === "span") {
        target = pane.querySelector<HTMLElement>(`.span-text[data-span-id="${_cssEscape(node.span.id)}"]`);
      } else if (node.kind === "comment") {
        target = _threadTarget(pane, node.thread) ?? rowOf(node.thread.side);
      } else {
        target = rowOf(bodyRows[node.first].newEl.children[1].classList.contains("empty") ? "old" : "new");
      }
      if (target) target.scrollIntoView({ block: "nearest" });
    };
    tree = _renderLabelTree(f, bodyRows, scope, pick);
    return tree;
  };
}

/** Attach the fold chrome to one pane's copy of `f`, with the labels a
 *  collapsed region shows and the pane's record of the file's folds.
 *  boot.ts calls this when a summary lands from another tab. */
function attachFileFolds(fileEl: HTMLElement, f: FileBlock): void {
  const ledger = _ledgerOf(fileEl);
  Folds.attachFileFolds(fileEl, f, _foldLabels(f), {
    isFolded: (key) => ledger.isFolded(f.id, key),
    setFolded: (key, folded) => ledger.setFolded(f.id, key, folded),
  });
}

function _renderHunkDiff(h: HunkBlock, file: FileBlock, scope: PaneScope): HTMLElement {
  const cached = scope.cache?.[h.id];
  if (cached) return cached;
  const rows = h.rows || [];
  const marks = _blockMarks(rows);
  const { diff, oldEls, newEls } = _renderDiffRows(file, rows, marks);
  _attachSpans(newEls, rows, h.spans || [], h.id, file.path);
  // Record this hunk's rows so folds.ts can build a unified row stream
  // across the hunk and adjacent expanded context.
  FileRows.record(diff, { rows, oldEls, newEls });
  if (scope.cache) scope.cache[h.id] = diff;
  return diff;
}

// --- Spans on visible code: the span gutter at the right edge --------------
//
// The right half's grid has four columns — line number, code, bars, text —
// the last two sticky to the half's right edge so they read as a fixed
// strip at the diff's right edge while the code scrolls beneath. Every row
// carries an empty bars and text cell for the gutter's background. A span
// is one grid item over its visible rows (`.span-text`, the block), in the
// text column: it holds a widget with the span's edge — its bar down the
// span's own bars column (one column nearer the code per level of nesting;
// a dot for a span of one line) — and its body. Nothing of a span lives in
// the code column, and no row is ever sized by a block: the widget is
// absolute over the block.
//
// At rest the body is a ticket: one row tall, on the span's first row —
// a chevron, the intent's opening words cut with an ellipsis, a dot per
// smell. A ticket never wraps and never takes more than a row, so the only
// placement question is two spans starting on one row: a ticket whose row
// is taken goes to the next free row of its span (`--chain`, the offset
// down from the block's top; `.chained`), and stacks under the last when
// none is free. The pass (`_layoutSpanTexts`) runs whenever the half's
// rows change (an annotation inserted, a fold hiding rows) or its size
// does; it measures once, writes once, and discards the mutation records
// its own writes queue. A block whose first row is hidden is headless —
// the fold's label tree carries its text — and its bar alone marks the
// rows still on screen; a folded gutter makes every block headless.
//
// The ticket is read by opening it: hovering a block (its body or its
// bar) unfolds the ticket in place into the card — the intent whole, the
// smell pills, `+ comment` — over whatever gutter content is below it,
// never moving a row, and its bar becomes a brace projecting over the
// edge of the code it covers, with a stem back to the card. The card stays
// in the grid, absolute in its block, so it scrolls with the rows and
// nothing keeps it up to date; what that costs is that the half — a
// scroll container — is its bound: a card that would run past the hunk's
// last row unfolds upward instead when there is more room above, and is
// capped to the room, scrolling inside, in a hunk too short either way.
// A click pins the open state — one pin at a time; pinning a block
// releases the one pinned before — and a second click unpins. Hovered
// draws above pinned, pinned above the rest.

/** A span placed on a hunk's rows: its row extent and nesting depth. */
interface PlacedSpan {
  span: AnnotationSpan;
  first: number;
  last: number;
  depth: number;
}

/** A span's block: the span and its hunk (what the pass asks the comment
 *  store about), the grid item, the widget that lifts, the edge, the
 *  body, the code rows the span covers; the offset the last pass placed
 *  its ticket at under the block's top; and its state — whether the
 *  pointer is on it, whether a click pinned it, and whether the widget is
 *  lifted now (the two's disjunction, applied). */
interface SpanTextBlock {
  span: AnnotationSpan;
  hunkId: string;
  el: HTMLElement;
  widget: HTMLElement;
  edge: HTMLElement;
  body: HTMLElement;
  rows: HTMLElement[];
  chain: number;
  hover: boolean;
  pinned: boolean;
  lifted: boolean;
}

/** A right half's gutter state: its blocks, and the observer whose
 *  records the pass discards. */
interface SpanGutter {
  blocks: SpanTextBlock[];
  observer: MutationObserver | null;
}

/** How far an open block's brace projects over the code, past the bars
 *  column's edge — within the code cell's padding, so it covers no text. */
const _BRACE_PROJECTION_PX = 3;
/** The brace's width: its arms' reach from spine to tip. */
const _BRACE_W = 8;

/** Gutter state per right half. */
const _SPAN_GUTTERS = new WeakMap<HTMLElement, SpanGutter>();

/** The gutter's fixed text width. Held constant so the code halves give
 *  up a predictable amount. Measured in the half's `ch` (12.5px mono):
 *  ~30 characters per line at the text's own 11px, so a typical intent
 *  is two or three lines and fits a span of that many rows. */
const _SPAN_TEXT_WIDTH = "26ch";
/** One bar column per level of nesting, plus a margin. */
const _SPAN_BAR_COLUMN_PX = 6;

/** Spans on visible code — the one owner of the form a span takes when
 *  its rows are on screen: a block over its rows holding its edge (a bar
 *  over the rows, or a dot for a span of one line) and its body. A span
 *  whose rows are not in the hunk is warned about and left out. Every
 *  span gets its block whole; that the reviewer has turned one into a
 *  comment is the placement pass's to read, since the comment can be
 *  deleted and the span must come back. The blocks are placed by row, so
 *  they survive the hunk's `.diff` being reused across repaints and rows
 *  arriving above or below it from a chip. */
function _attachSpans(
  rowElsNew: HTMLElement[], rows: RowBlock[], spans: AnnotationSpan[],
  hunkId: string, filePath: string,
): void {
  if (!spans.length || !rows.length) return;
  const placed = _placeSpans(rows, spans, hunkId);
  if (!placed.length) return;
  const half = rowElsNew[0].parentElement;
  if (!half) throw new Error(`${hunkId}: rows are not in a half`);
  const blocks: SpanTextBlock[] = [];
  for (const ps of placed) {
    const el = _el("div", "span-text");
    el.dataset.spanId = ps.span.id;
    // The depth is the edge's bars column.
    el.style.setProperty("--depth", String(ps.depth));
    if (ps.first === ps.last) el.classList.add("dot");
    const widget = _el("div", "span-widget");
    const edge = _spanEdge(ps.span);
    widget.appendChild(edge);
    const body = _spanText(ps.span, filePath);
    widget.appendChild(body);
    el.appendChild(widget);
    half.appendChild(el);
    blocks.push({
      span: ps.span, hunkId, el, widget, edge, body, rows: rowElsNew.slice(ps.first, ps.last + 1),
      chain: 0, hover: false, pinned: false, lifted: false,
    });
  }
  if (!blocks.length) return;
  const gutter: SpanGutter = { blocks, observer: null };
  _SPAN_GUTTERS.set(half, gutter);
  _observeHalf(half, gutter);
  _layoutSpanTexts(half);
}

/** Row extents and nesting for a hunk's spans, outermost first (first
 *  row ascending, then the longer span first). Depth counts enclosing
 *  multi-line spans (a single-line span takes no bar column). Two spans
 *  over one range nest, so both bars show. */
function _placeSpans(rows: RowBlock[], spans: AnnotationSpan[], hunkId: string): PlacedSpan[] {
  const out: PlacedSpan[] = [];
  for (const span of spans) {
    const extent = _rowExtent(rows, (r) => r.new_line != null && span.start <= r.new_line && r.new_line <= span.end);
    if (extent === null) {
      console.warn(`${hunkId}: span ${span.id} covers no row of the hunk; not shown`);
      continue;
    }
    out.push({ span, ...extent, depth: 0 });
  }
  out.sort((a, b) => a.first - b.first || b.last - a.last);
  const open: PlacedSpan[] = [];
  for (const ps of out) {
    while (open.length && !(open[open.length - 1].first <= ps.first && ps.last <= open[open.length - 1].last)) open.pop();
    ps.depth = open.length;
    if (ps.span.start !== ps.span.end) open.push(ps);
  }
  return out;
}

/** The gutter columns a file's spans need (its deepest bar plus one) and
 *  the text width, as CSS variables on the file body — one gutter for the
 *  whole file, so every row of every hunk and disclosed region in it pays
 *  the same and the halves split it evenly. A file with no span has none. */
function _setGutterWidths(body: HTMLElement, f: FileBlock): void {
  let cols = 0;
  for (const h of f.hunks) {
    for (const ps of _placeSpans(h.rows || [], h.spans || [], h.id)) cols = Math.max(cols, ps.depth + 1);
  }
  body.style.setProperty("--span-bars-w", cols ? `${cols * _SPAN_BAR_COLUMN_PX + 4}px` : "0px");
  body.style.setProperty("--span-text-w", cols ? _SPAN_TEXT_WIDTH : "0px");
}

// --- The gutter fold ---------------------------------------------------------

/** The stored preference; expanded when nothing (or nothing this code
 *  wrote) is stored. */
function _readGutterFold(): boolean {
  return Prefs.get(_GUTTER_FOLD_KEY) === "collapsed";
}

/** Fold or unfold the gutter everywhere it is on screen. The class on
 *  the document is what the stylesheet zeroes the text column by, in the
 *  diff pane and the explainer's panel alike; the placement pass is then
 *  re-run on every half that has one, so a collapse hides the blocks
 *  and an expand places them again. */
function _applyGutterFold(collapsed: boolean): void {
  _gutterCollapsed = collapsed;
  document.documentElement.classList.toggle("gutter-collapsed", collapsed);
  for (const half of document.querySelectorAll<HTMLElement>(".half-new[data-span-observed]")) _layoutSpanTexts(half);
  // The code columns moved; the comment arrows point at characters in them.
  Annotations.reflowAll();
}

function _setGutterFold(collapsed: boolean): void {
  if (collapsed === _gutterCollapsed) return;
  _applyGutterFold(collapsed);
  Prefs.set(_GUTTER_FOLD_KEY, collapsed ? "collapsed" : "expanded");
}

/** The strip's own affordances, delegated from the document so one
 *  listener covers every pane: a click on a block's body pins or unpins
 *  its lift — the body, not its controls, whose clicks are their own; a
 *  click on a span's edge expands the gutter (if folded) and brings that
 *  span's text into view; a click on the strip's empty area — a gutter
 *  cell itself, not a block on it — toggles the fold. */
function _onGutterClick(e: MouseEvent): void {
  const target = e.target as HTMLElement | null;
  if (!target) return;
  const body = target.closest<HTMLElement>(".span-text-body[data-span-id]");
  if (body) {
    if (target.closest("button, .smell")) return;
    const block = _blockAt(body);
    if (!block) return;
    e.stopPropagation();
    _togglePin(block);
    return;
  }
  const line = target.closest<HTMLElement>(".span-edge-line");
  if (line) {
    e.stopPropagation();
    _setGutterFold(false);
    const body = line.closest(".span-text")?.querySelector<HTMLElement>(".span-text-body");
    if (body) body.scrollIntoView({ block: "nearest" });
    return;
  }
  if (target.classList.contains("cell-gutter-text") || target.classList.contains("cell-gutter-bars")) {
    e.stopPropagation();
    _setGutterFold(!_gutterCollapsed);
  }
}

/** What a gutter cell says on hover; the strip has no chrome of its own. */
const _GUTTER_CELL_TITLE = "Click to fold or unfold the span gutter (g)";

/** The edge beside a span's body: the line that is its bar (or dot) in
 *  the bars column, and — while the block is open — the brace the lift
 *  draws in. The line is the hover and click target that reaches a block
 *  whose body an open neighbour covers, and carries the span's rationale
 *  as its tooltip — what a folded gutter shows of it on hover; the native
 *  tooltip holds a 700-character intent whole. */
function _spanEdge(span: AnnotationSpan): HTMLElement {
  const edge = _el("div", "span-edge");
  edge.setAttribute("aria-hidden", "true");
  const line = _el("span", "span-edge-line");
  line.title = _spanTooltip(span);
  edge.appendChild(line);
  return edge;
}

function _spanTooltip(span: AnnotationSpan): string {
  const smells = (span.smells || []).map((sm) => sm.tag);
  const intent = span.intent || "(no intent)";
  return smells.length ? `${smells.join(" · ")}\n${intent}` : intent;
}

/** Whether the reviewer has already turned this span's intent into a
 *  comment: a local comment derived from its id, or — for a span of one
 *  line — from the `line_note` id a comment store written before spans
 *  recorded the same observation under. */
function _spanPromoted(span: AnnotationSpan, hunkId: string): boolean {
  if (Comments.isPromoted(span.id)) return true;
  return span.start === span.end && Comments.isPromoted(`${hunkId}:line_note:${span.start}`);
}

/** One span's body: the ticket line — a chevron, the intent (one line
 *  cut with an ellipsis at rest, whole when open), a dot per smell — and
 *  the pill row the open card adds under it: the smells as promotable
 *  pills and the affordance that promotes the intent. The stylesheet
 *  shows the dots at rest and the pills open. */
function _spanText(span: AnnotationSpan, filePath: string): HTMLElement {
  const el = _el("p", "span-text-body");
  el.dataset.spanId = span.id;
  const line = _el("span", "span-text-line");
  line.appendChild(_el("span", "span-text-chev", "\u25B8"));
  line.appendChild(_el("span", span.intent ? "span-text-intent" : "span-text-intent empty", span.intent || "(no intent)"));
  const dots = _el("span", "span-text-dots");
  for (const sm of span.smells || []) {
    const dot = _el("span", "span-text-dot");
    dot.title = sm.tag;
    dots.appendChild(dot);
  }
  line.appendChild(dots);
  el.appendChild(line);
  const pills = _el("span", "span-text-pills");
  for (const sm of span.smells || []) pills.appendChild(_smellPill(sm, {
    smellId: `${span.id}:smell:${sm.tag}`, file: filePath, side: "new", line: span.start,
  }));
  if (span.intent) pills.appendChild(_spanPromoteButton(span, filePath));
  el.appendChild(pills);
  return el;
}

/** The affordance that turns a span's intent into a reviewer comment on
 *  the span's first line, by the one-click path the smell pills use;
 *  the saved comment is `derived_from` the span's id, which is what
 *  hides the block from then on. */
function _spanPromoteButton(span: AnnotationSpan, filePath: string): HTMLElement {
  const btn = _el("button", "span-promote", "+ comment") as HTMLButtonElement;
  btn.type = "button";
  btn.title = `Add this intent as a comment on line ${span.start}`;
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    Comments.promote({
      derivedFrom: span.id, file: filePath, side: "new", line: span.start, body: span.intent,
    });
  });
  return btn;
}

/** Re-run the placement pass whenever the half's rows change or its
 *  size does. One pair of observers per half; the
 *  WeakMap entry outlives them. A row mutation runs the pass after the
 *  burst that caused it settles; a resize runs it on the next frame, so
 *  the pass's own writes never land inside the resize loop. */
function _observeHalf(half: HTMLElement, gutter: SpanGutter): void {
  if (half.dataset.spanObserved !== undefined) return;
  half.dataset.spanObserved = "";
  let queued = false;
  const schedule = (): void => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; _layoutSpanTexts(half); });
  };
  const mo = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === "childList" || (r.target as HTMLElement).classList?.contains("row")) { schedule(); return; }
    }
  });
  mo.observe(half, { childList: true, attributes: true, attributeFilter: ["style"], subtree: true });
  gutter.observer = mo;
  if (typeof ResizeObserver !== "undefined") {
    let frame = false;
    const ro = new ResizeObserver(() => {
      if (frame) return;
      frame = true;
      requestAnimationFrame(() => { frame = false; _layoutSpanTexts(half); });
    });
    ro.observe(half);
  }
}

/** Place a half's blocks: give every visible row its grid row, put each
 *  block over its span's visible rows (none on screen: hidden) with its
 *  body shown when the gutter is unfolded, the span's first row is on
 *  screen and the span is not a comment (headless otherwise — the fold's
 *  label tree carries the text, or the comment stands in its place; a
 *  promoted span of one line has nothing left to show and hides whole),
 *  then give every shown ticket a row: its span's first, or the next free
 *  row of its span when that one is taken, stacking under the last when
 *  none is. Promotion is read here, on every pass, because a comment's
 *  rows arriving or leaving is what runs the pass: the ticket goes when
 *  the comment is made and comes back when it is deleted. No row is sized
 *  by any of it. The writes happen before and after a single measurement;
 *  the mutation records they queue are discarded, so the pass does not
 *  re-run itself. */
function _layoutSpanTexts(half: HTMLElement): void {
  const gutter = _SPAN_GUTTERS.get(half);
  if (!gutter) return;
  // A block removed from the half places nothing from then on. Not
  // `isConnected`: the first pass runs before the hunk's `.diff` is in
  // the document.
  gutter.blocks = gutter.blocks.filter((block) => block.el.parentElement === half);
  const track = new Map<Element, number>();
  const visible: HTMLElement[] = [];
  let n = 0;
  for (const child of Array.from(half.children) as HTMLElement[]) {
    if (!child.classList.contains("row")) continue;
    if (child.style.display === "none") { child.style.gridRow = ""; continue; }
    n++;
    child.style.gridRow = String(n);
    track.set(child, n);
    visible.push(child);
  }
  const shown: SpanTextBlock[] = [];
  const startOf = new Map<SpanTextBlock, HTMLElement>();
  for (const block of gutter.blocks) {
    const rows = block.rows.filter((r) => track.has(r));
    const promoted = _spanPromoted(block.span, block.hunkId);
    if (!rows.length || (promoted && block.rows.length === 1)) {
      _dropLift(block);
      block.el.style.display = "none";
      block.el.style.removeProperty("--chain");
      continue;
    }
    block.el.style.display = "";
    block.el.style.gridRow = `${track.get(rows[0])} / ${track.get(rows[rows.length - 1])! + 1}`;
    const headed = !promoted && !_gutterCollapsed && rows[0] === block.rows[0];
    block.el.classList.toggle("headless", !headed);
    if (!headed) {
      _dropLift(block);
      block.el.style.removeProperty("--chain");
      continue;
    }
    shown.push(block);
    startOf.set(block, rows[0]);
  }
  if (!shown.length) {
    gutter.observer?.takeRecords();
    return;
  }
  // The one measurement.
  const rects = new Map<HTMLElement, DOMRect>();
  for (const row of visible) rects.set(row, row.getBoundingClientRect());
  // Tickets take rows in start order. A block's ticket goes on its start
  // row; taken, on the first free row of its span that is no other
  // block's start (that block has the better claim, whenever it comes),
  // else stacked under its last row — one ticket height per block already
  // stacked there.
  shown.sort((a, b) => track.get(startOf.get(a)!)! - track.get(startOf.get(b)!)!);
  const starts = new Set(shown.map((b) => track.get(startOf.get(b)!)!));
  const taken = new Map<number, number>();
  for (const block of shown) {
    const start = startOf.get(block)!;
    const own = block.rows.filter((r) => track.has(r));
    const row = own.find((r) => !taken.has(track.get(r)!) && (r === start || !starts.has(track.get(r)!)))
      ?? own[own.length - 1];
    const stacked = taken.get(track.get(row)!) ?? 0;
    taken.set(track.get(row)!, stacked + 1);
    const rowRect = rects.get(row)!;
    _placeTicket(block, rowRect.top - rects.get(start)!.top + stacked * rowRect.height);
  }
  gutter.observer?.takeRecords();
}

/** Set a ticket's offset under its block's top: on the block's own first
 *  row it is none (and the ticket unchained). An open card is fitted and
 *  its brace drawn again, since its rows may have moved. */
function _placeTicket(block: SpanTextBlock, offset: number): void {
  block.chain = offset;
  block.el.classList.toggle("chained", offset > 0);
  if (offset > 0) block.el.style.setProperty("--chain", `${offset}px`);
  else block.el.style.removeProperty("--chain");
  if (block.lifted) {
    _fitCard(block);
    _drawBrace(block);
  }
}

// --- The lift ----------------------------------------------------------------

/** The one pinned block, if any. */
let _PINNED: SpanTextBlock | null = null;
/** The block under the pointer, if it is on a block's body or edge. */
let _hoveredBlock: SpanTextBlock | null = null;
/** The gap an open card keeps from the half's edge. */
const _CARD_MARGIN_PX = 4;
/** The least room a card opens downward into before it turns upward
 *  instead: three lines of its text and the padding round them. */
const _CARD_MIN_PX = 52;

/** Apply a block's state. A headless block has nothing to open; its edge
 *  still takes the pointer, to no effect. Opening (`.lifted`, on the
 *  block) has the stylesheet unfold the ticket into the card in place,
 *  fits the card to the half, and draws the brace; closing takes the
 *  brace down. The card never leaves the grid — it is absolute in its
 *  block, so it scrolls with the rows and needs no keeping-up. The classes
 *  on the block carry the z-order — a hovered block above a pinned one, a
 *  pinned one above the rest — and the pinned state, which the brace
 *  takes its full colour from. */
function _applyLift(block: SpanTextBlock): void {
  const liftable = !block.el.classList.contains("headless");
  const lifted = liftable && (block.hover || block.pinned);
  block.el.classList.toggle("hover-lifted", liftable && block.hover);
  block.el.classList.toggle("pinned", liftable && block.pinned);
  if (lifted === block.lifted) return;
  block.lifted = lifted;
  if (lifted) {
    // The class first: the card's height, which the fit reads and the
    // brace's stem is drawn to, is the open body's.
    block.el.classList.add("lifted");
    _fitCard(block);
    _drawBrace(block);
  } else {
    block.el.classList.remove("lifted", "flipped");
    block.body.style.maxHeight = "";
    block.edge.querySelector(".span-brace")?.remove();
  }
}

/** Keep an open card inside its half. The half is a scroll container:
 *  a card running past the hunk's last row would be cut there and give
 *  the half a scrollbar. The card unfolds downward from its ticket, so
 *  its first line stays where the ticket's was; past the room it is
 *  capped to it and scrolls inside. Only when the room below is too
 *  little to read (`_CARD_MIN_PX`) and there is more above does it unfold
 *  upward instead (`.flipped`: its bottom stays on the ticket's), capped
 *  the same way. */
function _fitCard(block: SpanTextBlock): void {
  const half = block.el.parentElement!;
  const halfRect = half.getBoundingClientRect();
  block.el.classList.remove("flipped");
  block.body.style.maxHeight = "";
  const ticket = block.el.getBoundingClientRect().top + block.chain;
  const natural = block.body.getBoundingClientRect().height;
  const below = halfRect.bottom - ticket - _CARD_MARGIN_PX;
  const above = ticket + _rowHeight(block) - halfRect.top - _CARD_MARGIN_PX;
  if (natural <= below) return;
  const flip = below < _CARD_MIN_PX && above > below;
  if (flip) block.el.classList.add("flipped");
  const room = flip ? above : below;
  if (natural > room) block.body.style.maxHeight = `${Math.max(0, room)}px`;
}

/** One code row's height, off the block's first visible row. */
function _rowHeight(block: SpanTextBlock): number {
  const first = block.rows.find((r) => r.style.display !== "none");
  return first ? first.getBoundingClientRect().height : 0;
}

/** Pin a block — releasing the one pinned before, there being one pin at
 *  a time — or unpin it. */
function _togglePin(block: SpanTextBlock): void {
  if (!block.pinned && _PINNED && _PINNED !== block) {
    _PINNED.pinned = false;
    _applyLift(_PINNED);
  }
  block.pinned = !block.pinned;
  _PINNED = block.pinned ? block : null;
  _applyLift(block);
}

/** The brace an open block wears: a `}` over its rows, its spine
 *  projecting past the bars column over the edge of the code, tip on the
 *  span's middle, stem back across the bars to the card — straight when
 *  the card reaches the tip's level, elbowed to the card's nearest corner
 *  otherwise. A span of one line has a stem alone, from where the brace's
 *  arms would reach. Drawn in the widget's coordinates, so it lifts with
 *  the card and needs no redraw on a scroll; measured off the block and
 *  its first row's bars cell. */
function _drawBrace(block: SpanTextBlock): void {
  block.edge.querySelector(".span-brace")?.remove();
  const first = block.rows.find((r) => r.style.display !== "none");
  if (!first) return;
  const blockRect = block.el.getBoundingClientRect();
  const barsRect = (first.children[2] as HTMLElement).getBoundingClientRect();
  const bodyRect = block.body.getBoundingClientRect();
  const x0 = barsRect.left - blockRect.left - _BRACE_PROJECTION_PX;
  const h = Math.max(_BRACE_W, blockRect.height - 6);
  const x1 = -x0;
  const tipY = h / 2;
  const cardTop = bodyRect.top - blockRect.top - 3;
  const cardBottom = bodyRect.bottom - blockRect.top - 3;
  const y1 = tipY >= cardTop + 6 && tipY <= cardBottom - 6 ? tipY : (tipY < cardTop ? cardTop + 8 : cardBottom - 8);
  const d = block.rows.length === 1 ? `M0 ${tipY} L${x1} ${tipY}` : _bracePath(h, _BRACE_W, x1, y1);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "span-brace");
  svg.setAttribute("aria-hidden", "true");
  svg.style.left = `${x0}px`;
  svg.style.top = "3px";
  svg.style.width = `${_BRACE_W}px`;
  svg.style.height = `${h}px`;
  for (const cls of ["halo", "ink"]) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("class", cls);
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  block.edge.appendChild(svg);
}

/** A `}` of height `h` and width `w` with its tip at `(w, h/2)`, then a
 *  stem to `(x1, y1)`: straight when level with the tip, else out, up or
 *  down, and in. */
function _bracePath(h: number, w: number, x1: number, y1: number): string {
  const m = h / 2;
  const r = Math.min(4, h / 4);
  const c = w / 2;
  const brace = `M0 0 Q${c} 0 ${c} ${r} L${c} ${m - r} Q${c} ${m} ${w} ${m} Q${c} ${m} ${c} ${m + r} L${c} ${h - r} Q${c} ${h} 0 ${h}`;
  const stem = Math.abs(y1 - m) < 1 ? `M${w} ${m} L${x1} ${m}` : `M${w} ${m} L${x1 - 6} ${m} L${x1 - 6} ${y1} L${x1} ${y1}`;
  return `${brace} ${stem}`;
}

/** Clear a block's lift outright — it is being hidden. */
function _dropLift(block: SpanTextBlock): void {
  block.hover = false;
  block.pinned = false;
  if (_PINNED === block) _PINNED = null;
  block.lifted = false;
  block.el.classList.remove("hover-lifted", "pinned", "lifted", "flipped");
  block.body.style.maxHeight = "";
  block.edge.querySelector(".span-brace")?.remove();
  if (_hoveredBlock === block) _hoveredBlock = null;
}

/** The block a pointer event is on: the target's block body, or its
 *  edge's line (which stays reachable when a pinned neighbour covers the
 *  body). Nothing for a hidden block. */
function _blockAt(target: EventTarget | null): SpanTextBlock | null {
  if (!(target instanceof Element)) return null;
  const hit = target.closest<HTMLElement>(".span-text-body, .span-edge-line");
  const el = hit?.closest<HTMLElement>(".span-text[data-span-id]");
  if (!el) return null;
  const half = el.closest<HTMLElement>(".half-new");
  const gutter = half ? _SPAN_GUTTERS.get(half) : undefined;
  if (!gutter) return null;
  return gutter.blocks.find((b) => b.el === el && b.el.style.display !== "none") ?? null;
}

function _hoverBlock(block: SpanTextBlock | null): void {
  if (block === _hoveredBlock) return;
  if (_hoveredBlock) {
    _hoveredBlock.hover = false;
    _applyLift(_hoveredBlock);
  }
  _hoveredBlock = block;
  if (block) {
    block.hover = true;
    _applyLift(block);
  }
}

function _onGutterPointerOver(e: MouseEvent): void {
  _hoverBlock(_blockAt(e.target));
}

/** The pointer leaving the document (no `relatedTarget`) ends a hover
 *  that `mouseover` will not. */
function _onGutterPointerOut(e: MouseEvent): void {
  if (_hoveredBlock && _blockAt(e.relatedTarget) !== _hoveredBlock) _hoverBlock(null);
}

function _renderRow(
  row: RowBlock,
  file: FileBlock,
  oldMarks?: CharRange[],
  newMarks?: CharRange[],
): { old: HTMLElement; new: HTMLElement } {
  const hasOld = row.old_line !== null && row.old_line !== undefined;
  const hasNew = row.new_line !== null && row.new_line !== undefined;
  const oldRow = _el("div", `row row-${row.kind}`);
  oldRow.appendChild(_renderLineno(row.old_line, "old", hasOld));
  oldRow.appendChild(_renderContent(row.old_text, "old", hasOld, file, oldMarks));
  const newRow = _el("div", `row row-${row.kind}`);
  newRow.appendChild(_renderLineno(row.new_line, "new", hasNew));
  newRow.appendChild(_renderContent(row.new_text, "new", hasNew, file, newMarks));
  // The span gutter's cells, in column order after the content cell:
  // bars against the code, text at the half's right edge.
  const bars = _el("span", "cell-gutter-bars");
  const text = _el("span", "cell-gutter-text");
  bars.title = text.title = _GUTTER_CELL_TITLE;
  newRow.appendChild(bars);
  newRow.appendChild(text);
  return { old: oldRow, new: newRow };
}

interface _RowMarks { old?: CharRange[]; new?: CharRange[]; }

/** Per-row intra-line change marks for a hunk's rows. Consecutive changed
 *  rows form a block; a block that has *both* deleted and inserted lines (a
 *  replacement) is token-diffed across line boundaries so a change spanning
 *  several old lines is marked as one deletion + insertion. Pure
 *  deletions / insertions and context get no marks (the row tint suffices).
 */
function _blockMarks(rows: RowBlock[]): (_RowMarks | undefined)[] {
  const out: (_RowMarks | undefined)[] = new Array(rows.length).fill(undefined);
  let i = 0;
  while (i < rows.length) {
    if (rows[i].kind === "ctx") { i++; continue; }
    const oldRows: number[] = [];
    const newRows: number[] = [];
    const oldLines: string[] = [];
    const newLines: string[] = [];
    let j = i;
    for (; j < rows.length && rows[j].kind !== "ctx"; j++) {
      const r = rows[j];
      if (r.old_line !== null && r.old_line !== undefined) { oldRows.push(j); oldLines.push(r.old_text); }
      if (r.new_line !== null && r.new_line !== undefined) { newRows.push(j); newLines.push(r.new_text); }
    }
    if (oldLines.length > 0 && newLines.length > 0) {
      const d = blockDiff(oldLines, newLines);
      oldRows.forEach((ri, k) => { (out[ri] ??= {}).old = d.old[k]; });
      newRows.forEach((ri, k) => { (out[ri] ??= {}).new = d.new[k]; });
    }
    i = j;
  }
  return out;
}

function _renderLineno(line: number | null, side: "old" | "new", present: boolean): HTMLElement {
  const c = _el("span", `cell cell-lineno cell-lineno-${side}`);
  if (!present || line === null) {
    c.classList.add("empty");
    return c;
  }
  c.textContent = String(line);
  return c;
}

function _renderContent(
  text: string,
  side: "old" | "new",
  present: boolean,
  file: FileBlock,
  markRanges?: CharRange[],
): HTMLElement {
  const c = _el("span", `cell cell-content cell-content-${side}`);
  if (!present) {
    c.classList.add("empty");
    return c;
  }
  const code = _el("code", "hljs");
  const lang = file && file.language;
  const hljs = (window as unknown as {
    hljs?: { highlight(text: string, opts: { language: string; ignoreIllegals: boolean }): { value: string } };
  }).hljs;
  if (hljs && lang) {
    try {
      code.innerHTML = hljs.highlight(text || " ", { language: lang, ignoreIllegals: true }).value;
    } catch (_) {
      code.textContent = text;
    }
  } else {
    code.textContent = text;
  }
  // Paint the intra-line change marks over the (possibly highlighted)
  // text. Offsets are over the raw line, which highlight.js preserves.
  if (markRanges && markRanges.length) wrapRanges(code, markRanges, "char-chg");
  // Search-highlight the focused symbol on this fresh cell.
  if (_symbolSearch) _applySymbolHits(code);
  c.appendChild(code);
  return c;
}

// --- Symbol-focus search highlight ---------------------------------------

/** Set (or clear, with null) the symbol name highlighted across the diff,
 *  then repaint every cell already in the DOM. Driven by the sidebar when
 *  a Symbols-axis pill is focused. */
function setSymbolSearch(term: string | null): void {
  const next = term && term.trim() ? term : null;
  if (next === _symbolSearch) return;
  _symbolSearch = next;
  for (const code of document.querySelectorAll<HTMLElement>("#app .cell-content code")) {
    _clearSymbolHits(code);
    if (_symbolSearch) _applySymbolHits(code);
  }
}

function _applySymbolHits(code: HTMLElement): void {
  if (!_symbolSearch) return;
  const ranges = matchRanges(code.textContent || "", _symbolSearch);
  if (ranges.length) wrapRanges(code, ranges, "symbol-hit");
}

/** Unwrap this cell's `symbol-hit` spans back to plain text, leaving any
 *  highlight.js / char-chg markup untouched. */
function _clearSymbolHits(code: HTMLElement): void {
  const hits = code.querySelectorAll("span.symbol-hit");
  if (hits.length === 0) return;
  for (const hit of Array.from(hits)) {
    hit.replaceWith(document.createTextNode(hit.textContent || ""));
  }
  code.normalize(); // merge the text nodes the unwrap left adjacent
}

// --- Slider / status / hash / keyboard ---------------------------------

//: What the slider promises while the pane is the document. The level
//: highlight stays — it is the level a press lands on — so the tooltip
//: is what says the press also leaves the document.
const _OVERVIEW_SLIDER_TITLE = "Leave the document and read the diff at this level";

function _updateSliderButtons(): void {
  const overview = _state.mode === "overview";
  document.querySelectorAll(".fold-slider button").forEach((b) => {
    const btn = b as HTMLElement;
    btn.classList.toggle("active", btn.dataset.fold === _state.fold);
    // The markup's own title, kept the first time it is swapped out.
    if (btn.dataset.levelTitle === undefined) btn.dataset.levelTitle = btn.title;
    btn.title = overview ? _OVERVIEW_SLIDER_TITLE : btn.dataset.levelTitle;
  });
  _updateModeButton();
}

/** Repaint the overview-mode button: pressed state, and disabled until
 *  the skeleton's inputs exist server-side (pressing earlier can only
 *  409). Absent entirely when the feature is off for this review. */
function _updateModeButton(): void {
  const strip = document.querySelector(".mode-strip");
  if (!_explainerEnabled) {
    strip?.remove();
    return;
  }
  const btn = document.getElementById("overview-btn") as HTMLButtonElement | null;
  if (!btn) return;
  btn.classList.toggle("active", _state.mode === "overview");
  btn.disabled = !Explainer.isReady();
  btn.title = Explainer.isReady()
    ? "Reading guide for this change"
    : "Available once the change overview lands";
}

/** Called by boot when the overview SSE event arrives. */
function markExplainerReady(): void {
  if (!_explainerEnabled) return;
  Explainer.markReady();
  _updateModeButton();
}

function _updateStatus(): void {
  // Prefer the dedicated counts span (the console bar shares the footer
  // with it); fall back to the footer itself for the static-render path
  // where no console bar is mounted.
  const s = document.getElementById("status-counts")
    || document.getElementById("status-bar");
  if (!s) return;
  let smells = 0, critical = 0;
  for (const f of _data.files) {
    for (const h of f.hunks) {
      for (const sm of h.smells || []) {
        smells++;
        if ((_smells[sm.tag] || {} as SmellCatalogueEntry).severity === "critical") critical++;
      }
      for (const span of h.spans || []) {
        for (const sm of span.smells || []) {
          smells++;
          if ((_smells[sm.tag] || {} as SmellCatalogueEntry).severity === "critical") critical++;
        }
      }
    }
  }
  s.textContent = `${_data.files.length} files · ${smells} smells · ${critical} critical · keys 1-3 fold · g gutter · ? help`;
}

function _syncHash(): void {
  // The mode rides alongside the collapse level rather than replacing
  // it, so a reload into overview mode still restores the zoom the
  // reviewer will return to. `mode=diff` is written too, so a URL says
  // which mode the reviewer was in rather than only saying when they
  // were in the document: the default in `_initialMode` applies to a
  // hash that carries no mode at all, and an omitted key would make a
  // reader of the diff indistinguishable from a fresh open.
  const parts = [`fold=${_state.fold}`, `mode=${_state.mode}`];
  for (const [id, folded] of Object.entries(_state.overrides)) {
    parts.push(`${id}=${folded ? "f" : "o"}`);
  }
  const newHash = "#" + parts.join("&");
  if (window.location.hash !== newHash) {
    history.replaceState(null, "", newHash);
  }
}

/** Apply what the hash says, leaving anything it does not mention as
 *  the caller set it — so an absent `mode` keeps the boot default at
 *  init, and the mode in hand on a `hashchange`. */
function _restoreHash(): void {
  const h = window.location.hash.slice(1);
  if (!h) return;
  for (const kv of h.split("&")) {
    const [k, v] = kv.split("=");
    if (k === "fold") {
      // `segments` and `definitions` were middle rungs before ADR 0008
      // settled the ladder, and `off` the bottom rung's name; a link that
      // carries any of them lands on the code.
      const level = v === "segments" || v === "definitions" || v === "off" ? "code" : v;
      if ((_FOLD_MODES as readonly string[]).includes(level)) _state.fold = level as FoldMode;
    } else if (k === "mode") {
      _state.mode = v === "overview" && _explainerEnabled ? "overview" : "diff";
    } else if (k && v != null) {
      _state.overrides[k] = (v === "f");
    }
  }
}

function _onKeydown(e: KeyboardEvent): void {
  const target = e.target as HTMLElement | null;
  const tag = ((target && target.tagName) || "").toLowerCase();
  if (tag === "input" || tag === "textarea") return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  switch (e.key) {
    case "1": _setGlobalFold("files"); e.preventDefault(); break;
    case "2": _setGlobalFold("hunks"); e.preventDefault(); break;
    case "3": _setGlobalFold("code"); e.preventDefault(); break;
    case "g": _setGutterFold(!_gutterCollapsed); e.preventDefault(); break;
    case "?": _toggleHelp(); e.preventDefault(); break;
    case "Escape": _onEscape(); break;
  }
}

/** Esc dismisses the topmost thing this handler owns, one per press: the
 *  help overlay, else the console drawer, else the detail panel. The
 *  comment editor and the console prompt handle their own Esc on the
 *  input, which never reaches here — `_onKeydown` returns early for text
 *  fields — so the prompt's Esc keeps its own meaning (cancel the turn,
 *  else collapse *and* drop the conversation). From anywhere else the
 *  drawer collapses with its transcript intact. */
function _onEscape(): void {
  const overlay = document.getElementById("help-overlay");
  if (overlay && !overlay.classList.contains("hidden")) {
    _closeHelp();
    return;
  }
  if (Console.drawerOpen()) {
    Console.collapse();
    return;
  }
  ExplainerPanel.close();
}

function _toggleHelp(): void {
  const o = document.getElementById("help-overlay");
  if (o) o.classList.toggle("hidden");
}
function _closeHelp(): void {
  const o = document.getElementById("help-overlay");
  if (o) o.classList.add("hidden");
}

function _wireInputs(): void {
  document.querySelectorAll(".fold-slider button").forEach((b) => {
    const btn = b as HTMLElement;
    btn.addEventListener("click", () => {
      const f = btn.dataset.fold as FoldMode | undefined;
      if (f) _setGlobalFold(f);
    });
  });
  const overview = document.getElementById("overview-btn");
  if (overview) {
    overview.addEventListener("click", () => {
      const entering = _state.mode !== "overview";
      setMode(entering ? "overview" : "diff");
      // Generating is the press's whole point when nothing exists yet;
      // the pane shows progress while the call is in flight. With a
      // document already in hand, the sections it left pending are
      // queued instead — entering the mode is the decision to spend,
      // and a second press per section asks twice for one choice.
      if (!entering) return;
      if (Explainer.hasDocument()) Explainer.generateAllPending();
      else void Explainer.generate();
    });
  }
  const reset = document.getElementById("reset-btn");
  if (reset) {
    reset.addEventListener("click", () => {
      _state.overrides = Object.create(null);
      render();
    });
  }
  const help = document.getElementById("help-btn");
  if (help) help.addEventListener("click", _toggleHelp);
  const overlay = document.getElementById("help-overlay");
  if (overlay) overlay.addEventListener("click", (e) => {
    if (e.target === overlay) _closeHelp();
  });
  document.addEventListener("keydown", _onKeydown);
  document.addEventListener("click", _onGutterClick);
  document.addEventListener("mouseover", _onGutterPointerOver);
  document.addEventListener("mouseout", _onGutterPointerOut);
  // Capture: a pane's scroll does not bubble to the document.
  window.addEventListener("hashchange", () => {
    _state.overrides = Object.create(null);
    _restoreHash();
    render();
  });
}

// --- Public surface -----------------------------------------------------

export const Render = {
  init: renderInit,
  render,
  mode,
  setMode,
  openReference,
  focusRef,
  markExplainerReady,
  applyFilterChange,
  renderHunkReplace,
  repaintHunkHeader,
  clearRenderedDiffCache,
  attachFileFolds,
  refreshCommentManifests,
  renderCommentLabel,
  revealThread,
  setSymbolSearch,
};
