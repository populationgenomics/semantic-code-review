// The refresh control (ADR 0011): one button in the top bar of every
// page whose counterpart is GitHub. It re-reads the page's subject —
// the stack, or one PR — from GitHub and says what it found. Nothing is
// regenerated unless what it is generated from changed.

/** One comment a moved head would strand, as the server names it. */
interface RefreshBlocker {
  id: string;
  file: string;
  line: number;
  body: string;
  delivery: string;
}

/** What a refresh found, as the sentence beside the button. */
interface RefreshFound {
  text: string;
  /** The page is about to be replaced; the button stays disabled. */
  leaving?: boolean;
}

class RefreshRefused extends Error {
  blocking: RefreshBlocker[];
  constructor(message: string, blocking: RefreshBlocker[]) {
    super(message);
    this.blocking = blocking;
  }
}

let _button: HTMLButtonElement | null = null;
let _status: HTMLElement | null = null;
let _note: HTMLElement | null = null;
let _running = false;

/** Mount the control at the end of the title cell's bar, before
 *  `before` when given. `run` does the refresh. */
function mount(bar: Element, before: Element | null, run: () => Promise<RefreshFound>): void {
  const wrap = document.createElement("span");
  wrap.className = "refresh";
  const button = document.createElement("button");
  button.id = "refresh-btn";
  button.className = "refresh-btn";
  button.textContent = "⟳ Refresh";
  button.title = "Check GitHub for changes to what this page shows";
  const status = document.createElement("span");
  status.className = "refresh-status";
  status.setAttribute("aria-live", "polite");
  wrap.append(button, status);
  bar.insertBefore(wrap, before);
  _button = button;
  _status = status;
  button.addEventListener("click", () => void _run(run));
}

async function _run(run: () => Promise<RefreshFound>): Promise<void> {
  if (_running || _button === null) return;
  _running = true;
  _button.disabled = true;
  _dismiss();
  _say("Checking GitHub…", false);
  let leaving = false;
  try {
    const found = await run();
    leaving = found.leaving === true;
    _say(found.text, false);
  } catch (e) {
    const message = String(e instanceof Error ? e.message : e);
    if (e instanceof RefreshRefused && e.blocking.length > 0) {
      _say("Not refreshed", true);
      _explain(message, e.blocking);
    } else {
      _say(message, true);
    }
  }
  _running = false;
  if (!leaving) _button.disabled = false;
}

function _say(text: string, failed: boolean): void {
  if (_status === null) return;
  _status.textContent = text;
  _status.title = text;
  _status.classList.toggle("refresh-error", failed);
}

/** The refusal that needs a list: the comments in the way, under the bar. */
function _explain(message: string, blocking: RefreshBlocker[]): void {
  const note = document.createElement("div");
  note.className = "refresh-note";
  note.setAttribute("role", "alert");
  const lead = document.createElement("p");
  lead.textContent = message;
  const list = document.createElement("ul");
  for (const c of blocking) {
    const item = document.createElement("li");
    const where = document.createElement("code");
    where.textContent = `${c.file}:${c.line}`;
    const state = document.createElement("span");
    state.className = "refresh-note-state";
    state.textContent = _DELIVERY[c.delivery] ?? c.delivery;
    const body = document.createElement("span");
    body.className = "refresh-note-body";
    body.textContent = c.body;
    item.append(where, state, body);
    list.appendChild(item);
  }
  const close = document.createElement("button");
  close.className = "refresh-note-close";
  close.textContent = "Close";
  close.addEventListener("click", _dismiss);
  note.append(lead, list, close);
  document.body.appendChild(note);
  _note = note;
}

const _DELIVERY: Record<string, string> = {
  draft: "draft",
  sent: "unsent",
  delivered: "pending",
  withdrawn: "deletion not sent",
};

function _dismiss(): void {
  _note?.remove();
  _note = null;
}

function _checked(): string {
  const now = new Date();
  const two = (n: number): string => String(n).padStart(2, "0");
  return `checked ${two(now.getHours())}:${two(now.getMinutes())}`;
}

/** `POST <endpoint><path>`; a refusal carries the server's sentence and
 *  any comments it names. */
async function post<T>(url: string): Promise<T> {
  const r = await fetch(url, { method: "POST", cache: "no-store" });
  const payload = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new RefreshRefused(payload.error || `POST ${url} -> ${r.status}`, payload.blocking ?? []);
  }
  return payload as T;
}

/** The sentence for a PR whose head has not moved. */
function describeLayer(found: LayerRefreshed): string {
  const { added, updated, removed } = found.comments;
  const parts: string[] = [];
  if (added > 0) parts.push(`${added} new comment${added === 1 ? "" : "s"}`);
  if (updated > 0) parts.push(`${updated} updated`);
  if (removed > 0) parts.push(`${removed} removed`);
  return `${parts.length > 0 ? parts.join(", ") : "Up to date"} · ${_checked()}`;
}

/** The sentence for the stack. */
function describeStack(found: StackRefreshed): string {
  if (!found.changed) return `Up to date · ${_checked()}`;
  return found.can_generate ? "The stack changed; rewriting its guide…" : `The stack changed · ${_checked()}`;
}

/** The sentence for a page that opened on a head a refresh moved to:
 *  what became of the reviewer's comments (ADR 0012). Null when there
 *  were none. */
function describeCarried(carried: { placed: number; unplaced: number }): string | null {
  const parts: string[] = [];
  if (carried.placed > 0) parts.push(`${carried.placed} comment${carried.placed === 1 ? "" : "s"} moved with the code`);
  if (carried.unplaced > 0) parts.push(`${carried.unplaced} to place`);
  return parts.length > 0 ? `New head · ${parts.join(", ")}` : null;
}

/** Say something beside the button without a refresh having run. */
function say(text: string): void {
  _say(text, false);
}

export const Refresh = { mount, post, say, describeLayer, describeStack, describeCarried };
export type { RefreshFound };
