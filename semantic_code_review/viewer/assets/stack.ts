// Stack document (ADR 0010) — the account of the GitHub stack this PR is
// a layer of, shown at the top of overview mode.
//
// Owns the stack payload (`GET /stack`: the layers as GitHub reports them
// now, the shared document, whether it is stale), generating it
// (`POST /stack`, press-triggered), taking it off the SSE bus when
// another tab — of this layer or any other — paid for it, and opening a
// sibling layer's review (`POST /stack/open/<pr>`).
//
// Model text (arc, contributions, notes) goes through the shared
// markdown-it + DOMPurify path, as the explainer's prose does. A layer's
// weight is carried by a glyph and a word, never by colour alone.

import { renderMarkdown } from "./console_render";

let _endpoint = "";
let _pr: number | null = null;
let _enabled = false;
let _payload: StackPayload | null = null;
let _phase: "idle" | "loading" | "generating" | "error" = "idle";
let _error = "";
let _onChange: (() => void) | null = null;
// Per layer: the error from the last attempt to open it, shown beside it.
let _openErrors: Record<number, string> = Object.create(null);

const _WEIGHTS: Record<StackWeight, { glyph: string; label: string }> = {
  core: { glyph: "●", label: "core" },
  supporting: { glyph: "◐", label: "supporting" },
  mechanical: { glyph: "○", label: "mechanical" },
};

function init(endpoint: string, data: ViewerData, onChange: () => void): void {
  _endpoint = endpoint;
  _enabled = data.stack === true;
  _pr = data.pr.number ?? null;
  _payload = null;
  _phase = "idle";
  _error = "";
  _openErrors = Object.create(null);
  _onChange = onChange;
}

/** Whether this run is a stack layer, so overview mode shows the section. */
function active(): boolean {
  return _enabled;
}

/** True until the first `load` has been asked for: overview mode loads
 *  the stack on its first paint, and an error is not retried on repaint. */
function needsLoad(): boolean {
  return _enabled && _payload === null && _phase === "idle";
}

/** Fetch the stack and any document. Asks GitHub, so it runs on entering
 *  overview mode rather than at boot. */
async function load(): Promise<void> {
  if (!_enabled || _phase === "loading") return;
  _phase = "loading";
  _changed();
  try {
    const r = await fetch(`${_endpoint}/stack`, { cache: "no-store" });
    const payload = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(payload.error || `GET /stack -> ${r.status}`);
    _payload = payload as StackPayload;
    _phase = "idle";
  } catch (e) {
    _phase = "error";
    _error = String(e instanceof Error ? e.message : e);
  }
  _changed();
}

async function generate(): Promise<void> {
  if (_phase === "generating") return;
  _phase = "generating";
  _changed();
  try {
    const r = await fetch(`${_endpoint}/stack`, { method: "POST" });
    const payload = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(payload.error || `POST /stack -> ${r.status}`);
    _payload = payload as StackPayload;
    _phase = "idle";
  } catch (e) {
    _phase = "error";
    _error = String(e instanceof Error ? e.message : e);
  }
  _changed();
}

/** Another tab generated the document; adopt it rather than pay again. */
function onEvent(payload: StackPayload): void {
  _payload = payload;
  if (_phase !== "generating") _phase = "idle";
  _changed();
}

/** Open a sibling layer's review in a new tab. The tab is opened inside
 *  the click, before the server answers, so a popup blocker sees a user
 *  gesture; it is pointed at the viewer once the server has started. */
async function openLayer(pr: number): Promise<void> {
  const tab = window.open("about:blank", "_blank");
  delete _openErrors[pr];
  try {
    const r = await fetch(`${_endpoint}/stack/open/${pr}`, { method: "POST" });
    const payload = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(payload.error || `POST /stack/open/${pr} -> ${r.status}`);
    if (tab) tab.location.href = payload.url;
    else window.location.href = payload.url;
  } catch (e) {
    if (tab) tab.close();
    _openErrors[pr] = String(e instanceof Error ? e.message : e);
    _changed();
  }
}

// --- Rendering -------------------------------------------------------------

/** The section placed above the explainer's document. */
function renderSection(): HTMLElement {
  const section = _el("section", "explainer-section stack-guide");
  section.id = SECTION_ANCHOR;
  section.appendChild(_el("h2", "explainer-section-title", _title()));
  if (_phase === "loading" && _payload === null) {
    section.appendChild(_el("p", "explainer-status", "Reading the stack from GitHub…"));
    return section;
  }
  if (_phase === "error") {
    section.appendChild(_el("p", "explainer-status explainer-error", _error));
    section.appendChild(_button(_payload === null ? "Try again" : "Retry", () => void (_payload ? generate() : load())));
  }
  if (_payload === null) return section;
  const doc = _payload.document;
  if (_phase === "generating") {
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
    const p = _el(
      "p",
      "explainer-status stack-stale",
      "⚠ Stale: the stack has moved since this guide was written (a push, or a layer added or merged).",
    );
    section.appendChild(p);
    if (_payload.can_generate) section.appendChild(_button("Regenerate", () => void generate()));
  }
  if (doc !== null) {
    section.appendChild(_markdown(doc.arc));
    section.appendChild(_renderLayers(doc));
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

function _renderLayers(doc: StackDocument): HTMLElement {
  const list = _el("ol", "stack-layers");
  for (const layer of doc.layers) {
    const li = _layerRow(layer.number, layer.title, layer.state);
    if (layer.weight) {
      const w = _WEIGHTS[layer.weight];
      const badge = _el("span", `stack-weight stack-weight-${layer.weight}`, `${w.glyph} ${w.label}`);
      if (layer.weight_reason) badge.title = layer.weight_reason;
      li.querySelector(".stack-layer-head")?.appendChild(badge);
    }
    if (layer.contribution) li.appendChild(_markdown(layer.contribution, "stack-layer-body"));
    else li.appendChild(_el("p", "explainer-status", "No entry from the model for this layer."));
    if (layer.builds_on.length > 0) {
      li.appendChild(_el("p", "stack-builds-on", `Builds on ${layer.builds_on.map((n) => `#${n}`).join(", ")}`));
    }
    list.appendChild(li);
  }
  return list;
}

/** The layers before any document exists: still the way between them. */
function _renderBareLayers(payload: StackPayload): HTMLElement {
  const list = _el("ol", "stack-layers");
  for (const layer of payload.layers) list.appendChild(_layerRow(layer.number, layer.title, layer.state));
  return list;
}

function _layerRow(number: number, title: string, state: string): HTMLElement {
  const li = _el("li", "stack-layer");
  const head = _el("div", "stack-layer-head");
  if (number === _pr) {
    li.classList.add("stack-layer-current");
    head.appendChild(_el("span", "stack-layer-number", `#${number}`));
    head.appendChild(_el("span", "stack-layer-title", title));
    head.appendChild(_el("span", "stack-layer-here", "▶ this PR"));
  } else {
    const link = _el("button", "stack-layer-open", `#${number}`);
    link.title = `Open the review of #${number}`;
    link.addEventListener("click", () => void openLayer(number));
    head.appendChild(link);
    head.appendChild(_el("span", "stack-layer-title", title));
  }
  if (state !== "open") head.appendChild(_el("span", "stack-layer-state", state));
  li.appendChild(head);
  const err = _openErrors[number];
  if (err) li.appendChild(_el("p", "explainer-status explainer-error", err));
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
  needsLoad,
  load,
  generate,
  onEvent,
  openLayer,
  renderSection,
  reveal,
  label,
};
