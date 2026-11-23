// A GitHub stack (ADR 0010): the layer picker in the top bar, and the
// stack guide at the top of overview mode.
//
// The stack's server mounts each layer's session at `/pr/<n>` and serves
// the stack routes at its root, outside any mount: `GET /stack` (the
// layers as GitHub reports them now, each one's review status, the
// shared document and whether it is stale), `POST /stack` (generate the
// document, press-triggered) and `POST /stack/open/<n>` (mount a layer,
// starting its augmentation). Opening a layer moves this tab to its
// mount; the server is the same, so nothing is spawned.
//
// Model text (arc, contributions, notes) goes through the shared
// markdown-it + DOMPurify path, as the explainer's prose does. A layer's
// weight and status are each carried by a glyph and a word, never by
// colour alone.

import { renderMarkdown } from "./console_render";

let _pr: number | null = null;
let _enabled = false;
let _payload: StackPayload | null = null;
let _loading = false;
let _generating = false;
let _error = "";
let _onChange: (() => void) | null = null;
let _navigate: ((path: string) => void) | null = null;
// The layer being opened, while its run is materialised.
let _opening: number | null = null;
// Per layer: the error from the last attempt to open it, shown beside it.
let _openErrors: Record<number, string> = Object.create(null);
let _picker: HTMLElement | null = null;
let _menuOpen = false;

const _WEIGHTS: Record<StackWeight, { glyph: string; label: string }> = {
  core: { glyph: "●", label: "core" },
  supporting: { glyph: "◐", label: "supporting" },
  mechanical: { glyph: "○", label: "mechanical" },
};

const _STATUSES: Record<StackLayerStatus, { glyph: string; label: string }> = {
  reviewed: { glyph: "✓", label: "reviewed" },
  processing: { glyph: "…", label: "processing" },
  open: { glyph: "◇", label: "open" },
  "not-opened": { glyph: "○", label: "not opened" },
};

interface StackHooks {
  /** Repaint what shows the stack outside the picker. */
  onChange: () => void;
  /** Move this tab to another layer's page. */
  navigate: (path: string) => void;
}

function init(data: ViewerData, hooks: StackHooks): void {
  _enabled = data.stack === true;
  _pr = data.pr.number ?? null;
  _payload = null;
  _loading = false;
  _generating = false;
  _error = "";
  _opening = null;
  _openErrors = Object.create(null);
  _onChange = hooks.onChange;
  _navigate = hooks.navigate;
  _picker = null;
  _menuOpen = false;
}

/** Whether this run is a stack layer, so overview mode shows the section. */
function active(): boolean {
  return _enabled;
}

/** Fetch the stack, the layers' statuses and any document. Asks GitHub. */
async function load(): Promise<void> {
  if (!_enabled || _loading) return;
  _loading = true;
  _changed();
  try {
    _payload = await _request("GET", "/stack");
    _error = "";
  } catch (e) {
    _error = _message(e);
  }
  _loading = false;
  _changed();
}

async function generate(): Promise<void> {
  if (_generating) return;
  _generating = true;
  _error = "";
  _changed();
  try {
    _payload = await _request("POST", "/stack");
  } catch (e) {
    _error = _message(e);
  }
  _generating = false;
  _changed();
}

/** A tab of this or another layer generated the document; adopt it
 *  rather than pay again. */
function onEvent(payload: StackPayload): void {
  _payload = payload;
  _changed();
}

/** Move this tab to layer `pr`'s review, mounting it on the server first
 *  (which materialises its run and starts its augmentation). */
async function openLayer(pr: number): Promise<void> {
  if (pr === _pr || _opening !== null) return;
  _opening = pr;
  delete _openErrors[pr];
  _changed();
  try {
    const payload = await _request<{ pr: number; path: string }>("POST", `/stack/open/${pr}`);
    if (_navigate === null) throw new Error("Stack.openLayer before Stack.init");
    _navigate(`${payload.path}/`);
  } catch (e) {
    _openErrors[pr] = _message(e);
    _opening = null;
    _changed();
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

// --- The layer picker ------------------------------------------------------

/** Mount the picker in the top bar, after the PR title. */
function mountPicker(bar: Element): void {
  _picker = _el("div", "stack-picker");
  const title = bar.querySelector(".pr-title");
  bar.insertBefore(_picker, title ? title.nextSibling : bar.firstChild);
  // The dispatch path, not the target: a click inside repaints the
  // picker, detaching its target before the click reaches the document.
  document.addEventListener("click", (ev) => {
    if (_menuOpen && _picker && !ev.composedPath().includes(_picker)) _setMenu(false);
  });
  document.addEventListener("keydown", (ev) => {
    if (_menuOpen && ev.key === "Escape") _setMenu(false);
  });
  _renderPicker();
}

function _setMenu(open: boolean): void {
  _menuOpen = open;
  _renderPicker();
}

function _renderPicker(): void {
  if (_picker === null) return;
  _picker.replaceChildren();
  const toggle = _el("button", "stack-picker-toggle", `${_position()} ▾`);
  toggle.setAttribute("aria-haspopup", "listbox");
  toggle.setAttribute("aria-expanded", String(_menuOpen));
  toggle.title = "Move to another layer of the stack";
  toggle.addEventListener("click", () => _setMenu(!_menuOpen));
  _picker.appendChild(toggle);
  if (!_menuOpen) return;
  const menu = _el("div", "stack-picker-menu");
  if (_payload === null) {
    menu.appendChild(_el("p", "stack-picker-note", _loading ? "Reading the stack from GitHub…" : _error || "No stack yet."));
    _picker.appendChild(menu);
    return;
  }
  menu.appendChild(_el("div", "stack-picker-head", `Stack #${_payload.number} · bottom to top`));
  const list = _el("ol", "stack-picker-list");
  list.setAttribute("role", "listbox");
  _payload.layers.forEach((layer, i) => list.appendChild(_pickerItem(layer, i + 1)));
  menu.appendChild(list);
  _picker.appendChild(menu);
}

function _pickerItem(layer: StackLayer, position: number): HTMLElement {
  const current = layer.number === _pr;
  const li = _el("li", `stack-picker-item${current ? " stack-picker-current" : ""}`);
  li.setAttribute("role", "option");
  li.setAttribute("aria-selected", String(current));
  const btn = _el("button", "stack-picker-pick");
  btn.title = current ? "This PR" : `Review #${layer.number}`;
  btn.addEventListener("click", () => {
    if (current) _setMenu(false);
    else void openLayer(layer.number);
  });
  const head = _el("div", "stack-picker-line");
  head.appendChild(_el("span", "stack-picker-pos", String(position)));
  head.appendChild(_el("span", "stack-layer-number", `#${layer.number}`));
  head.appendChild(_el("span", "stack-picker-title", layer.title));
  if (layer.state !== "open") head.appendChild(_el("span", "stack-layer-state", layer.state));
  head.appendChild(current ? _el("span", "stack-layer-here", "▶ this PR") : _statusBadge(layer));
  btn.appendChild(head);
  if (layer.summary) btn.appendChild(_el("div", "stack-picker-summary", layer.summary));
  if (_opening === layer.number) btn.appendChild(_el("div", "stack-picker-summary", `Opening #${layer.number}…`));
  li.appendChild(btn);
  const err = _openErrors[layer.number];
  if (err) li.appendChild(_el("p", "explainer-status explainer-error", err));
  return li;
}

function _statusBadge(layer: StackLayer): HTMLElement {
  const s = _STATUSES[layer.status];
  return _el("span", `stack-status stack-status-${layer.status}`, `${s.glyph} ${s.label}`);
}

/** "Layer 6 of 18", or "Stack" before the stack has been read. */
function _position(): string {
  if (_payload === null) return "Stack";
  const at = _payload.layers.findIndex((l) => l.number === _pr);
  return at < 0 ? `Stack #${_payload.number}` : `Layer ${at + 1} of ${_payload.layers.length}`;
}

// --- The stack guide -------------------------------------------------------

/** The section placed above the explainer's document. */
function renderSection(): HTMLElement {
  const section = _el("section", "explainer-section stack-guide");
  section.id = SECTION_ANCHOR;
  section.appendChild(_el("h2", "explainer-section-title", _title()));
  if (_payload === null) {
    if (_loading) section.appendChild(_el("p", "explainer-status", "Reading the stack from GitHub…"));
    if (_error) {
      section.appendChild(_el("p", "explainer-status explainer-error", _error));
      section.appendChild(_button("Try again", () => void load()));
    }
    return section;
  }
  const doc = _payload.document;
  if (_error) {
    section.appendChild(_el("p", "explainer-status explainer-error", _error));
    if (_payload.can_generate) section.appendChild(_button("Retry", () => void generate()));
  }
  if (_generating) {
    section.appendChild(
      _el("p", "explainer-status", `Writing the stack guide over ${_payload.layers.length} layers…`),
    );
  } else if (doc === null) {
    section.appendChild(
      _el(
        "p",
        "explainer-status",
        "No stack guide yet. One model call over every layer's description and hunk headers"
          + " says what the stack builds and which layers carry it.",
      ),
    );
    if (_payload.can_generate) section.appendChild(_button("Generate stack guide", () => void generate()));
  } else if (_payload.stale) {
    section.appendChild(
      _el(
        "p",
        "explainer-status stack-stale",
        "⚠ Stale: the stack has moved since this guide was written (a push, or a layer added or merged).",
      ),
    );
    if (_payload.can_generate) section.appendChild(_button("Regenerate", () => void generate()));
  }
  if (doc !== null) {
    section.appendChild(_markdown(doc.arc));
    section.appendChild(_renderLayers(doc, _payload));
    if (doc.revisions.length > 0) section.appendChild(_renderRevisions(doc));
    if (doc.dropped.length > 0) {
      const n = doc.dropped.length;
      const p = _el("p", "explainer-status", `${n} item${n === 1 ? "" : "s"} the model named addressed nothing in the stack and were dropped.`);
      p.title = doc.dropped.join("\n");
      section.appendChild(p);
    }
  } else {
    section.appendChild(_renderBareLayers(_payload));
  }
  return section;
}

const SECTION_ANCHOR = "stack-guide";

function _title(): string {
  if (_payload === null) return "Stack";
  const at = _payload.layers.findIndex((l) => l.number === _pr);
  const where = at < 0 ? "" : ` · this PR is layer ${at + 1} of ${_payload.layers.length}`;
  return `Stack #${_payload.number}${where}`;
}

function _renderLayers(doc: StackDocument, payload: StackPayload): HTMLElement {
  const now = new Map(payload.layers.map((l) => [l.number, l]));
  const list = _el("ol", "stack-layers");
  for (const entry of doc.layers) {
    const layer = now.get(entry.number);
    const li = layer ? _layerRow(layer) : _goneRow(entry);
    if (entry.weight) {
      const w = _WEIGHTS[entry.weight];
      const badge = _el("span", `stack-weight stack-weight-${entry.weight}`, `${w.glyph} ${w.label}`);
      if (entry.weight_reason) badge.title = entry.weight_reason;
      li.querySelector(".stack-layer-head")?.appendChild(badge);
    }
    if (entry.contribution) li.appendChild(_markdown(entry.contribution, "stack-layer-body"));
    else li.appendChild(_el("p", "explainer-status", "No entry from the model for this layer."));
    if (entry.builds_on.length > 0) {
      li.appendChild(_el("p", "stack-builds-on", `Builds on ${entry.builds_on.map((n) => `#${n}`).join(", ")}`));
    }
    list.appendChild(li);
  }
  return list;
}

/** The layers before any document exists: still the way between them. */
function _renderBareLayers(payload: StackPayload): HTMLElement {
  const list = _el("ol", "stack-layers");
  for (const layer of payload.layers) list.appendChild(_layerRow(layer));
  return list;
}

function _layerRow(layer: StackLayer): HTMLElement {
  const li = _el("li", "stack-layer");
  const head = _el("div", "stack-layer-head");
  if (layer.number === _pr) {
    li.classList.add("stack-layer-current");
    head.appendChild(_el("span", "stack-layer-number", `#${layer.number}`));
    head.appendChild(_el("span", "stack-layer-title", layer.title));
    head.appendChild(_el("span", "stack-layer-here", "▶ this PR"));
  } else {
    const link = _el("button", "stack-layer-open", `#${layer.number}`);
    link.title = `Review #${layer.number}`;
    link.addEventListener("click", () => void openLayer(layer.number));
    head.appendChild(link);
    head.appendChild(_el("span", "stack-layer-title", layer.title));
    head.appendChild(_statusBadge(layer));
  }
  if (layer.state !== "open") head.appendChild(_el("span", "stack-layer-state", layer.state));
  li.appendChild(head);
  if (_opening === layer.number) li.appendChild(_el("p", "explainer-status", `Opening #${layer.number}…`));
  const err = _openErrors[layer.number];
  if (err) li.appendChild(_el("p", "explainer-status explainer-error", err));
  return li;
}

/** A layer the document names that the stack no longer holds. */
function _goneRow(entry: StackDocumentLayer): HTMLElement {
  const li = _el("li", "stack-layer");
  const head = _el("div", "stack-layer-head");
  head.appendChild(_el("span", "stack-layer-number", `#${entry.number}`));
  head.appendChild(_el("span", "stack-layer-title", entry.title));
  head.appendChild(_el("span", "stack-layer-state", "no longer in the stack"));
  li.appendChild(head);
  return li;
}

function _renderRevisions(doc: StackDocument): HTMLElement {
  const wrap = _el("div", "stack-revisions");
  wrap.appendChild(_el("h3", "explainer-subsection-title", "Files more than one layer touches"));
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

/** Scroll the section into view — the sidebar's Stack entry. */
function reveal(): void {
  document.getElementById(SECTION_ANCHOR)?.scrollIntoView({ block: "start" });
}

/** The sidebar entry's label. */
function label(): string {
  return _payload === null ? "Stack" : `Stack #${_payload.number}`;
}

function _changed(): void {
  _renderPicker();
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
  generate,
  onEvent,
  openLayer,
  mountPicker,
  renderSection,
  reveal,
  label,
};
