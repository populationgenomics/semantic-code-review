// Reviewer comments — line-anchored, round-tripped via the live
// review server's `/comments` routes. Storage strategy lives
// in `comment_store.ts`; this module owns the gutter, the editor,
// the per-comment lifecycle chrome (ADR 0009: badge and Send), and
// the DOM re-attach pass.
//
// Each comment is anchored to {file, side, line}; the gutter
// click-handler opens an inline editor, save persists the comment
// through the store, re-rendering re-attaches the existing rows via
// renderAll(). A `comment` / `comment-deleted` SSE frame arrives
// through `onRemote` / `onRemoved`, so every tab follows the store.
//
import { Annotations, type AnnotationHandle } from "./annotations";
import { type CommentStore, makeNoopStore, makeServerStore } from "./comment_store";

// --- State ---------------------------------------------------------------

// Picked once at init(); never re-resolved. Until init runs, every
// op short-circuits to a no-op store so jsdom unit tests that don't
// bother to init() don't crash on stray click-handlers.
let _store: CommentStore = makeNoopStore();

// Who the comments are for. Set at init from /data.json. Every local
// comment carries its lifecycle badge and a draft carries Send in both
// modes; the badge's words are the counterpart's — a comment GitHub
// holds is *pending* (in the pending review), one Claude holds is
// *delivered* — and only GitHub's threads can be resolved from here.
let _counterpart: Counterpart | null = null;

// Threads whose resolve is in flight, by thread id: the toggle is
// disabled while GitHub answers, and the row shows the refusal after.
const _resolveErrors = new Map<string, string>();

// Per-session override of resolved-thread collapse state. Thread ids
// the user has manually expanded sit here; clicking the header again
// removes the override so the thread re-collapses.
const _expandedResolved = new Set<string>();

// Fired after every store mutation or load. Boot wires this so the
// sidebar can refresh per-file comment counts and the renderer its
// manifests without comments.ts importing either (mutual imports kept
// off the boot path).
let _onChange: (() => void) | null = null;

function _sessionEndpoint(): string {
  // The review server always injects this meta tag; a missing tag is a
  // broken shell, not a serverless mode, so fail loud rather than
  // silently diverting comments somewhere they'd be lost.
  const m = document.querySelector('meta[name="scr-session-endpoint"]');
  if (!m) throw new Error("scr-session-endpoint meta tag missing");
  return m.getAttribute("content") || "";  // "" = same origin
}

function _el(tag: string, className: string | null, text?: string): HTMLElement {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}

// --- Public API ----------------------------------------------------------

interface InitOptions {
  /** Who the comments are for — `/data.json`'s `counterpart`. */
  counterpart: Counterpart;
  /** Notified after the initial load completes and after every
   *  store change — a save, delete, promotion or Send here, or a frame
   *  from the server. The sidebar refreshes its per-file counts, the
   *  renderer the manifests hidden content carries, and the send bar
   *  its draft count, without comments.ts importing any of them. */
  onChange?: () => void;
}

function init(opts: InitOptions): void {
  _onChange = opts.onChange ?? null;
  _counterpart = opts.counterpart;
  _store = makeServerStore(_sessionEndpoint());
  const app = document.getElementById("app");
  if (app) _installGutter(app);
  _store.load().then(() => {
    renderAll();
    _onChange?.();
  });
}

/** Snapshot of currently-known comments. Read-only consumers (e.g.
 *  the sidebar's per-file counters) should treat the returned array
 *  as immutable. */
function getAll(): ReviewerComment[] {
  return _store.getAll();
}

// --- The lifecycle (ADR 0009) -------------------------------------------

/** A local comment's state towards the counterpart. A comment the viewer
 *  built itself and the server has not yet answered for is a draft. */
function _deliveryOf(c: ReviewerComment): Delivery {
  return c.delivery ?? "draft";
}

function _isDraft(c: ReviewerComment): boolean {
  return !_isIngested(c) && _deliveryOf(c) === "draft" && c.unplaced !== true;
}

/** Give an unplaced comment a line (ADR 0012); its replies go with it.
 *  Resolves with the server's refusal, or null. */
async function place(id: string, file: string, side: "old" | "new", line: number): Promise<string | null> {
  const refusal = await _store.place(id, file, side, line);
  if (refusal === null) {
    renderAll();
    _onChange?.();
  }
  return refusal;
}

/** Delete a comment from outside its row (the palette). */
async function remove(id: string): Promise<void> {
  await _store.delete(id);
  _onChange?.();
}

/** Replace a comment's text from outside its row (the palette). */
async function saveBody(id: string, body: string): Promise<void> {
  const c = _store.getAll().find((x) => x.id === id);
  if (!c) return;
  await _store.save({ ...c, body });
  _onChange?.();
}

/** How many drafts await a Send — the count beside *Send all*. */
function draftCount(): number {
  return _store.getAll().filter(_isDraft).length;
}

/** Send every draft as one batch. */
function sendAll(): Promise<void> {
  return _store.sendAll().then(() => {
    renderAll();
    _onChange?.();
  });
}

/** PR mode: deliver every unsent comment again. The comments' new
 *  states arrive as `comment` frames; this returns the review's. */
function retry(): Promise<PendingReviewState | null> {
  return _store.retry();
}

/** PR mode: publish the pending review. What it held turns upstream
 *  through `comment` frames. */
function submit(event: ReviewEvent, body: string): Promise<SubmitOutcome> {
  return _store.submit(event, body);
}

/** PR mode: re-derive the pending review from GitHub before showing what
 *  Submit would publish. The comments' new states arrive as `comment`
 *  frames; the store here is repainted so the list reads from it. */
function reconcile(): Promise<ReconcileResponse | null> {
  return _store.reconcile().then((result) => {
    renderAll();
    _onChange?.();
    return result;
  });
}

/** The server states a comment (a `comment` SSE frame): another tab's
 *  edit, a Send landing as delivered, Claude's reply. */
function onRemote(c: ReviewerComment): void {
  _store.apply(c);
  renderAll();
  _onChange?.();
}

/** The server says a comment is gone (a `comment-deleted` frame). */
function onRemoved(id: string): void {
  const gone = _store.getAll().find((c) => c.id === id);
  _store.remove(id);
  if (gone) {
    const ln = _displayLine(gone);
    // Its anchor may now hold nothing, which renderAll would not touch.
    if (ln != null) _removeReviewerCommentRowsFor({ file: gone.file, side: gone.side, line: ln });
  }
  renderAll();
  _onChange?.();
}

/** The badge's text, the class that shapes it, and the title behind it.
 *  Text carries the state; colour only reinforces it (never colour
 *  alone). The words are the counterpart's: towards GitHub a delivered
 *  comment is *pending* (held by the pending review until Submit), a
 *  refused one *unsent*, and an edit needs no re-send — it is sent again
 *  the moment it is saved. */
function _badgeFor(c: ReviewerComment): { label: string; state: string; title: string } {
  const delivery = _deliveryOf(c);
  if (_counterpart === "github") {
    if (delivery === "delivered") return { label: "pending", state: "delivered", title: "In your pending review on GitHub" };
    if (delivery === "sent" && c.send_error) {
      return { label: "unsent", state: "unsent", title: `GitHub refused it; retried on the next Send and every 30 s — ${c.send_error}` };
    }
    if (delivery === "sent" || (c.deliveries ?? 0) > 0) return { label: "sending", state: "sent", title: "On its way to your pending review" };
    return { label: "draft", state: "draft", title: "Yours only; Send adds it to your pending review" };
  }
  if (delivery === "draft" && (c.deliveries ?? 0) > 0) {
    return { label: "needs re-send", state: "resend", title: "Edited since Claude saw it; Send delivers it as revised" };
  }
  const titles: Record<Delivery, string> = {
    draft: "Yours only; Send hands it to Claude",
    sent: "Sent; Claude has not taken it yet",
    delivered: "Claude has it",
  };
  return { label: delivery, state: delivery, title: titles[delivery] };
}

/** One thread as a fold's manifest lists it (ADR 0008: hidden content
 *  is a manifest): where it is, whether it is settled, and the first
 *  line of what it says. */
export interface ThreadSummary {
  /** The thread's id — its root comment's, and the `data-thread-id` of
   *  its rendered row. */
  id: string;
  side: "old" | "new";
  /** The line the thread is shown on: the root's display line (its
   *  propagated `head_line` for an ingested comment). */
  line: number;
  /** The root comment's first non-blank line. */
  text: string;
  resolved: boolean;
  /** The annotation id the root was promoted from, or null. */
  derivedFrom: string | null;
}

/** Every thread on `file` with a line to show on, grouped as `renderAll`
 *  groups them: by anchor, then by reply chain. Ordered by line, the
 *  old side before the new on a tie. */
function threadsFor(file: string): ThreadSummary[] {
  const byAnchor = new Map<string, { side: "old" | "new"; line: number; comments: ReviewerComment[] }>();
  for (const c of _store.getAll()) {
    if (c.file !== file) continue;
    const ln = _displayLine(c);
    if (ln == null) continue;
    const k = `${c.side}|${ln}`;
    let bucket = byAnchor.get(k);
    if (!bucket) byAnchor.set(k, bucket = { side: c.side, line: ln, comments: [] });
    bucket.comments.push(c);
  }
  const out: ThreadSummary[] = [];
  for (const { side, line, comments } of byAnchor.values()) {
    for (const thread of _buildThreads(comments)) {
      const root = thread.entries[0];
      out.push({
        id: thread.id, side, line,
        text: _firstLine(root.body), resolved: _isThreadResolved(thread),
        derivedFrom: root.derived_from ?? null,
      });
    }
  }
  return out.sort((a, b) => a.line - b.line || (a.side === b.side ? 0 : a.side === "old" ? -1 : 1));
}

/** One comment the pending review holds, as the Submit chooser lists
 *  what it would publish: the label row's summary (its own first line,
 *  its thread's id and state) and the reply relation. */
export interface PendingSummary {
  file: string;
  thread: ThreadSummary;
  isReply: boolean;
  /** The first line of what a reply answers, or null for a root. */
  parentText: string | null;
  body: string;
}

/** Every local comment GitHub holds in the pending review, thread by
 *  thread in file and line order (the old side before the new on a tie),
 *  each root followed by its replies in the order written. */
function pendingSummaries(): PendingSummary[] {
  const all = _store.getAll();
  const byId = new Map(all.map((c) => [c.id, c] as const));
  const rootOf = (c: ReviewerComment): ReviewerComment => {
    let cur = c;
    const seen = new Set<string>();
    while (cur.in_reply_to_id && byId.has(cur.in_reply_to_id) && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = byId.get(cur.in_reply_to_id)!;
    }
    return cur;
  };
  const pending = all.filter((c) => !_isIngested(c) && _deliveryOf(c) === "delivered");
  type Keyed = PendingSummary & { rootLine: number; rootSide: string; rootCreated: number; created: number };
  const out: Keyed[] = [];
  for (const c of pending) {
    const ln = _displayLine(c);
    if (ln == null) continue;
    const root = rootOf(c);
    const parent = c.in_reply_to_id ? byId.get(c.in_reply_to_id) : undefined;
    out.push({
      file: c.file,
      thread: {
        id: root.id, side: c.side, line: ln, text: _firstLine(c.body),
        resolved: Boolean(root.thread_resolved), derivedFrom: c.derived_from ?? null,
      },
      isReply: Boolean(parent),
      parentText: parent ? _firstLine(parent.body) : null,
      body: c.body,
      rootLine: _displayLine(root) ?? ln,
      rootSide: root.side,
      rootCreated: root.created_at || 0,
      created: c.created_at || 0,
    });
  }
  out.sort((a, b) =>
    a.file.localeCompare(b.file) || a.rootLine - b.rootLine
    || (a.rootSide === b.rootSide ? 0 : a.rootSide === "old" ? -1 : 1)
    || a.rootCreated - b.rootCreated || a.thread.id.localeCompare(b.thread.id)
    || Number(a.isReply) - Number(b.isReply) || a.created - b.created);
  return out.map(({ rootLine: _l, rootSide: _s, rootCreated: _r, created: _c, ...summary }) => summary);
}

function _firstLine(body: string): string {
  for (const line of String(body || "").split("\n")) {
    if (line.trim()) return line.trim();
  }
  return "";
}

/** True iff a local comment has been promoted from the given LLM
 *  annotation id. The renderer uses this to hide annotations that have
 *  already been turned into comments — keeps a re-augment from
 *  resurrecting them. */
function isPromoted(annotationId: string): boolean {
  if (!annotationId) return false;
  for (const c of _store.getAll()) {
    if (c.derived_from === annotationId) return true;
  }
  return false;
}

/** One-click promote: save a local comment with the observation's body
 *  immediately and detach what the observation showed as. No mid-flight
 *  editor — a smell often lives in a folded hunk header where there's no
 *  row to anchor an inline editor on, and the user can edit/delete via
 *  the comment's normal edit affordance once it's saved. `derivedFrom`
 *  is the observation's stable id: a smell's (`<owner>:smell:<tag>`) or
 *  a span's, for its intent. */
function promote(opts: {
  derivedFrom: string;
  file: string;
  side: "old" | "new";
  line: number;
  body: string;
}): void {
  const id = `c-${Math.random().toString(36).slice(2, 10)}`;
  const now = Date.now() / 1000;
  const c: ReviewerComment = {
    id, file: opts.file, side: opts.side, line: opts.line, body: opts.body,
    created_at: now, updated_at: now,
    derived_from: opts.derivedFrom,
  };
  _store.save(c).then(() => {
    _removeAnnotationByDerivedId(opts.derivedFrom);
    renderAll();
    _onChange?.();
  });
}

/** The line in the *currently rendered* head-side diff that a
 *  comment should attach to. For ingested comments propagated through
 *  to head_sha this is the post-propagation `head_line`; for everything
 *  else it's the comment's original `line`. Returns null when the
 *  anchor can't be placed at any head row (file_gone /
 *  commit_unavailable) and for a comment carried from an earlier head
 *  with no line here (the palette shows those) — skipped during render. */
function _displayLine(c: ReviewerComment): number | null {
  if (c.unplaced === true) return null;
  if (c.anchor_status === "file_gone" || c.anchor_status === "commit_unavailable") {
    return null;
  }
  if (c.head_line != null) return c.head_line;
  return c.line;
}

/** Re-attach comment rows for the currently-rendered DOM. Called
 *  from render() after every full re-render so saved comments
 *  survive. No-op when there are no comments to render. */
function renderAll(): void {
  const all = _store.getAll();
  // Strip any LLM annotation rows whose source has been promoted to a
  // local comment. Diff rendering runs before /comments resolves on
  // the first paint, so promoted-on-load observations need this
  // sweep to disappear — render-time isPromoted() returns false then.
  for (const c of all) {
    if (c.derived_from) _removeAnnotationByDerivedId(c.derived_from);
  }
  if (all.length === 0) return;
  const byAnchor: Record<string, ReviewerComment[]> = Object.create(null);
  for (const c of all) {
    const ln = _displayLine(c);
    if (ln == null) continue;
    const k = `${c.file}|${c.side}|${ln}`;
    (byAnchor[k] ||= []).push(c);
  }
  document.querySelectorAll(".file").forEach((fileEl) => {
    const pathEl = fileEl.querySelector(".file-path");
    const filePath = pathEl ? (pathEl.textContent || "") : "";
    fileEl.querySelectorAll(".row").forEach((row) => {
      const linenoCell = row.children[0] as HTMLElement | undefined;
      if (!linenoCell || !linenoCell.classList.contains("cell-lineno")) return;
      if (linenoCell.classList.contains("empty")) return;
      const side: "old" | "new" =
        linenoCell.classList.contains("cell-lineno-old") ? "old" : "new";
      const n = parseInt((linenoCell.textContent || "").trim(), 10);
      if (isNaN(n)) return;
      const relevant = byAnchor[`${filePath}|${side}|${n}`];
      if (!relevant) return;
      _refreshForAnchor(row as HTMLElement, { file: filePath, side, line: n });
    });
  });
}

// --- Anchor lookup ------------------------------------------------------

function _commentsFor(file: string, side: "old" | "new", line: number): ReviewerComment[] {
  return _store.getAll().filter(
    (c) => c.file === file && c.side === side && _displayLine(c) === line,
  );
}

// --- Gutter affordance + click-to-comment ------------------------------

function _installGutter(appEl: HTMLElement): void {
  appEl.addEventListener("click", (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    const cell = target.closest(".cell-lineno") as HTMLElement | null;
    if (!cell || cell.classList.contains("empty")) return;
    const row = cell.parentElement;
    if (!row || !row.classList.contains("row")) return;
    const side: "old" | "new" =
      cell.classList.contains("cell-lineno-old") ? "old" : "new";
    const line = parseInt((cell.textContent || "").trim(), 10);
    if (isNaN(line)) return;
    const fileEl = row.closest(".file") as HTMLElement | null;
    const pathEl = fileEl && fileEl.querySelector(".file-path");
    const filePath = pathEl ? (pathEl.textContent || "") : "";
    _openEditor({ rowEl: row as HTMLElement, side, line, file: filePath });
    e.stopPropagation();
  });
}

// --- Editor + display row ----------------------------------------------

interface EditorOpts {
  rowEl: HTMLElement;
  side: "old" | "new";
  line: number;
  file: string;
  existing?: ReviewerComment;
  /** When set, the new comment is saved as a reply (in_reply_to_id pinned
   *  to this id). Ignored for edits of an existing comment. */
  replyTo?: string | null;
}

function _openEditor({ rowEl, side, line, file, existing, replyTo }: EditorOpts): void {
  const bodyWrap = _el("div", "comment-editor-body");
  const ta = _el("textarea", "comment-editor-input") as HTMLTextAreaElement;
  ta.rows = 1;
  ta.placeholder = existing
    ? "Edit comment… (Enter to save, Shift-Enter for newline, Esc to cancel)"
    : replyTo
      ? "Write a reply… (Enter to save, Shift-Enter for newline, Esc to cancel)"
      : "Write a comment… (Enter to save, Shift-Enter for newline, Esc to cancel)";
  ta.value = existing ? existing.body : "";
  bodyWrap.appendChild(ta);
  const bar = _el("div", "comment-editor-bar");
  const save = _el("button", "comment-btn comment-btn-save",
                   existing ? "Update" : (replyTo ? "Reply" : "Save"));
  const cancel = _el("button", "comment-btn comment-btn-cancel", "Cancel");
  bar.appendChild(save);
  bar.appendChild(cancel);
  bodyWrap.appendChild(bar);

  const handle = Annotations.attach({
    anchor: rowEl,
    shadowAnchor: (rowEl as { _scrPair?: HTMLElement | null })._scrPair || null,
    variant: "comment",
    content: bodyWrap,
    onInsert: (el) => {
      el.classList.add("annot-editor");
      const box = el.querySelector(".annot-box");
      if (box) box.classList.add("comment-editor-box");
    },
  });

  function autosize(): void {
    ta.style.height = "auto";
    ta.style.height = ta.scrollHeight + "px";
  }
  function close(): void { handle.remove(); }
  function submit(): void {
    const body = ta.value.trim();
    if (!body) { close(); return; }
    const id = (existing && existing.id) || `c-${Math.random().toString(36).slice(2, 10)}`;
    const now = Date.now() / 1000;
    const c: ReviewerComment = {
      id, file, side, line, body,
      created_at: existing ? existing.created_at : now,
      updated_at: now,
      in_reply_to_id: existing
        ? existing.in_reply_to_id ?? null
        : (replyTo ?? null),
      derived_from: existing ? existing.derived_from ?? null : null,
    };
    _store.save(c).then(() => {
      close();
      _refreshForAnchor(rowEl, { file, side, line });
      _onChange?.();
    });
  }

  save.addEventListener("click", (e) => { e.stopPropagation(); submit(); });
  cancel.addEventListener("click", (e) => { e.stopPropagation(); close(); });
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); }
    else if (e.key === "Escape") { e.preventDefault(); close(); }
    e.stopPropagation();
  });
  ta.addEventListener("input", autosize);
  requestAnimationFrame(() => {
    autosize();
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  });
}

// --- Rendered-mode block anchors ---------------------------------------
//
// Rendered markdown blocks (ADR 0004 slice 2) aren't diff rows, so the
// gutter click-handler and renderAll()'s `.row` walk can't reach them.
// rendered.ts drives its own add-affordance and re-attach through these,
// reusing the same editor, store, and thread chrome. A block anchors on
// its first source line; display gathers every comment whose (possibly
// propagated) line falls within the block's span, so a comment authored
// mid-block in text mode still shows on the block that contains it.

/** Open the comment editor anchored on a rendered-mode block. */
function openBlockEditor(opts: {
  anchorEl: HTMLElement; file: string; side: "old" | "new"; line: number;
}): void {
  _openEditor({
    rowEl: opts.anchorEl, side: opts.side, line: opts.line, file: opts.file,
  });
}

/** (Re-)attach comment threads for a rendered-mode block. Threads whose
 *  display line lies in [startLine, endLine] hang beneath the block. */
function attachBlockThreads(opts: {
  anchorEl: HTMLElement; file: string; side: "old" | "new";
  startLine: number; endLine: number;
}): void {
  _removeReviewerCommentRowsInRange(opts.file, opts.side, opts.startLine, opts.endLine);
  const inRange = _store.getAll().filter((c) => {
    if (c.file !== opts.file || c.side !== opts.side) return false;
    const ln = _displayLine(c);
    return ln != null && ln >= opts.startLine && ln <= opts.endLine;
  });
  for (const thread of _buildThreads(inRange)) {
    const root = thread.entries[0];
    _buildThreadRow(
      thread, { file: opts.file, side: opts.side, line: root.line }, opts.anchorEl,
    );
  }
}

/** Not the reviewer's: ingested from GitHub, or Claude's reply. Read-only
 *  either way, and outside the lifecycle. */
function _isIngested(comment: ReviewerComment): boolean {
  return (comment.source || "local") !== "local";
}

function _isClaude(comment: ReviewerComment): boolean {
  return comment.source === "claude";
}

// --- Thread building ----------------------------------------------------

/** A thread is one root comment plus its replies in chronological order.
 *  Local comments and ingested comments are grouped together when the
 *  reply chain matches up — a local reply to an ingested root joins
 *  that thread rather than starting its own. */
interface Thread {
  /** Identity of the thread for DOM lookup + remove. */
  id: string;
  /** Root + replies, in display order (root first). */
  entries: ReviewerComment[];
}

function _buildThreads(comments: ReviewerComment[]): Thread[] {
  // Sort by creation time so iteration order matches display order.
  const sorted = [...comments].sort(
    (a, b) => (a.created_at || 0) - (b.created_at || 0),
  );
  const byId = new Map<string, ReviewerComment>();
  for (const c of sorted) byId.set(c.id, c);

  /** Walk up the reply chain to find the thread's effective root.
   *  An in_reply_to_id pointing outside this anchor's set is treated
   *  as no parent — the comment becomes its own root. */
  function rootIdOf(c: ReviewerComment): string {
    let cur = c;
    const seen = new Set<string>();
    while (cur.in_reply_to_id && byId.has(cur.in_reply_to_id) && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = byId.get(cur.in_reply_to_id)!;
    }
    return cur.id;
  }

  const groups = new Map<string, ReviewerComment[]>();
  for (const c of sorted) {
    const k = rootIdOf(c);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(c);
  }
  return Array.from(groups, ([id, entries]) => ({ id, entries }));
}

// --- Per-entry chrome --------------------------------------------------

function _anchorChipText(c: ReviewerComment): string | null {
  // Carried from an earlier head and placed by its line's text (ADR 0012).
  if (c.origin && c.unplaced !== true) return `moved from line ${c.origin.line}`;
  switch (c.anchor_status) {
    case "shifted":
      return `was line ${c.line}`;
    case "orphaned": {
      const sha = (c.commit_id || "").slice(0, 7);
      return sha ? `line removed since ${sha}` : "line removed";
    }
    case "file_gone": {
      const sha = (c.commit_id || "").slice(0, 7);
      return sha ? `file removed since ${sha}` : "file removed";
    }
    case "commit_unavailable":
      return "commit unavailable";
    default:
      return null;
  }
}

function _buildEntryHeader(c: ReviewerComment, isRoot: boolean): HTMLElement | null {
  const chipText = isRoot ? _anchorChipText(c) : null;
  if (!c.author && !chipText) return null;
  const header = _el("div", "comment-header");
  if (c.author_avatar_url) {
    const avatar = document.createElement("img");
    avatar.className = "comment-avatar";
    avatar.src = c.author_avatar_url;
    avatar.alt = "";
    avatar.referrerPolicy = "no-referrer";
    header.appendChild(avatar);
  }
  if (_isClaude(c)) {
    // Claude's label is the name, not a handle: there is no account behind it.
    header.appendChild(_el("span", "comment-author comment-author-claude", c.author || "claude"));
  } else if (c.author) {
    header.appendChild(_el("span", "comment-author", `@${c.author}`));
  }
  if (chipText) {
    const chip = _el("span", `comment-anchor-chip chip-${c.anchor_status ?? "moved"}`, chipText);
    header.appendChild(chip);
  }
  if (c.html_url) {
    const link = document.createElement("a");
    link.className = "comment-permalink";
    link.href = c.html_url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.title = "open on GitHub";
    link.textContent = "↗";
    header.appendChild(link);
  }
  return header;
}

function _buildEntryBody(c: ReviewerComment): HTMLElement {
  const body = _el("div", "comment-body");
  if (c.body_html) {
    body.classList.add("comment-body-html");
    body.innerHTML = c.body_html;
  } else {
    body.textContent = c.body;
  }
  return body;
}

interface EntryActions {
  onEdit: () => void;
  onDelete: () => void;
  onSend: () => void;
  /** Set on the thread's last entry alone: Reply belongs to the thread,
   *  and sits in one row with the entry's own buttons rather than under
   *  a rule of its own. */
  onReply?: () => void;
  /** Also the thread's, on its last entry: controls after Reply (PR
   *  mode's Resolve) and a notice beneath the row (a refused resolve). */
  trailing?: HTMLElement[];
  notice?: HTMLElement | null;
}

function _buildEntry(c: ReviewerComment, isReply: boolean, actions: EntryActions): HTMLElement {
  const entry = _el("div", "comment-thread-entry");
  if (isReply) entry.classList.add("comment-thread-reply");
  if (_isIngested(c)) entry.classList.add("comment-thread-entry-ingested");
  if (_isClaude(c)) entry.classList.add("comment-thread-entry-claude");
  entry.dataset.commentId = c.id;

  // Anchor chip is only meaningful on the thread root — every entry
  // in a thread shares the same commit_id/anchor_status, so chipping
  // each one is just noise.
  const header = _buildEntryHeader(c, !isReply);
  if (header) entry.appendChild(header);
  entry.appendChild(_buildEntryBody(c));

  const bar = _el("div", "comment-actions");
  if (!_isIngested(c)) {
    // The lifecycle chrome: where the comment stands towards the
    // counterpart, and Send while it is a draft. The badge sits first so
    // the state reads before the actions on it.
    const badge = _badgeFor(c);
    const badgeEl = _el("span", `comment-badge comment-badge-${badge.state}`, badge.label);
    badgeEl.dataset.delivery = badge.state;
    badgeEl.title = badge.title;
    bar.appendChild(badgeEl);
    if (_isDraft(c) && (_counterpart === "claude" || (c.deliveries ?? 0) === 0)) {
      const sendBtn = _el("button", "comment-btn comment-btn-send", "Send");
      sendBtn.title = _counterpart === "github"
        ? "Add this comment to your pending review on GitHub"
        : badge.state === "resend"
          ? "Send the edited comment to Claude again"
          : "Send this comment to Claude now";
      sendBtn.addEventListener("click", (e) => { e.stopPropagation(); actions.onSend(); });
      bar.appendChild(sendBtn);
    }
    const editBtn = _el("button", "comment-btn comment-btn-edit", "edit");
    const delBtn = _el("button", "comment-btn comment-btn-del", "delete");
    bar.appendChild(editBtn);
    bar.appendChild(delBtn);
    editBtn.addEventListener("click", (e) => { e.stopPropagation(); actions.onEdit(); });
    delBtn.addEventListener("click", (e) => { e.stopPropagation(); actions.onDelete(); });
  }
  if (actions.onReply) {
    const reply = _el("button", "comment-btn comment-btn-reply", "Reply");
    reply.addEventListener("click", (e) => { e.stopPropagation(); actions.onReply!(); });
    bar.appendChild(reply);
  }
  for (const control of actions.trailing ?? []) bar.appendChild(control);
  if (bar.childElementCount) entry.appendChild(bar);
  if (c.notice) {
    // What happened to the comment on GitHub's side (its pending twin was
    // deleted there): text, not colour, under the row it concerns.
    const notice = _el("p", "comment-notice", c.notice);
    notice.setAttribute("role", "alert");
    entry.appendChild(notice);
  }
  if (actions.notice) entry.appendChild(actions.notice);
  return entry;
}

// --- Thread row --------------------------------------------------------

function _isThreadResolved(thread: Thread): boolean {
  // Resolution is denormalised onto every member, but the root's flag is
  // the canonical one — a local reply that re-opens the thread doesn't
  // carry the flag, and we still want to honour it.
  return Boolean(thread.entries[0]?.thread_resolved);
}

function _buildThreadRow(
  thread: Thread, anchor: Anchor, anchorRowEl: HTMLElement,
): AnnotationHandle {
  const root = thread.entries[0];
  // Reply target: prefer an ingested root so a reply nests on GitHub
  // if we ever post it back. For local-only threads the root id is
  // still the right anchor for in-session grouping.
  const replyTarget = thread.entries.find(_isIngested)?.id ?? root.id;
  const ingestedThread = thread.entries.some(_isIngested);
  const resolved = _isThreadResolved(thread);
  const expanded = !resolved || _expandedResolved.has(thread.id);

  const container = _el("div", "comment-thread");
  if (resolved) container.classList.add("comment-thread-resolved");

  let handle: AnnotationHandle | null = null;
  const refresh = (): void => {
    handle?.remove();
    _refreshForAnchor(anchorRowEl, anchor);
  };

  if (resolved) {
    // Collapsed header sits at the top of every resolved thread; the
    // body below is hidden until the user expands it.
    const header = _buildResolvedHeader(thread, expanded, () => {
      if (_expandedResolved.has(thread.id)) _expandedResolved.delete(thread.id);
      else _expandedResolved.add(thread.id);
      refresh();
    });
    container.appendChild(header);
  }

  if (expanded) {
    // A reply is how the reviewer follows up: on an ingested thread it
    // nests on GitHub; with Claude as the counterpart it is an ordinary
    // draft they Send, delivered as `reply`. It sits on the last entry's
    // row of buttons.
    const canReply = ingestedThread || _counterpart === "claude";
    const onReply = (): void => {
      handle?.remove();
      _openEditor({
        rowEl: anchorRowEl, side: anchor.side, line: anchor.line,
        file: anchor.file, replyTo: replyTarget,
      });
    };
    thread.entries.forEach((c, idx) => {
      const last = idx === thread.entries.length - 1;
      const entry = _buildEntry(c, idx > 0, {
        onEdit: () => {
          handle?.remove();
          _openEditor({
            rowEl: anchorRowEl, side: c.side, line: c.line,
            file: c.file, existing: c,
          });
        },
        onDelete: () => _store.delete(c.id).then(() => { refresh(); _onChange?.(); }),
        onSend: () => _store.send(c.id).then(() => { refresh(); _onChange?.(); }),
        onReply: canReply && last ? onReply : undefined,
        // Resolving is GitHub's: an upstream thread flips there at once,
        // as GitHub's own UI does; a thread still in the pending review
        // cannot be resolved until the review is submitted.
        trailing: last && _counterpart === "github" ? [_buildResolveButton(thread, root, resolved, refresh)] : [],
        notice: last && _counterpart === "github" ? _resolveNotice(thread.id) : null,
      });
      container.appendChild(entry);
    });
  }

  handle = Annotations.attach({
    anchor: anchorRowEl,
    shadowAnchor: (anchorRowEl as { _scrPair?: HTMLElement | null })._scrPair || null,
    variant: "comment",
    content: container,
    onInsert: (elRoot) => {
      elRoot.dataset.threadId = thread.id;
      elRoot.dataset.anchorKey = _anchorKey(anchor);
      if (ingestedThread) elRoot.classList.add("annot-comment-ingested");
      if (resolved) elRoot.classList.add("annot-comment-resolved");
      if (resolved && !expanded) elRoot.classList.add("annot-comment-collapsed");
      const box = elRoot.querySelector(".annot-box");
      if (box) box.classList.add("comment-display");
    },
  });
  return handle;
}

/** Resolve / Unresolve for a thread in PR mode. The flip is optimistic —
 *  every member takes the new flag and the row repaints — and reverts
 *  with the refusal shown when GitHub says no. */
/** The last refused resolve on a thread, as a line under its row. */
function _resolveNotice(threadId: string): HTMLElement | null {
  const error = _resolveErrors.get(threadId);
  if (!error) return null;
  const line = _el("p", "comment-thread-error", error);
  line.setAttribute("role", "alert");
  return line;
}

function _buildResolveButton(
  thread: Thread, root: ReviewerComment, resolved: boolean, refresh: () => void,
): HTMLElement {
  const button = _el("button", "comment-btn comment-btn-resolve", resolved ? "Unresolve" : "Resolve");
  if (!_isIngested(root)) {
    button.setAttribute("disabled", "");
    button.title = "A thread in your pending review cannot be resolved on GitHub until the review is submitted";
    return button;
  }
  button.title = resolved ? "Reopen this thread on GitHub" : "Resolve this thread on GitHub";
  button.addEventListener("click", (e) => {
    e.stopPropagation();
    const flag = !resolved;
    const before = thread.entries.map((c) => [c.id, c.thread_resolved ?? false] as const);
    for (const c of thread.entries) _store.apply({ ...c, thread_resolved: flag });
    _resolveErrors.delete(thread.id);
    refresh();
    _onChange?.();
    _store.resolve(root.id, flag).then((error) => {
      if (error === null) return;
      for (const [id, was] of before) {
        const c = _store.getAll().find((k) => k.id === id);
        if (c) _store.apply({ ...c, thread_resolved: was });
      }
      _resolveErrors.set(thread.id, `GitHub refused: ${error}`);
      refresh();
      _onChange?.();
    });
  });
  return button;
}

function _buildResolvedHeader(
  thread: Thread, expanded: boolean, onToggle: () => void,
): HTMLElement {
  const header = _el("button", "comment-thread-resolved-header");
  header.setAttribute("type", "button");
  const chev = _el("span", "comment-thread-chev", expanded ? "▾" : "▸");
  header.appendChild(chev);
  header.appendChild(_el("span", "comment-thread-resolved-tag", "✓ Resolved"));
  const n = thread.entries.length;
  const noun = n === 1 ? "comment" : "comments";
  const root = thread.entries[0];
  const meta = root.author ? `${n} ${noun} · @${root.author}` : `${n} ${noun}`;
  header.appendChild(_el("span", "comment-thread-resolved-meta", meta));
  header.addEventListener("click", (e) => {
    e.stopPropagation();
    onToggle();
  });
  return header;
}

interface Anchor { file: string; side: "old" | "new"; line: number; }

function _refreshForAnchor(anchorRowEl: HTMLElement, anchor: Anchor): void {
  _removeReviewerCommentRowsFor(anchor);
  const relevant = _commentsFor(anchor.file, anchor.side, anchor.line);
  const threads = _buildThreads(relevant);
  for (const thread of threads) {
    _buildThreadRow(thread, anchor, anchorRowEl);
  }
  // Any LLM annotations (span notes, fold summaries) that also
  // anchor at this row now sit further from it — reflow re-measures
  // their arrows to stretch past the newly-inserted comments.
  Annotations.reflow(anchorRowEl);
}

/** Remove the smell pills whose stable id (`data-smell-id`) is
 *  `derivedId`, right after a promotion save, so the observation visibly
 *  transitions into the comment. A span's block is not touched: the span
 *  gutter's placement pass reads `isPromoted` itself, on every pass,
 *  since the comment rows arriving (and, on a delete, leaving) is what
 *  runs it — the ticket goes and comes back with the comment. */
function _removeAnnotationByDerivedId(derivedId: string): void {
  document.querySelectorAll<HTMLElement>(
    `.smell[data-smell-id="${derivedId}"]`,
  ).forEach((el) => el.remove());
}

/** Remove the comment rows already rendered for `anchor`.
 *
 *  Keyed rather than positional. Every annotation inserts itself
 *  directly after its anchor row, so a fold's label row — or the
 *  `.row-placeholder` a side-by-side shadow anchor adds — can sit
 *  between the anchor and its comment rows. A sibling walk that
 *  stopped at the first non-comment row then removed nothing, and
 *  every later `renderAll()` appended another copy of every comment
 *  on that line. */
function _removeReviewerCommentRowsFor(anchor: Anchor): void {
  const key = _anchorKey(anchor);
  document
    .querySelectorAll<HTMLElement>(
      `.row-annotation.annot-comment[data-anchor-key="${_cssAttrEscape(key)}"]`,
    )
    .forEach((el) => {
      if (el.classList.contains("annot-editor")) return;
      Annotations.detach(el);
    });
}

/** Rendered-mode blocks host every thread whose line falls in the
 *  block's range, so their sweep is by range rather than by one line.
 *  Same reason as the keyed single-anchor sweep: position is not a
 *  reliable handle on which rows belong to this block. */
function _removeReviewerCommentRowsInRange(
  file: string, side: "old" | "new", startLine: number, endLine: number,
): void {
  document
    .querySelectorAll<HTMLElement>(".row-annotation.annot-comment[data-anchor-key]")
    .forEach((el) => {
      if (el.classList.contains("annot-editor")) return;
      const [f, sd, ln] = (el.dataset.anchorKey || "").split("|");
      const n = Number(ln);
      if (f !== file || sd !== side || Number.isNaN(n)) return;
      if (n < startLine || n > endLine) return;
      Annotations.detach(el);
    });
}

function _anchorKey(anchor: Anchor): string {
  return `${anchor.file}|${anchor.side}|${anchor.line}`;
}

/** Escape a value for use inside a CSS attribute selector. Paths carry
 *  `/`, `.` and can carry quotes. */
function _cssAttrEscape(value: string): string {
  return value.replace(/["\\]/g, "\\$&");
}

export const Comments = {
  init,
  renderAll,
  getAll,
  threadsFor,
  isPromoted,
  promote,
  openBlockEditor,
  attachBlockThreads,
  draftCount,
  sendAll,
  retry,
  submit,
  reconcile,
  pendingSummaries,
  onRemote,
  onRemoved,
  place,
  remove,
  saveBody,
};
