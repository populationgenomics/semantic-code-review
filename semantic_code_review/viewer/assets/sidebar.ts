// Sidebar / grouping axes.
//
// Owns the #group-sidebar DOM tree and the multi-axis state behind
// it: a Themes axis populated by the overview LLM pass (refreshed
// in place when the `overview` SSE event arrives) and a Files axis
// derived deterministically from DATA.files, rendered as a foldable
// directory tree (single-child directory chains compressed into one
// node, siblings sorted alphanumerically).
//
// In overview mode the three axes are replaced by the explainer's
// section tree (setSectionTree), which is not a filter — see
// _renderSectionTree.
//
// Filter semantics: one active pill at a time across all axes.
// Clicking a pill sets the active pill and fires onFilterChange (a full
// re-render); render.ts reads activeHunkIds() and renders the pill's
// hunks as live hunks while the rest of each file demotes into
// collapsible "expand" regions (a file no hunk touches is dropped). The
// "ungrouped" visual tell (applyFilter) is anchored to the themes axis
// and only shows in the unfiltered view. The active pill is part of the
// tab's view state (view_state.ts) as `<axis>:<id>` — per tab, for the
// run the tab is on: the ids mean nothing in another run.

import { Comments } from "./comments";
import { ViewState } from "./view_state";

type AxisId = "themes" | "files" | "symbols";

interface SidebarAxis {
  id: AxisId;
  label: string;
  groups: GroupBlock[];
  byId: Record<string, GroupBlock>;
  hunkCount: Record<string, number>;
}

interface ActivePill {
  axis: AxisId;
  id: string;
}

const THEMES_AXIS: SidebarAxis = {
  id: "themes", label: "Themes",
  groups: [], byId: Object.create(null), hunkCount: Object.create(null),
};
const FILES_AXIS: SidebarAxis = {
  id: "files", label: "Files",
  groups: [], byId: Object.create(null), hunkCount: Object.create(null),
};
// Deterministic tree-sitter symbol delta (ADR 0001). Like the Files
// axis it's structural — populated from DATA at boot, never refreshed
// by an SSE pass. Rendered as a nested class ▸ method tree (slice 5).
const SYMBOLS_AXIS: SidebarAxis = {
  id: "symbols", label: "Symbols",
  groups: [], byId: Object.create(null), hunkCount: Object.create(null),
};
const AXES: SidebarAxis[] = [THEMES_AXIS, FILES_AXIS, SYMBOLS_AXIS];

let _data: ViewerData | null = null;
let _activePill: ActivePill | null = null;
// Notified with the focused symbol's name (or null) whenever the active
// pill changes — boot points this at Render.setSymbolSearch. Kept as an
// injected callback rather than a direct import so the sidebar doesn't
// take a cyclic dependency on render.
let _onActivePillChange: ((symbolName: string | null) => void) | null = null;
// Fired whenever the active pill changes — boot points this at
// Render.render. A filter change flips each file between its normal body
// and the focused merged-diff body (built in render.ts from
// activeHunkIds), so it needs a full re-render, not a display toggle.
let _onFilterChange: (() => void) | null = null;
// Collapsed tree nodes (Files + Symbols axes), by pill id. In-memory
// only (trees are expanded by default; collapse is a transient view
// preference that survives re-renders within a session but not a
// reload). Ids are distinct across axes (BD/BF/SY), so one set is safe.
const _collapsedNodes = new Set<string>();

/** Populate axes from the initial viewer data + restore any active
 *  pill from the tab's view state. Idempotent (call again after DATA
 *  mutates in a way the in-place refreshers don't cover). */
function init(
  data: ViewerData,
  opts?: {
    onActivePillChange?: (symbolName: string | null) => void;
    onFilterChange?: () => void;
  },
): void {
  _data = data;
  if (opts && opts.onActivePillChange) _onActivePillChange = opts.onActivePillChange;
  if (opts && opts.onFilterChange) _onFilterChange = opts.onFilterChange;
  // Themes axis: refresh in place so any references the rest of
  // the viewer holds to THEMES_AXIS.* arrays stay live.
  refreshThemes(data.groups || []);
  rebuildFilesAxis();
  rebuildSymbolsAxis();

  // Restore the active pill across axes; a pill the axes no longer
  // carry (a re-augment renamed the themes) restores nothing.
  const saved = ViewState.pill();
  if (saved !== null) {
    const sep = saved.indexOf(":");
    const axisId = saved.slice(0, sep) as ActivePill["axis"];
    const pillId = saved.slice(sep + 1);
    const axis = AXES.find((a) => a.id === axisId);
    if (axis && axis.byId[pillId]) _activePill = { axis: axisId, id: pillId };
  }
  // Seed the symbol search now (init runs before Render.init in boot):
  // the emit's repaint finds no cells yet, but it sets `_symbolSearch` in
  // render so Render.init's first paint highlights a restored Symbols pill.
  _emitActivePill();
}

/** Rebuild the themes axis from a fresh list of groups. Mutates the
 *  THEMES_AXIS arrays in place so existing live references survive
 *  (the original sidebar bug from commit e800632 was forgetting to
 *  do exactly this). */
function refreshThemes(groups: GroupBlock[]): void {
  THEMES_AXIS.groups.length = 0;
  for (const k of Object.keys(THEMES_AXIS.byId)) delete THEMES_AXIS.byId[k];
  for (const k of Object.keys(THEMES_AXIS.hunkCount)) delete THEMES_AXIS.hunkCount[k];
  for (const g of groups) {
    THEMES_AXIS.groups.push(g);
    THEMES_AXIS.byId[g.id] = g;
    for (const hid of g.hunk_ids || []) {
      THEMES_AXIS.hunkCount[hid] = (THEMES_AXIS.hunkCount[hid] || 0) + 1;
    }
  }
}

/** Derive the by-file axis from DATA.files as a foldable directory
 *  tree. Files with hunks become leaf nodes (id `BF<fi>`, title the
 *  basename); their parent directories become interior nodes (id
 *  `BD<n>`) whose hunk_ids are the subtree union — clicking a directory
 *  filters to every changed hunk beneath it. A directory that holds a
 *  single subdirectory and no files is collapsed into its child
 *  ("src/main" as one node). Siblings (directories and files together)
 *  are sorted alphanumerically. Ids are distinct ID spaces from themes'
 *  `G<i>` and symbols' `SY<i>`. Skipped files (zero hunks) get no node.
 *  Every node carries `adds`/`dels`: a leaf's are its FileBlock's, a
 *  directory's the sum over its subtree (computed bottom-up from the
 *  children's own sums). `groups` holds the roots; `byId` flattens every
 *  node for active-pill lookup. */
function rebuildFilesAxis(): void {
  if (!_data) return;
  FILES_AXIS.groups.length = 0;
  for (const k of Object.keys(FILES_AXIS.byId)) delete FILES_AXIS.byId[k];
  for (const k of Object.keys(FILES_AXIS.hunkCount)) delete FILES_AXIS.hunkCount[k];

  interface FileLeaf {
    fi: number; name: string; path: string; hunkIds: string[]; adds: number; dels: number;
  }
  interface FileDir { name: string; dirs: Map<string, FileDir>; files: FileLeaf[]; }
  const newDir = (name: string): FileDir => ({ name, dirs: new Map(), files: [] });

  const root = newDir("");
  for (let fi = 0; fi < (_data.files || []).length; fi++) {
    const f = _data.files[fi];
    if (!f.hunks || f.hunks.length === 0) continue;
    const parts = f.path.split("/");
    const fileName = parts.pop() as string;
    let cur = root;
    for (const seg of parts) {
      let next = cur.dirs.get(seg);
      if (!next) { next = newDir(seg); cur.dirs.set(seg, next); }
      cur = next;
    }
    cur.files.push({
      fi, name: fileName, path: f.path, hunkIds: f.hunks.map((h) => h.id),
      adds: f.adds, dels: f.dels,
    });
  }

  let dirSeq = 0;
  const leafGroup = (leaf: FileLeaf): GroupBlock => ({
    id: `BF${leaf.fi}`, title: leaf.name, rationale: leaf.path, hunk_ids: leaf.hunkIds,
    adds: leaf.adds, dels: leaf.dels,
  });

  // A directory's children (subdirs + files) as GroupBlocks, sorted
  // alphanumerically by display name. `prefix` is the parent's full
  // path, threaded so directory nodes carry their full path as tooltip.
  const childrenOf = (dir: FileDir, prefix: string): GroupBlock[] => {
    const out: GroupBlock[] = [];
    for (const sub of dir.dirs.values()) out.push(dirGroup(sub, prefix));
    for (const leaf of dir.files) out.push(leafGroup(leaf));
    out.sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }));
    return out;
  };

  const dirGroup = (dir: FileDir, prefix: string): GroupBlock => {
    // Compress single-subdir chains: a directory with no files and
    // exactly one subdirectory merges its name into this node.
    let name = dir.name;
    let cur = dir;
    while (cur.files.length === 0 && cur.dirs.size === 1) {
      const only = cur.dirs.values().next().value as FileDir;
      name = `${name}/${only.name}`;
      cur = only;
    }
    const fullPath = prefix ? `${prefix}/${name}` : name;
    const children = childrenOf(cur, fullPath);
    const hunk_ids: string[] = [];
    let adds = 0;
    let dels = 0;
    for (const c of children) {
      for (const hid of c.hunk_ids) hunk_ids.push(hid);
      const lines = _lineCounts(c);
      adds += lines.adds;
      dels += lines.dels;
    }
    return { id: `BD${dirSeq++}`, title: name, rationale: fullPath, hunk_ids, children, adds, dels };
  };

  const register = (g: GroupBlock): void => {
    FILES_AXIS.byId[g.id] = g;
    for (const hid of g.hunk_ids || []) {
      FILES_AXIS.hunkCount[hid] = (FILES_AXIS.hunkCount[hid] || 0) + 1;
    }
    for (const c of g.children || []) register(c);
  };
  for (const g of childrenOf(root, "")) {
    FILES_AXIS.groups.push(g);
    register(g);
  }
}

/** Load the symbols axis from DATA.symbols — pre-built server-side as a
 *  forest of GroupBlock nodes (class ▸ method; a parent's hunk_ids is its
 *  subtree union). `groups` holds the roots for the tree render; `byId`
 *  flattens every node (roots and descendants alike) so active-pill
 *  lookup and restore resolve any node by id. Pill ids `SY<i>` are a
 *  distinct ID space from themes/files. The delta is deterministic, so
 *  unlike themes there's no in-place refresh: what boot ships is final. */
function rebuildSymbolsAxis(): void {
  SYMBOLS_AXIS.groups.length = 0;
  for (const k of Object.keys(SYMBOLS_AXIS.byId)) delete SYMBOLS_AXIS.byId[k];
  for (const k of Object.keys(SYMBOLS_AXIS.hunkCount)) delete SYMBOLS_AXIS.hunkCount[k];
  const register = (g: GroupBlock): void => {
    SYMBOLS_AXIS.byId[g.id] = g;
    for (const hid of g.hunk_ids || []) {
      SYMBOLS_AXIS.hunkCount[hid] = (SYMBOLS_AXIS.hunkCount[hid] || 0) + 1;
    }
    for (const c of g.children || []) register(c);
  };
  for (const g of (_data && _data.symbols) || []) {
    SYMBOLS_AXIS.groups.push(g);
    register(g);
  }
}

/** Render the sidebar's pill rows. One section per populated axis,
 *  a "Show all" button above them that clears any active pill. */
function render(): void {
  const sidebar = document.getElementById("group-sidebar");
  if (!sidebar) return;
  sidebar.innerHTML = "";
  if (_sectionTree !== null) {
    _renderSectionTree(sidebar, _sectionTree);
    return;
  }
  const populated = AXES.filter((a) => a.groups.length > 0);
  if (populated.length === 0) {
    sidebar.classList.add("empty");
    return;
  }
  sidebar.classList.remove("empty");

  const showAll = _el("button", "group-btn group-btn-all", "Show all");
  showAll.title = "Clear filter — show every hunk";
  if (_activePill === null) showAll.classList.add("active");
  showAll.addEventListener("click", () => setActivePill(null));
  sidebar.appendChild(showAll);

  for (const axis of populated) {
    const section = _el("div", "group-axis");
    section.dataset.axis = axis.id;
    const header = _el("div", "group-axis-header");
    header.appendChild(_el("h3", null, axis.label));
    section.appendChild(header);
    if (axis.id === "themes") {
      for (const g of axis.groups) section.appendChild(_pillButton(axis, g, null));
    } else {
      // Files (directory tree) and Symbols (class ▸ method tree) both
      // render as foldable trees. Files pills carry comment-count badges.
      const commentCounts = axis.id === "files" ? _fileGroupCommentCounts() : null;
      if (commentCounts) _markCommentBadges(section, commentCounts);
      for (const g of axis.groups) section.appendChild(_treeNode(axis, g, commentCounts));
    }
    sidebar.appendChild(section);
  }
}

// --- Explainer section tree ------------------------------------------------
// Overview mode replaces the three filter axes with the document's
// section tree (ADR 0007). It is passed in rather than imported so this
// module keeps no dependency on the explainer, and it deliberately does
// NOT go through the pill machinery: a section is not a hunk filter, and
// routing it through `setActivePill` would both break `activeHunkIds`
// and overwrite the reviewer's diff-mode pill in the view state.

interface SectionTree {
  sections: ExplainerSection[];
  activeId: string | null;
  onPick: (id: string) => void;
  /** A word for what the viewer is doing about a section right now
   *  ("writing…"), or null when its own state is the whole answer. The
   *  explainer owns the vocabulary; this module places it. */
  statusOf: (id: string) => string | null;
  /** An entry above the document's sections — the stack guide (ADR
   *  0010), which is not an explainer section. Null for none. */
  lead: { label: string; onPick: () => void } | null;
}

let _sectionTree: SectionTree | null = null;

/** Swap the sidebar to the explainer's section tree, or back to the
 *  filter axes with `null`. Caller re-renders. */
function setSectionTree(tree: SectionTree | null): void {
  _sectionTree = tree;
}

function _renderSectionTree(sidebar: HTMLElement, tree: SectionTree): void {
  if (tree.sections.length === 0 && tree.lead === null) {
    sidebar.classList.add("empty");
    return;
  }
  sidebar.classList.remove("empty");
  if (tree.lead !== null) {
    const lead = tree.lead;
    const group = _el("div", "group-axis");
    group.dataset.axis = "stack";
    const head = _el("div", "group-axis-header");
    head.appendChild(_el("h3", null, "Stack"));
    group.appendChild(head);
    const btn = _el("button", "group-btn");
    btn.dataset.axis = "stack";
    btn.appendChild(_el("span", "group-btn-label", lead.label));
    btn.addEventListener("click", () => lead.onPick());
    const node = _el("div", "group-tree-node");
    node.appendChild(btn);
    group.appendChild(node);
    sidebar.appendChild(group);
  }
  if (tree.sections.length === 0) return;
  const section = _el("div", "group-axis");
  section.dataset.axis = "explainer";
  const header = _el("div", "group-axis-header");
  header.appendChild(_el("h3", null, "Document"));
  section.appendChild(header);
  for (const s of tree.sections) section.appendChild(_sectionNode(s, tree));
  sidebar.appendChild(section);
}

function _sectionNode(s: ExplainerSection, tree: SectionTree): HTMLElement {
  const node = _el("div", "group-tree-node");
  const btn = _el("button", "group-btn");
  btn.dataset.axis = "explainer";
  btn.dataset.pillId = s.id;
  btn.appendChild(_el("span", "group-btn-label", s.title));
  // The count badge carries the live status while there is one: a
  // section being written is not usefully described by its reference
  // count, and "…" says only that it is unwritten.
  const status = tree.statusOf(s.id);
  if (status !== null) btn.appendChild(_el("span", "group-btn-count", status));
  else if (s.state === "pending") btn.appendChild(_el("span", "group-btn-count", "…"));
  else if (s.refs.length > 0) btn.appendChild(_el("span", "group-btn-count", String(s.refs.length)));
  if (s.id === tree.activeId) btn.classList.add("active");
  btn.addEventListener("click", () => tree.onPick(s.id));
  node.appendChild(btn);
  if (s.subsections.length > 0) {
    const kids = _el("div", "group-tree-children");
    for (const child of s.subsections) kids.appendChild(_sectionNode(child, tree));
    node.appendChild(kids);
  }
  return node;
}

/** A Files-axis node's changed-line counts. Throws on a node without
 *  them: rebuildFilesAxis sets both on every node it builds, so their
 *  absence is a construction bug, not a data condition to render around. */
function _lineCounts(g: GroupBlock): { adds: number; dels: number } {
  if (g.adds === undefined || g.dels === undefined) {
    throw new Error(`Files-axis node ${g.id} has no line counts`);
  }
  return { adds: g.adds, dels: g.dels };
}

/** The count badge on a pill. The Files axis sizes a node by changed
 *  lines (`+N -M`, coloured like the file header's `.file-meta`); the
 *  Themes and Symbols axes size a node by the hunks beneath it. */
function _countBadge(axis: SidebarAxis, g: GroupBlock): HTMLElement {
  if (axis.id !== "files") {
    return _el("span", "group-btn-count", String((g.hunk_ids || []).length));
  }
  const { adds, dels } = _lineCounts(g);
  const badge = _el("span", "group-btn-count group-btn-lines");
  badge.appendChild(_el("span", "adds", `+${adds}`));
  badge.appendChild(_el("span", "dels", `-${dels}`));
  badge.title = `${adds} added, ${dels} deleted`;
  return badge;
}

/** One pill button for a group. Shared by the flat Themes axis and the
 *  Files/Symbols tree's per-node row. `commentCounts` (Files axis only)
 *  is keyed by group id and appends the unresolved/total badge. */
function _pillButton(
  axis: SidebarAxis,
  g: GroupBlock,
  commentCounts: Record<string, CommentCounts> | null,
): HTMLElement {
  const btn = _el("button", "group-btn");
  btn.dataset.axis = axis.id;
  btn.dataset.pillId = g.id;
  btn.appendChild(_el("span", "group-btn-label", g.title));
  btn.appendChild(_countBadge(axis, g));
  if (commentCounts) {
    // Files axis only — Themes axis is keyed by hunks, not paths,
    // so there's no single "comments per pill" mapping to surface.
    const cc = commentCounts[g.id] || { total: 0, unresolved: 0 };
    const badge = _renderCommentCountBadge(cc);
    if (badge) btn.appendChild(badge);
  }
  if (g.rationale) btn.title = g.rationale;
  if (_isActivePill(axis.id, g.id)) btn.classList.add("active");
  btn.addEventListener("click", () => {
    setActivePill(
      _isActivePill(axis.id, g.id) ? null : { axis: axis.id, id: g.id },
    );
  });
  return btn;
}

/** Render one tree node (Files directory tree or Symbols class ▸ method
 *  tree): an optional expand/collapse toggle, the node's own filtering
 *  pill, and (recursively) its children indented beneath it. Interior
 *  nodes are shown for context even when they aren't themselves changed;
 *  clicking a node's pill filters to its subtree union, clicking a leaf
 *  to just that file's/symbol's hunks. `commentCounts` (Files axis only)
 *  is passed through to every pill. */
function _treeNode(
  axis: SidebarAxis,
  g: GroupBlock,
  commentCounts: Record<string, CommentCounts> | null,
): HTMLElement {
  const node = _el("div", "group-tree-node");
  const row = _el("div", "group-tree-row");
  const kids = g.children || [];
  let childWrap: HTMLElement | null = null;
  if (kids.length > 0) {
    const collapsed = _collapsedNodes.has(g.id);
    const toggle = _el("button", "group-tree-toggle", collapsed ? "▸" : "▾");
    toggle.title = collapsed ? "Expand" : "Collapse";
    toggle.addEventListener("click", (e) => {
      e.stopPropagation();
      const nowCollapsed = !_collapsedNodes.has(g.id);
      if (nowCollapsed) _collapsedNodes.add(g.id);
      else _collapsedNodes.delete(g.id);
      toggle.textContent = nowCollapsed ? "▸" : "▾";
      toggle.title = nowCollapsed ? "Expand" : "Collapse";
      if (childWrap) childWrap.style.display = nowCollapsed ? "none" : "";
    });
    row.appendChild(toggle);
  } else {
    // Keep leaves aligned with parents' pills under the toggle column.
    row.appendChild(_el("span", "group-tree-toggle group-tree-toggle-leaf"));
  }
  row.appendChild(_pillButton(axis, g, commentCounts));
  node.appendChild(row);
  if (kids.length > 0) {
    childWrap = _el("div", "group-tree-children");
    if (_collapsedNodes.has(g.id)) childWrap.style.display = "none";
    for (const c of kids) childWrap.appendChild(_treeNode(axis, c, commentCounts));
    node.appendChild(childWrap);
  }
  return node;
}

function _isActivePill(axisId: string, pillId: string): boolean {
  return _activePill !== null
    && _activePill.axis === axisId
    && _activePill.id === pillId;
}

function setActivePill(pill: ActivePill | null): void {
  _activePill = pill;
  ViewState.setPill(pill === null ? null : `${pill.axis}:${pill.id}`);
  // Seed the symbol-search term before re-rendering so freshly rendered
  // cells pick it up in _renderContent (order matters).
  _emitActivePill();
  // Full re-render: render.ts swaps each file between its normal body and
  // the focused merged-diff body, and its render() repaints the pills'
  // active state via Sidebar.render.
  _onFilterChange?.();
}

/** Name to search-highlight across the diff for the active pill: the
 *  focused symbol's bare name, or null for any non-Symbols pill / no
 *  pill. Wired to Render.setSymbolSearch by boot. */
function _activeSymbolName(): string | null {
  if (_activePill === null || _activePill.axis !== "symbols") return null;
  const g = SYMBOLS_AXIS.byId[_activePill.id];
  return g ? g.title : null;
}

function _emitActivePill(): void {
  _onActivePillChange?.(_activeSymbolName());
}

/** The active pill's hunk-id set, or null when no pill is active.
 *  render.ts reads this to decide which hunks render live; the rest of
 *  each file demotes into collapsible regions. */
function activeHunkIds(): Set<string> | null {
  if (_activePill === null) return null;
  const axis = AXES.find((a) => a.id === _activePill!.axis);
  if (!axis) return null;
  const g = axis.byId[_activePill.id];
  return g ? new Set(g.hunk_ids || []) : new Set<string>();
}

/** Tag `.ungrouped` on every rendered hunk no themes-axis group claims,
 *  the dotted-border tell for the unfiltered view. A no-op under an
 *  active filter: the focused bodies carry no themeable `.hunk` headers,
 *  and render.ts already selected which hunks appear.
 *
 *  Also a no-op when there are no groups at all — an overview that was
 *  skipped, one that grouped nothing, or a document served before the
 *  themes arrive. "No group claimed this" is only information against
 *  hunks some group did claim; marking every hunk in the diff turns a
 *  tell into wallpaper. */
function applyFilter(): void {
  const filtered = _activePill !== null;
  const grouped = THEMES_AXIS.groups.length > 0;
  document.querySelectorAll<HTMLElement>(".hunk").forEach((hunkEl) => {
    const hid = hunkEl.dataset.id || "";
    const inAnyGroup = (THEMES_AXIS.hunkCount[hid] || 0) > 0;
    hunkEl.classList.toggle("ungrouped", grouped && !filtered && !inAnyGroup);
  });
}

interface CommentCounts { total: number; unresolved: number }

/** Tally comment threads per file path.
 *
 * "Threads" are counted as the root comments — i.e. those whose
 * ``in_reply_to_id`` is null/absent. A local reply to an ingested
 * root carries the parent's id; the parent (the ingested root) is
 * what gets counted. This matches how the discussion is grouped in
 * the diff view: one annotation block per thread.
 *
 * "Unresolved" mirrors the resolved-thread fold: a thread is
 * resolved iff its root's ``thread_resolved`` is true. Pure-local
 * threads (no upstream) default to unresolved — the reviewer hasn't
 * told us otherwise. */
function _commentCountsByFilePath(): Record<string, CommentCounts> {
  const out: Record<string, CommentCounts> = Object.create(null);
  for (const c of Comments.getAll()) {
    if (c.in_reply_to_id) continue;            // only thread roots
    if (!c.file) continue;
    const bucket = (out[c.file] ||= { total: 0, unresolved: 0 });
    bucket.total += 1;
    if (!c.thread_resolved) bucket.unresolved += 1;
  }
  return out;
}

/** Comment counts for every Files-axis node, keyed by group id. Leaf
 *  (file) counts come from `_commentCountsByFilePath`; directory nodes
 *  aggregate their subtree so a folded directory still surfaces the
 *  unresolved threads hiding beneath it. */
function _fileGroupCommentCounts(): Record<string, CommentCounts> {
  const byPath = _commentCountsByFilePath();
  const out: Record<string, CommentCounts> = Object.create(null);
  // Files only, no rollup: a directory's badge would say "something in
  // here" without saying where, and the file rows beneath it already do.
  const visit = (g: GroupBlock): void => {
    const kids = g.children || [];
    if (kids.length === 0) {
      const cc = byPath[g.rationale];
      if (cc) out[g.id] = { total: cc.total, unresolved: cc.unresolved };
      return;
    }
    for (const c of kids) visit(c);
  };
  for (const g of FILES_AXIS.groups) visit(g);
  return out;
}

/** A dot, not a count: orange while any thread is unresolved, green once
 *  every thread is, absent when the file has none. The numbers live in
 *  the title. */
function _renderCommentCountBadge(cc: CommentCounts): HTMLElement | null {
  if (cc.total === 0) return null;
  const badge = _el(
    "span",
    "group-btn-comments " + (cc.unresolved > 0 ? "has-unresolved" : "all-resolved"),
  );
  badge.title = cc.unresolved > 0
    ? `${cc.unresolved} unresolved of ${cc.total} thread${cc.total === 1 ? "" : "s"}`
    : `${cc.total} thread${cc.total === 1 ? "" : "s"} — all resolved`;
  return badge;
}

/** Flag the Files section when any pill carries a comment badge; the
 *  CSS reserves the badge column on every row of a flagged section so
 *  the count pills stay in one column across badged and unbadged rows. */
function _markCommentBadges(section: Element, counts: Record<string, CommentCounts>): void {
  const any = Object.values(counts).some((cc) => cc.total > 0);
  section.classList.toggle("has-comment-badges", any);
}

/** Re-paint just the comment-count badges on existing Files-axis pills.
 *  Boot wires this to Comments' onChange so the badges stay in sync
 *  with the store without re-rendering the whole sidebar. */
function refreshFileCommentCounts(): void {
  const sidebar = document.getElementById("group-sidebar");
  if (!sidebar) return;
  const filesSection = sidebar.querySelector('[data-axis="files"]');
  if (!filesSection) return;
  const counts = _fileGroupCommentCounts();
  _markCommentBadges(filesSection, counts);
  filesSection.querySelectorAll<HTMLElement>(".group-btn").forEach((btn) => {
    const pillId = btn.dataset.pillId || "";
    if (!FILES_AXIS.byId[pillId]) return;
    const cc = counts[pillId] || { total: 0, unresolved: 0 };
    const existing = btn.querySelector(".group-btn-comments");
    if (existing) existing.remove();
    const fresh = _renderCommentCountBadge(cc);
    if (fresh) btn.appendChild(fresh);
  });
}

function _el(tag: string, className: string | null, text?: string): HTMLElement {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}

export const Sidebar = {
  setSectionTree,
  init,
  render,
  refreshThemes,
  rebuildFilesAxis,
  rebuildSymbolsAxis,
  refreshFileCommentCounts,
  setActivePill,
  applyFilter,
  activeHunkIds,
};
