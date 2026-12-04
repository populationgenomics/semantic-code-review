// A GitHub stack (ADR 0010): the rail down the left of every page of a
// stack's server, the stack page's document, and a layer's own slice of
// that document in overview mode.
//
// The stack's server serves the stack page at `/`, mounts each layer's
// session at `/pr/<n>`, and serves the stack routes at its root, outside
// any mount: `GET /stack` (the layers as GitHub reports them now, each
// one's review status, the shared document, whether it is stale or being
// written), `POST /stack/refresh` (re-read it, rewriting a stale document) and
// `POST /open/<n>` (mount a layer, starting its augmentation).
// Every page shows one subject, the stack or one layer; the rail says
// which and is the way between them. Moving is a navigation: the server
// is the same, so nothing is spawned.
//
// The payload is kept in sessionStorage, so the page a navigation lands
// on draws the rail before it has asked the server anything.
//
// Model text (arc, contributions, notes) goes through the shared
// markdown-it + DOMPurify path, as the explainer's prose does. State is
// never carried by colour alone: a bead's fill and shape say how far the
// layer has been reviewed and whether it is still open, its size the
// weight; its hover card shows the layer's row of the stack page, which
// says the same in words, as does its accessible name.

import { renderMarkdown } from "./console_render";
import { LayoutDividers } from "./layout_dividers";
import { Prefs } from "./prefs";
import { Refresh } from "./refresh";

/** The layer this page shows; null on the stack page. */
let _pr: number | null = null;
let _enabled = false;
let _payload: StackPayload | null = null;
let _loading = false;
// A generation this tab asked for; one the server started is in the payload.
let _error = "";
let _onChange: (() => void) | null = null;
let _navigate: ((path: string) => void) | null = null;
// The layer being opened, while its run is materialised.
let _opening: number | null = null;
// Per layer: the error from the last attempt to open it, shown beside it.
let _openErrors: Record<number, string> = Object.create(null);
let _rail: HTMLElement | null = null;
// The hover card of the bead under the pointer or the focus.
let _card: HTMLElement | null = null;
// The document's key listener outlives any one rail; bound once.
let _keysBound = false;

const _CACHE_KEY = "scr-stack";
const _OPEN_PREF = "scr-stack-rail-open";
// The expanded rail's floor: a `#n` and a few words of summary.
const _RAIL_MIN = 180;

const _WEIGHTS: Record<StackWeight, { glyph: string; label: string }> = {
  core: { glyph: "●", label: "core" },
  supporting: { glyph: "◐", label: "supporting" },
  mechanical: { glyph: "○", label: "mechanical" },
};

type BeadFill = "solid" | "half" | "ring" | "hollow";

const _STATUSES: Record<StackLayerStatus, { glyph: string; label: string; fill: BeadFill }> = {
  reviewed: { glyph: "✓", label: "reviewed", fill: "solid" },
  processing: { glyph: "…", label: "processing", fill: "ring" },
  open: { glyph: "◇", label: "open, not reviewed", fill: "hollow" },
  "reviewed-earlier": { glyph: "◐", label: "reviewed at an earlier head", fill: "half" },
  "not-opened": { glyph: "○", label: "not opened", fill: "hollow" },
};

interface StackHooks {
  /** Repaint what shows the stack outside the rail. */
  onChange: () => void;
  /** Move this tab to another page of the stack's server. */
  navigate: (path: string) => void;
}

/** `pr` is the layer this page shows, or null on the stack page. */
function init(pr: number | null, hooks: StackHooks): void {
  _enabled = true;
  _pr = pr;
  _payload = _cached();
  _loading = false;
  _error = "";
  _opening = null;
  _openErrors = Object.create(null);
  _onChange = hooks.onChange;
  _navigate = hooks.navigate;
  _rail = null;
}

/** Whether this page belongs to a stack's server. */
function active(): boolean {
  return _enabled;
}

/** Fetch the stack, the layers' statuses and any document. Asks GitHub. */
async function load(): Promise<void> {
  if (!_enabled || _loading) return;
  _loading = true;
  _changed();
  try {
    _adopt(await _request("GET", "/stack"));
    _error = "";
  } catch (e) {
    _error = _message(e);
  }
  _loading = false;
  _changed();
}

/** Re-read the stack from GitHub; the server starts rewriting the
 *  guide when the stack no longer matches it (ADR 0011). */
async function refresh(): Promise<StackRefreshed> {
  const found = await Refresh.post<StackRefreshed>("/stack/refresh");
  // The slot is taken before the server answers, so the answer predates it.
  _adopt({ ...found, generating: found.changed && found.can_generate });
  _error = "";
  _changed();
  return found;
}

/** Move this tab to layer `pr`'s review, mounting it on the server first
 *  (which materialises its run and starts its augmentation). */
async function openLayer(pr: number): Promise<void> {
  if (pr === _pr || _opening !== null) return;
  _opening = pr;
  delete _openErrors[pr];
  _changed();
  try {
    const payload = await _request<{ pr: number; path: string }>("POST", `/open/${pr}`);
    _go(`${payload.path}/`);
  } catch (e) {
    _openErrors[pr] = _message(e);
    _opening = null;
    _changed();
  }
}

function _go(path: string): void {
  if (_navigate === null) throw new Error("Stack navigation before Stack.init");
  _navigate(path);
}

function _adopt(payload: StackPayload): void {
  _payload = payload;
  try {
    sessionStorage.setItem(_CACHE_KEY, JSON.stringify(payload));
  } catch (_) {
    // Storage full or refused: the next page fetches before it draws.
  }
}

function _cached(): StackPayload | null {
  try {
    const raw = sessionStorage.getItem(_CACHE_KEY);
    return raw === null ? null : (JSON.parse(raw) as StackPayload);
  } catch (_) {
    return null;
  }
}

async function _request<T = StackPayload>(method: "GET" | "POST", path: string): Promise<T> {
  const r = await fetch(path, { method, cache: "no-store" });
  const payload = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(payload.error || `${method} ${path} -> ${r.status}`);
  return payload as T;
}

function _message(e: unknown): string {
  return String(e instanceof Error ? e.message : e);
}

function _isGenerating(): boolean {
  return _payload?.generating === true;
}

function _entry(pr: number): StackDocumentLayer | null {
  return _payload?.document?.layers.find((l) => l.number === pr) ?? null;
}

// --- The rail --------------------------------------------------------------

/** Mount the rail as the layout's first cell, with the divider that
 *  sets its expanded width. */
function mountRail(layout: Element): void {
  const rail = _el("aside", "stack-rail");
  rail.setAttribute("aria-label", "Stack");
  _rail = rail;
  layout.prepend(rail);
  const divider = LayoutDividers.create({
    className: "layout-divider-rail",
    label: "Resize the stack rail",
    prefKey: "scr-stack-rail-width",
    bounds: () => ({ min: _RAIL_MIN, max: window.innerWidth * 0.4 }),
    measure: () => rail.getBoundingClientRect().width,
    apply: (w) => { rail.style.flexBasis = w === null ? "" : `${Math.round(w)}px`; },
  });
  rail.insertAdjacentElement("afterend", divider);
  if (!_keysBound) {
    _keysBound = true;
    document.addEventListener("keydown", _onKeydown);
  }
  _renderRail();
}

function _onKeydown(ev: KeyboardEvent): void {
  const tag = ((ev.target as HTMLElement | null)?.tagName || "").toLowerCase();
  if (tag === "input" || tag === "textarea" || ev.metaKey || ev.ctrlKey || ev.altKey) return;
  if (ev.key === "s") {
    _setRailOpen(!_railOpen());
    ev.preventDefault();
  }
}

function _railOpen(): boolean {
  return Prefs.get(_OPEN_PREF) === true;
}

function _setRailOpen(open: boolean): void {
  Prefs.set(_OPEN_PREF, open);
  _renderRail();
}

function _renderRail(): void {
  if (_rail === null) return;
  // The beads are rebuilt; a card anchored to one would be left behind.
  _hideCard();
  const open = _railOpen();
  _rail.classList.toggle("open", open);
  _rail.replaceChildren();
  // The row is what is current, so its mark spans the rail as a layer's does.
  const head = _el("div", `stack-rail-head${_pr === null ? " stack-rail-current" : ""}`);
  head.appendChild(_homeButton(open));
  const toggle = _el("button", "stack-rail-toggle", open ? "‹" : "›");
  toggle.title = open ? "Collapse the stack rail (s)" : "Expand the stack rail (s)";
  toggle.setAttribute("aria-label", toggle.title);
  toggle.setAttribute("aria-expanded", String(open));
  toggle.addEventListener("click", () => _setRailOpen(!open));
  head.appendChild(toggle);
  _rail.appendChild(head);
  if (_payload === null) {
    if (open) _rail.appendChild(_el("p", "stack-rail-note", _loading ? "Reading the stack…" : _error || "No stack yet."));
    return;
  }
  const chain = _el("ol", "stack-rail-chain");
  // The stack grows upward, as a commit graph does: its top layer first.
  for (const [i, layer] of [..._payload.layers.entries()].reverse()) chain.appendChild(_railItem(layer, i + 1, open));
  _rail.appendChild(chain);
}

/** The stack icon: the way to the stack page, carrying the guide's state. */
function _homeButton(open: boolean): HTMLElement {
  const here = _pr === null;
  const btn = _el("button", "stack-rail-home");
  const state = _guideState();
  const label = _payload === null ? "Stack" : `Stack #${_payload.number}`;
  btn.title = `${label} — the stack's own page${state.note ? `\n${state.note}` : ""}`;
  btn.setAttribute("aria-label", btn.title);
  if (here) btn.setAttribute("aria-current", "page");
  btn.addEventListener("click", () => { if (!here) _go("/"); });
  const icon = _el("span", `stack-rail-icon${state.busy ? " stack-bead-ring" : ""}`);
  icon.innerHTML =
    '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor"'
    + ' stroke-width="1.4" stroke-linejoin="round"><path d="M8 2 14 5 8 8 2 5Z"/>'
    + '<path d="M2 8l6 3 6-3"/><path d="M2 11l6 3 6-3"/></svg>';
  btn.appendChild(icon);
  if (state.mark) btn.appendChild(_el("span", "stack-rail-mark", state.mark));
  if (open) btn.appendChild(_el("span", "stack-rail-label", label));
  return btn;
}

/** What the stack icon says about the guide: a moving ring while it is
 *  written, a mark and a sentence when it needs attention. */
function _guideState(): { busy: boolean; mark: string; note: string } {
  if (_isGenerating()) return { busy: true, mark: "", note: "Writing the stack guide…" };
  const failed = _error || _payload?.error;
  if (failed) return { busy: false, mark: "!", note: `The stack guide failed: ${failed}` };
  if (_payload === null) return { busy: false, mark: "", note: "" };
  if (_payload.document === null) {
    return _payload.can_generate
      ? { busy: false, mark: "!", note: "No stack guide yet." }
      : { busy: false, mark: "", note: "" };
  }
  if (_payload.stale) return { busy: false, mark: "!", note: "The stack has moved since its guide was written." };
  return { busy: false, mark: "", note: "" };
}

function _railItem(layer: StackLayer, position: number, open: boolean): HTMLElement {
  const current = layer.number === _pr;
  const li = _el("li", `stack-rail-item${current ? " stack-rail-current" : ""}`);
  const btn = _el("button", "stack-rail-pick");
  const err = _openErrors[layer.number];
  btn.setAttribute("aria-label", _layerLabel(layer, position) + (err ? `\n${err}` : ""));
  if (current) btn.setAttribute("aria-current", "page");
  btn.addEventListener("click", () => void openLayer(layer.number));
  for (const type of ["mouseenter", "focus"]) btn.addEventListener(type, () => _showCard(layer, position, btn));
  for (const type of ["mouseleave", "blur"]) btn.addEventListener(type, _hideCard);
  btn.appendChild(_bead(layer));
  if (open) {
    btn.appendChild(_el("span", "stack-layer-number", `#${layer.number}`));
    btn.appendChild(_el("span", "stack-rail-summary", layer.summary || layer.title));
  }
  li.appendChild(btn);
  if (err && open) li.appendChild(_el("p", "explainer-status explainer-error", err));
  return li;
}

/** Show `layer`'s hover card beside its bead: its row of the stack page
 *  — number, title, status, state, weight and contribution. On the body
 *  rather than in the rail, which clips what overflows it. */
function _showCard(layer: StackLayer, position: number, anchor: HTMLElement): void {
  _hideCard();
  if (_rail === null) return;
  const card = _el("div", "stack-card");
  card.setAttribute("role", "tooltip");
  const entry = _entry(layer.number);
  const row = entry === null ? _layerRow(layer) : _documentRow(entry, layer);
  row.querySelector(".stack-layer-head")?.prepend(_el("span", "stack-card-pos", `${position}.`));
  card.appendChild(row);
  document.body.appendChild(card);
  const at = anchor.getBoundingClientRect();
  const room = window.innerHeight - card.getBoundingClientRect().height - 8;
  card.style.left = `${Math.round(_rail.getBoundingClientRect().right + 8)}px`;
  card.style.top = `${Math.round(Math.max(8, Math.min(at.top - 8, room)))}px`;
  _card = card;
}

function _hideCard(): void {
  _card?.remove();
  _card = null;
}

/** A layer's bead. Fill: how far it has been reviewed. Square: merged or
 *  closed. Size: its review weight, once a guide gives one. */
function _bead(layer: StackLayer): HTMLElement {
  const fill = _opening === layer.number ? "ring" : _STATUSES[layer.status].fill;
  const weight = _entry(layer.number)?.weight ?? "none";
  const shape = layer.state === "open" ? "round" : "square";
  const bead = _el("span", `stack-bead stack-bead-${fill} stack-bead-${shape} stack-bead-w-${weight}`);
  bead.setAttribute("aria-hidden", "true");
  return bead;
}

/** Everything a bead encodes, in words: its accessible name. */
function _layerLabel(layer: StackLayer, position: number): string {
  const lines = [`${position}. #${layer.number} ${layer.title}`];
  const status = _opening === layer.number ? "opening…" : _STATUSES[layer.status].label;
  const bits = [layer.number === _pr ? `this PR, ${status}` : status];
  if (layer.state !== "open") bits.push(layer.state);
  const entry = _entry(layer.number);
  if (entry?.weight) bits.push(`${_WEIGHTS[entry.weight].label} weight`);
  lines.push(bits.join(" · "));
  if (layer.summary) lines.push(layer.summary);
  return lines.join("\n");
}

// --- The stack page --------------------------------------------------------

/** The stack page's title: its number and repository. */
function title(): string {
  if (_payload === null) return "Stack";
  return `Stack #${_payload.number}`;
}

/** The stack page's subtitle. */
function subtitle(): string {
  if (_payload === null) return "";
  const n = _payload.layers.length;
  return `${_payload.repo} · ${n} layer${n === 1 ? "" : "s"}`;
}

/** The stack's document: what it builds, each layer's part, and the
 *  files more than one layer touches. Before a document exists, the
 *  layers by title. */
function renderPage(): HTMLElement {
  const page = _el("article", "explainer stack-guide");
  page.appendChild(_el("h1", "stack-page-title", title()));
  if (_payload === null) {
    if (_loading) page.appendChild(_el("p", "explainer-status", "Reading the stack from GitHub…"));
    if (_error) {
      page.appendChild(_el("p", "explainer-status explainer-error", _error));
      page.appendChild(_button("Try again", () => void load()));
    }
    return page;
  }
  const doc = _payload.document;
  const failed = _error || _payload.error;
  if (_isGenerating()) {
    page.appendChild(_el("p", "explainer-status", `Writing the stack guide over ${_payload.layers.length} layers…`));
  } else if (failed) {
    page.appendChild(_el("p", "explainer-status explainer-error", failed));
    if (_payload.can_generate) page.appendChild(_el("p", "explainer-status", "Refresh tries again."));
  } else if (doc === null) {
    page.appendChild(
      _el(
        "p",
        "explainer-status",
        _payload.can_generate
          ? "No stack guide yet. Refresh writes it."
          : "No stack guide: this server has no LLM backend (--no-augment).",
      ),
    );
  } else if (_payload.stale) {
    page.appendChild(
      _el(
        "p",
        "explainer-status stack-stale",
        _payload.can_generate
          ? "⚠ Stale: the stack has moved since this guide was written (a push, or a layer added or merged). Refresh rewrites it."
          : "⚠ Stale: the stack has moved since this guide was written (a push, or a layer added or merged).",
      ),
    );
  }
  if (doc !== null) {
    page.appendChild(_markdown(doc.arc));
    page.appendChild(_el("h2", "explainer-section-title", "Layers"));
    page.appendChild(_renderLayers(doc, _payload));
    if (doc.revisions.length > 0) page.appendChild(_renderRevisions(doc));
    if (doc.dropped.length > 0) {
      const n = doc.dropped.length;
      const p = _el("p", "explainer-status", `${n} item${n === 1 ? "" : "s"} the model named addressed nothing in the stack and were dropped.`);
      p.title = doc.dropped.join("\n");
      page.appendChild(p);
    }
  } else {
    page.appendChild(_el("h2", "explainer-section-title", "Layers"));
    page.appendChild(_renderBareLayers(_payload));
  }
  return page;
}

function _renderLayers(doc: StackDocument, payload: StackPayload): HTMLElement {
  const now = new Map(payload.layers.map((l) => [l.number, l]));
  const list = _layerList(doc.layers.length);
  for (const entry of [...doc.layers].reverse()) list.appendChild(_documentRow(entry, now.get(entry.number)));
  return list;
}

/** The list of `n` layers, top of the stack first: the stack grows
 *  upward on the page as on the rail, and its rows count down to 1, the
 *  bottom layer. */
function _layerList(n: number): HTMLElement {
  const list = _el("ol", "stack-layers");
  list.setAttribute("reversed", "");
  list.style.counterReset = `stack-layer ${n + 1}`;
  return list;
}

/** A layer's entry in the document: its row, weight, contribution and
 *  what it builds on. `layer` is absent when the stack no longer holds it. */
function _documentRow(entry: StackDocumentLayer, layer: StackLayer | undefined): HTMLElement {
  const li = layer ? _layerRow(layer) : _goneRow(entry);
  const marks = li.querySelector(".stack-layer-marks") ?? _el("div", "stack-layer-marks");
  if (entry.weight) marks.appendChild(_weightBadge(entry));
  if (entry.contribution) li.appendChild(_markdown(entry.contribution, "stack-layer-body"));
  else li.appendChild(_el("p", "explainer-status", "No entry from the model for this layer."));
  if (entry.builds_on.length > 0) {
    li.appendChild(_el("p", "stack-builds-on", `Builds on ${entry.builds_on.map((n) => `#${n}`).join(", ")}`));
  }
  // The marks close the block, on a line of their own: beside the
  // title they take its width and the title wraps.
  if (marks.childElementCount > 0) li.appendChild(marks);
  return li;
}

function _weightBadge(entry: StackDocumentLayer): HTMLElement {
  const w = _WEIGHTS[entry.weight as StackWeight];
  const badge = _el("span", `stack-weight stack-weight-${entry.weight}`, `${w.glyph} ${w.label}`);
  if (entry.weight_reason) badge.title = entry.weight_reason;
  return badge;
}

/** The layers before any document exists: still the way between them. */
function _renderBareLayers(payload: StackPayload): HTMLElement {
  const list = _layerList(payload.layers.length);
  for (const layer of [...payload.layers].reverse()) list.appendChild(_layerRow(layer));
  return list;
}

function _layerRow(layer: StackLayer): HTMLElement {
  const li = _el("li", "stack-layer");
  const head = _el("div", "stack-layer-head");
  head.appendChild(_layerLink(layer.number));
  head.appendChild(_el("span", "stack-layer-title", layer.title));
  li.appendChild(head);
  if (_opening === layer.number) li.appendChild(_el("p", "explainer-status", `Opening #${layer.number}…`));
  const err = _openErrors[layer.number];
  if (err) li.appendChild(_el("p", "explainer-status explainer-error", err));
  const marks = _el("div", "stack-layer-marks");
  marks.appendChild(_statusBadge(layer));
  if (layer.state !== "open") marks.appendChild(_el("span", "stack-layer-state", layer.state));
  li.appendChild(marks);
  return li;
}

/** `#n`, as the way to that layer's review. */
function _layerLink(pr: number): HTMLElement {
  const link = _el("button", "stack-layer-open", `#${pr}`);
  link.title = `Review #${pr}`;
  link.addEventListener("click", () => void openLayer(pr));
  return link;
}

function _statusBadge(layer: StackLayer): HTMLElement {
  const s = _STATUSES[layer.status];
  return _el("span", `stack-status stack-status-${layer.status}`, `${s.glyph} ${s.label}`);
}

/** A layer the document names that the stack no longer holds. */
function _goneRow(entry: StackDocumentLayer): HTMLElement {
  const li = _el("li", "stack-layer");
  const head = _el("div", "stack-layer-head");
  head.appendChild(_el("span", "stack-layer-number", `#${entry.number}`));
  head.appendChild(_el("span", "stack-layer-title", entry.title));
  li.appendChild(head);
  const marks = _el("div", "stack-layer-marks");
  marks.appendChild(_el("span", "stack-layer-state", "no longer in the stack"));
  li.appendChild(marks);
  return li;
}

function _renderRevisions(doc: StackDocument): HTMLElement {
  const wrap = _el("div", "stack-revisions");
  wrap.appendChild(_el("h2", "explainer-section-title", "Files more than one layer touches"));
  const list = _el("ul", "stack-revision-list");
  for (const r of doc.revisions) {
    const li = _el("li", "stack-revision");
    const head = _el("div", "stack-layer-head");
    head.appendChild(_el("span", "stack-revision-path", r.path));
    const relation = r.relation === null ? "unlabelled" : r.relation === "replaces" ? "later layers replace" : "later layers extend";
    head.appendChild(_el("span", `stack-relation stack-relation-${r.relation ?? "none"}`, relation));
    li.appendChild(head);
    li.appendChild(_el("p", "stack-revision-layers", r.layers.map((n) => `#${n}`).join(" → ")));
    if (r.note) li.appendChild(_markdown(r.note, "stack-layer-body"));
    list.appendChild(li);
  }
  wrap.appendChild(list);
  return wrap;
}

// --- A layer's slice -------------------------------------------------------

const SECTION_ANCHOR = "stack-slice";

/** This layer's part of the stack document, for the top of its
 *  overview: what it contributes, how closely to read it, what it builds
 *  on, and which of its files other layers also change. Null on the
 *  stack page, and until the document has an entry for this layer. */
function renderSlice(): HTMLElement | null {
  if (_pr === null || _payload === null) return null;
  const entry = _entry(_pr);
  const doc = _payload.document;
  if (entry === null || doc === null || entry.contribution === null) return null;
  const at = _payload.layers.findIndex((l) => l.number === _pr);
  const section = _el("section", "explainer-section stack-slice");
  section.id = SECTION_ANCHOR;
  const where = at < 0 ? "" : ` · layer ${at + 1} of ${_payload.layers.length}`;
  section.appendChild(_el("h2", "explainer-section-title", `In stack #${_payload.number}${where}`));
  if (_payload.stale) {
    section.appendChild(_el("p", "explainer-status stack-stale", "⚠ The stack has moved since this was written."));
  }
  const head = _el("div", "stack-layer-head");
  if (entry.weight) {
    head.appendChild(_weightBadge(entry));
    if (entry.weight_reason) head.appendChild(_el("span", "stack-slice-reason", entry.weight_reason));
  }
  section.appendChild(head);
  section.appendChild(_markdown(entry.contribution));
  if (entry.builds_on.length > 0) {
    const p = _el("p", "stack-builds-on", "Builds on ");
    entry.builds_on.forEach((n, i) => {
      if (i > 0) p.appendChild(document.createTextNode(", "));
      p.appendChild(_layerLink(n));
    });
    section.appendChild(p);
  }
  const shared = doc.revisions.filter((r) => r.layers.includes(_pr as number));
  if (shared.length > 0) {
    section.appendChild(_el("h3", "explainer-subsection-title", "Files other layers also change"));
    const list = _el("ul", "stack-revision-list");
    for (const r of shared) list.appendChild(_sliceRevision(r, _pr));
    section.appendChild(list);
  }
  return section;
}

/** A shared file from this layer's side: who changed it below, and what
 *  the layers above do to this layer's change. */
function _sliceRevision(r: StackDocumentRevision, pr: number): HTMLElement {
  const li = _el("li", "stack-revision");
  const head = _el("div", "stack-layer-head");
  head.appendChild(_el("span", "stack-revision-path", r.path));
  li.appendChild(head);
  const at = r.layers.indexOf(pr);
  const earlier = r.layers.slice(0, at);
  const later = r.layers.slice(at + 1);
  const line = _el("p", "stack-slice-relation");
  const verb = r.relation === "replaces" ? "replace" : r.relation === "extends" ? "extend" : "also change";
  const add = (text: string, layers: number[]): void => {
    line.appendChild(document.createTextNode(text));
    layers.forEach((n, i) => {
      if (i > 0) line.appendChild(document.createTextNode(", "));
      line.appendChild(_layerLink(n));
    });
  };
  if (later.length > 0) {
    add("Later: ", later);
    line.appendChild(document.createTextNode(later.length === 1 ? ` ${verb}s this.` : ` ${verb} this.`));
  }
  if (earlier.length > 0) {
    if (later.length > 0) line.appendChild(document.createTextNode(" "));
    add("Earlier: changed by ", earlier);
    line.appendChild(document.createTextNode("."));
  }
  li.appendChild(line);
  if (r.note) li.appendChild(_markdown(r.note, "stack-layer-body"));
  return li;
}

function _markdown(text: string, className = "explainer-body"): HTMLElement {
  const div = _el("div", className);
  renderMarkdown(div, text);
  return div;
}

function _button(label: string, onClick: () => void): HTMLElement {
  const btn = _el("button", "explainer-generate", label);
  btn.addEventListener("click", onClick);
  return btn;
}

/** Scroll the slice into view — the sidebar's entry for it. */
function reveal(): void {
  document.getElementById(SECTION_ANCHOR)?.scrollIntoView({ block: "start" });
}

function _changed(): void {
  _renderRail();
  _onChange?.();
}

function _el(tag: string, className: string | null, text?: string): HTMLElement {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}

export const Stack = {
  init,
  active,
  load,
  refresh,
  openLayer,
  mountRail,
  title,
  subtitle,
  renderPage,
  renderSlice,
  reveal,
};
