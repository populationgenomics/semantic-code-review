// The palette (ADR 0012): the comments carried from an earlier head
// that have no line at this one.
//
// A button at the end of the top bar, shown only while there is
// something to place, opens a panel of cards. Each card shows a comment
// (its replies under it) and the code it was written on. A card is
// placed by dragging it onto a line of the diff, or with its form: file,
// side, line. Placed, it is an ordinary comment at that line; until
// then it is never sent and Submit is refused.

interface PaletteHooks {
  /** Every comment as the store holds it now. */
  comments: () => ReviewerComment[];
  /** The diff's file paths, for the form. */
  files: () => string[];
  /** Give a comment a line. Resolves with the server's refusal, or null. */
  place: (id: string, file: string, side: "old" | "new", line: number) => Promise<string | null>;
  remove: (id: string) => Promise<void>;
  saveBody: (id: string, body: string) => Promise<void>;
}

let _hooks: PaletteHooks | null = null;
let _button: HTMLButtonElement | null = null;
let _panel: HTMLElement | null = null;
let _open = false;
/** The card being dragged; `dataTransfer` is not readable during dragover. */
let _dragging: string | null = null;
/** Per card: the open form (`place` or `edit`) and the last refusal. */
const _forms: Record<string, "place" | "edit"> = Object.create(null);
const _errors: Record<string, string> = Object.create(null);

function _el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

/** Mount the button at the end of `bar` and the drop targets on `app`. */
function install(bar: Element, app: HTMLElement, hooks: PaletteHooks): void {
  _hooks = hooks;
  _open = false;
  _dragging = null;
  const button = _el("button", "palette-btn hidden");
  button.id = "palette-btn";
  button.setAttribute("aria-haspopup", "dialog");
  button.addEventListener("click", () => {
    _open = !_open;
    refresh();
  });
  bar.appendChild(button);
  _button = button;
  const panel = _el("div", "palette-panel hidden");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Comments to place");
  document.body.appendChild(panel);
  _panel = panel;
  app.addEventListener("dragover", (e) => {
    const row = _dragging === null ? null : _rowOf(e.target);
    if (row === null) return;
    e.preventDefault();
    _mark(row);
  });
  app.addEventListener("dragleave", () => _mark(null));
  app.addEventListener("drop", (e) => {
    const id = _dragging;
    const target = id === null ? null : _lineOf(e.target);
    _mark(null);
    if (id === null || target === null) return;
    e.preventDefault();
    void _place(id, target.file, target.side, target.line);
  });
}

/** The unplaced threads: each root with its replies. */
function _threads(): Array<{ root: ReviewerComment; replies: ReviewerComment[] }> {
  if (_hooks === null) return [];
  const waiting = _hooks.comments().filter((c) => c.unplaced === true);
  const ids = new Set(waiting.map((c) => c.id));
  const rootOf = (c: ReviewerComment): ReviewerComment => {
    let cur = c;
    const seen = new Set<string>();
    while (cur.in_reply_to_id && ids.has(cur.in_reply_to_id) && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = waiting.find((w) => w.id === cur.in_reply_to_id)!;
    }
    return cur;
  };
  const roots = waiting.filter((c) => rootOf(c).id === c.id);
  roots.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return roots.map((root) => ({
    root,
    replies: waiting.filter((c) => c.id !== root.id && rootOf(c).id === root.id).sort((a, b) => a.created_at - b.created_at),
  }));
}

/** How many threads wait to be placed. */
function count(): number {
  return _threads().length;
}

/** Open the panel: what Submit's refusal points at. */
function open(): void {
  _open = true;
  refresh();
}

/** Repaint the button and the panel from the store. */
function refresh(): void {
  if (_button === null || _panel === null) return;
  const threads = _threads();
  const n = threads.length;
  if (n === 0) _open = false;
  _button.classList.toggle("hidden", n === 0);
  _button.textContent = `⚑ ${n} to place`;
  _button.title = `${n} comment${n === 1 ? "" : "s"} carried from an earlier head ${n === 1 ? "has" : "have"} no line here`;
  _button.setAttribute("aria-expanded", String(_open));
  _panel.classList.toggle("hidden", !_open);
  if (!_open) {
    _panel.replaceChildren();
    return;
  }
  const lead = _el(
    "p",
    "palette-lead",
    "Written on an earlier head; their lines are not in this one. Drag a card onto a line, or use Place. Submit waits until none are left.",
  );
  _panel.replaceChildren(lead, ...threads.map((t) => _card(t.root, t.replies)));
}

function _card(root: ReviewerComment, replies: ReviewerComment[]): HTMLElement {
  const card = _el("article", "palette-card");
  card.dataset.commentId = root.id;
  card.draggable = true;
  card.addEventListener("dragstart", (e) => {
    _dragging = root.id;
    e.dataTransfer?.setData("text/plain", root.body);
  });
  card.addEventListener("dragend", () => {
    _dragging = null;
    _mark(null);
  });
  const head = _el("header", "palette-card-head");
  head.appendChild(_el("code", "palette-where", `${root.file}:${root.origin?.line ?? root.line}`));
  head.appendChild(_el("span", "palette-state", _stateOf(root)));
  card.appendChild(head);
  if (root.origin) card.appendChild(_origin(root.origin));
  else card.appendChild(_el("p", "palette-no-origin", "The code it was written on could not be read."));
  if (_forms[root.id] === "edit") card.appendChild(_editForm(root));
  else card.appendChild(_el("p", "palette-body", root.body));
  for (const reply of replies) card.appendChild(_el("p", "palette-body palette-reply", `↳ ${reply.body}`));
  if (_errors[root.id]) card.appendChild(_el("p", "palette-error", `✕ ${_errors[root.id]}`));
  if (_forms[root.id] === "place") card.appendChild(_placeForm(root));
  card.appendChild(_actions(root));
  return card;
}

function _stateOf(c: ReviewerComment): string {
  return (c.deliveries ?? 0) > 0 ? "in your pending review" : "draft";
}

/** The code the comment was written on, its own line marked by a sign
 *  as well as a tint. */
function _origin(origin: CommentOrigin): HTMLElement {
  const pre = _el("pre", "palette-origin");
  origin.lines.forEach((text, i) => {
    const line = _el("span", i === origin.index ? "palette-origin-line palette-origin-here" : "palette-origin-line");
    line.appendChild(_el("span", "palette-origin-mark", i === origin.index ? "▶" : " "));
    line.appendChild(_el("span", "palette-origin-no", String(origin.line - origin.index + i)));
    line.appendChild(document.createTextNode(` ${text}\n`));
    pre.appendChild(line);
  });
  return pre;
}

function _actions(root: ReviewerComment): HTMLElement {
  const row = _el("div", "palette-actions");
  const toggle = (label: string, form: "place" | "edit"): HTMLButtonElement => {
    const btn = _el("button", "palette-action", _forms[root.id] === form ? "Cancel" : label);
    btn.addEventListener("click", () => {
      if (_forms[root.id] === form) delete _forms[root.id];
      else _forms[root.id] = form;
      refresh();
    });
    return btn;
  };
  row.appendChild(toggle("Place…", "place"));
  row.appendChild(toggle("Edit", "edit"));
  const del = _el("button", "palette-action palette-delete", "Delete");
  del.addEventListener("click", () => {
    if (_hooks === null) return;
    void _hooks.remove(root.id).then(refresh);
  });
  row.appendChild(del);
  return row;
}

/** The keyboard's way to place: file, side, line. */
function _placeForm(root: ReviewerComment): HTMLElement {
  const form = _el("form", "palette-place");
  const file = _el("select", "palette-file");
  file.setAttribute("aria-label", "File");
  const files = _hooks?.files() ?? [];
  for (const path of files) {
    const option = _el("option", "", path);
    option.value = path;
    file.appendChild(option);
  }
  if (files.includes(root.file)) file.value = root.file;
  const side = _el("select", "palette-side");
  side.setAttribute("aria-label", "Side");
  for (const [value, label] of [["new", "new side"], ["old", "old side"]]) {
    const option = _el("option", "", label);
    option.value = value;
    side.appendChild(option);
  }
  side.value = root.side;
  const line = _el("input", "palette-line");
  line.type = "number";
  line.min = "1";
  line.required = true;
  line.placeholder = "line";
  line.setAttribute("aria-label", "Line");
  const go = _el("button", "palette-action palette-go", "Place");
  go.type = "submit";
  form.append(file, side, line, go);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const n = parseInt(line.value, 10);
    if (isNaN(n) || n < 1 || !file.value) return;
    void _place(root.id, file.value, side.value as "old" | "new", n);
  });
  return form;
}

function _editForm(root: ReviewerComment): HTMLElement {
  const form = _el("form", "palette-edit");
  const text = _el("textarea", "palette-text");
  text.value = root.body;
  text.setAttribute("aria-label", "Comment");
  const save = _el("button", "palette-action", "Save");
  save.type = "submit";
  form.append(text, save);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (_hooks === null || !text.value.trim()) return;
    delete _forms[root.id];
    void _hooks.saveBody(root.id, text.value).then(refresh);
  });
  return form;
}

async function _place(id: string, file: string, side: "old" | "new", line: number): Promise<void> {
  if (_hooks === null) return;
  const refusal = await _hooks.place(id, file, side, line);
  if (refusal === null) {
    delete _errors[id];
    delete _forms[id];
  } else {
    _errors[id] = refusal;
  }
  refresh();
}

// --- Drop targets: the diff's line rows -------------------------------------

function _rowOf(target: EventTarget | null): HTMLElement | null {
  return _lineOf(target)?.row ?? null;
}

/** The line a point in the diff means: the line-number cell under it,
 *  else the one before the code cell under it, else the row's new side. */
function _lineOf(target: EventTarget | null): { row: HTMLElement; file: string; side: "old" | "new"; line: number } | null {
  if (!(target instanceof Element)) return null;
  const row = target.closest(".row");
  if (!(row instanceof HTMLElement)) return null;
  const usable = (el: Element | null): el is HTMLElement =>
    el instanceof HTMLElement && el.classList.contains("cell-lineno") && !el.classList.contains("empty");
  let cell: Element | null = target.closest(".cell-lineno");
  if (!usable(cell)) {
    cell = target;
    while (cell !== null && cell.parentElement !== row) cell = cell.parentElement;
    while (cell !== null && !usable(cell)) cell = cell.previousElementSibling;
  }
  if (!usable(cell)) {
    const cells = [...row.querySelectorAll(".cell-lineno")].filter(usable);
    cell = cells[cells.length - 1] ?? null;
  }
  if (!usable(cell)) return null;
  const line = parseInt((cell.textContent || "").trim(), 10);
  const file = row.closest(".file")?.querySelector(".file-path")?.textContent || "";
  if (isNaN(line) || !file) return null;
  return { row, file, side: cell.classList.contains("cell-lineno-old") ? "old" : "new", line };
}

function _mark(row: HTMLElement | null): void {
  document.querySelectorAll(".palette-drop").forEach((el) => {
    if (el !== row) el.classList.remove("palette-drop");
  });
  row?.classList.add("palette-drop");
}

export const Palette = { install, refresh, open, count };
export type { PaletteHooks };
