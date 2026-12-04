// CommentStore — persistence strategy for [[reviewer-comment]]s.
//
// One live backend: the review server's `/comments` routes, which
// round-trip per mutation. `makeNoopStore` is an in-memory stand-in
// used only for the pre-init window (see comments.ts), so stray
// click-handlers before `Comments.init` don't crash.
//
// Optimistic updates: `save` and `delete` mutate the in-memory dict
// synchronously, then return a Promise that resolves when the
// backend has persisted (or failed). Renders that consult `getAll()`
// after a sync mutation see the new state immediately. The server's
// answer replaces the optimistic copy, since only the server knows a
// comment's lifecycle fields (ADR 0009).
//
// `apply` / `remove` are the other direction: a `comment` /
// `comment-deleted` SSE frame — another tab's edit, a Send landing as
// delivered, Claude's reply — lands in the dict without a round trip.
// A frame can land before the fetch that caused it resolves (in PR mode
// a Send is delivered before the response is written), so a resolving
// `send` never moves a comment backwards from what a frame said.

export interface CommentStore {
  /** Populate the in-memory dict from the backend. Resolves once the
   *  initial load is done so callers can render. */
  load(): Promise<void>;

  /** Snapshot of all currently-known comments. */
  getAll(): ReviewerComment[];

  /** Persist a comment. Synchronously updates in-memory state so
   *  subsequent `getAll` calls see it; returns a Promise that
   *  resolves with the persisted comment (or null on backend
   *  failure). */
  save(c: ReviewerComment): Promise<ReviewerComment | null>;

  /** Remove a comment. Synchronously updates in-memory state;
   *  returns a Promise that resolves once the backend has caught up
   *  (or silently fails). */
  delete(id: string): Promise<void>;

  /** Send one draft to the counterpart. Resolves with the comment as
   *  the server now holds it (`delivery: "sent"`), or null on failure. */
  send(id: string): Promise<ReviewerComment | null>;

  /** Send every draft as one batch. Resolves with the ids sent. */
  sendAll(): Promise<string[]>;

  /** PR mode: deliver every unsent comment again. Resolves with the
   *  pending review's state, or null on failure. */
  retry(): Promise<PendingReviewState | null>;

  /** PR mode: re-derive the pending review from GitHub. Resolves with
   *  the state and per-comment outcomes, or null when GitHub could not
   *  be reached (the comments' new states arrive as `comment` frames). */
  reconcile(): Promise<ReconcileResponse | null>;

  /** PR mode: publish the pending review with a verdict. */
  submit(event: ReviewEvent, body: string): Promise<SubmitOutcome>;

  /** Resolve or unresolve the thread holding `id`. Resolves with the
   *  server's refusal text, or null when it landed. */
  resolve(id: string, resolved: boolean): Promise<string | null>;

  /** Give an unplaced comment a line (ADR 0012). Resolves with the
   *  server's refusal text, or null when it landed. */
  place(id: string, file: string, side: "old" | "new", line: number): Promise<string | null>;

  /** Take a comment as the server states it (an SSE frame). */
  apply(c: ReviewerComment): void;

  /** Drop a comment the server says is gone (an SSE frame). */
  remove(id: string): void;
}


/** The server's `error` (or the transport's) off a failed response. */
async function errorOf(r: Response | null, fallback: string): Promise<{ error: string; body: Record<string, unknown> }> {
  if (!r) return { error: fallback, body: {} };
  try {
    const body = await r.json() as Record<string, unknown>;
    return { error: typeof body.error === "string" ? body.error : `${fallback} (${r.status})`, body };
  } catch (_) {
    return { error: `${fallback} (${r.status})`, body: {} };
  }
}

export function makeServerStore(endpoint: string): CommentStore {
  const dict: Record<string, ReviewerComment> = Object.create(null);

  const post = (path: string, body: unknown): Promise<Response> =>
    fetch(`${endpoint}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  return {
    load(): Promise<void> {
      return fetch(`${endpoint}/comments`)
        .then((r) => (r.ok ? r.json() : { comments: [] as ReviewerComment[] }))
        .then((d: { comments?: ReviewerComment[] }) => {
          for (const c of d.comments || []) dict[c.id] = c;
        })
        .catch(() => { /* server may have exited; ignore */ });
    },

    getAll(): ReviewerComment[] {
      return Object.values(dict);
    },

    save(c: ReviewerComment): Promise<ReviewerComment | null> {
      dict[c.id] = c;
      return post("/comments", c)
        .then((r) => (r.ok ? r.json() as Promise<ReviewerComment> : null))
        .then((saved) => {
          if (saved) dict[saved.id] = saved;
          return saved;
        })
        .catch(() => null);
    },

    delete(id: string): Promise<void> {
      delete dict[id];
      return fetch(`${endpoint}/comments/${encodeURIComponent(id)}`, {
        method: "DELETE",
      })
        .then(() => undefined)
        .catch(() => undefined);
    },

    send(id: string): Promise<ReviewerComment | null> {
      return post(`/comments/${encodeURIComponent(id)}/send`, {})
        .then((r) => (r.ok ? r.json() as Promise<{ comment_ids: string[] }> : null))
        .then((sent) => {
          if (!sent) return null;
          const c = dict[id];
          if (!c) return null;
          if ((c.delivery ?? "draft") === "draft") dict[id] = { ...c, delivery: "sent" };
          return dict[id];
        })
        .catch(() => null);
    },

    sendAll(): Promise<string[]> {
      return post("/comments/send-all", {})
        .then((r) => (r.ok ? r.json() as Promise<{ comment_ids: string[] }> : { comment_ids: [] }))
        .then((sent) => {
          for (const id of sent.comment_ids) {
            const c = dict[id];
            if (c && (c.delivery ?? "draft") === "draft") dict[id] = { ...c, delivery: "sent" };
          }
          return sent.comment_ids;
        })
        .catch(() => []);
    },

    retry(): Promise<PendingReviewState | null> {
      return post("/comments/retry", {})
        .then((r) => (r.ok ? r.json() as Promise<PendingReviewState> : null))
        .catch(() => null);
    },

    reconcile(): Promise<ReconcileResponse | null> {
      return post("/reconcile", {})
        .then((r) => (r.ok ? r.json() as Promise<ReconcileResponse> : null))
        .catch(() => null);
    },

    async submit(event: ReviewEvent, body: string): Promise<SubmitOutcome> {
      let r: Response | null = null;
      try {
        r = await post("/submit", { event, body });
      } catch (_) {
        r = null;
      }
      if (r && r.ok) return { ok: true, response: await r.json() as SubmitResponse };
      const { error, body: refusal } = await errorOf(r, "the review server is unreachable");
      const unsent = Array.isArray(refusal.unsent) ? refusal.unsent as UnsentComment[] : [];
      const submitted_url = typeof refusal.submitted_url === "string" ? refusal.submitted_url : null;
      return { ok: false, status: r ? r.status : 0, error, unsent, submitted_url };
    },

    async resolve(id: string, resolved: boolean): Promise<string | null> {
      let r: Response | null = null;
      try {
        r = await post(`/comments/${encodeURIComponent(id)}/${resolved ? "resolve" : "unresolve"}`, {});
      } catch (_) {
        r = null;
      }
      if (r && r.ok) return null;
      return (await errorOf(r, "the review server is unreachable")).error;
    },

    async place(id: string, file: string, side: "old" | "new", line: number): Promise<string | null> {
      let r: Response | null = null;
      try {
        r = await post(`/comments/${encodeURIComponent(id)}/place`, { file, side, line });
      } catch (_) {
        r = null;
      }
      if (!r || !r.ok) return (await errorOf(r, "the review server is unreachable")).error;
      const placed = await r.json() as { comment_ids: string[] };
      // The frames follow; until they do, the cards are gone and the
      // comments stand where they were put.
      for (const cid of placed.comment_ids) {
        const c = dict[cid];
        if (c) dict[cid] = { ...c, file, side, line, unplaced: false, origin: null, head_line: null, anchor_status: null };
      }
      return null;
    },

    apply(c: ReviewerComment): void {
      dict[c.id] = c;
    },

    remove(id: string): void {
      delete dict[id];
    },
  };
}


export function makeNoopStore(): CommentStore {
  const dict: Record<string, ReviewerComment> = Object.create(null);

  return {
    load(): Promise<void> {
      return Promise.resolve();
    },

    getAll(): ReviewerComment[] {
      return Object.values(dict);
    },

    save(c: ReviewerComment): Promise<ReviewerComment | null> {
      dict[c.id] = c;
      return Promise.resolve(c);
    },

    delete(id: string): Promise<void> {
      delete dict[id];
      return Promise.resolve();
    },

    send(id: string): Promise<ReviewerComment | null> {
      const c = dict[id];
      if (!c) return Promise.resolve(null);
      dict[id] = { ...c, delivery: "sent" };
      return Promise.resolve(dict[id]);
    },

    place(id: string, file: string, side: "old" | "new", line: number): Promise<string | null> {
      const c = dict[id];
      if (!c) return Promise.resolve("no such comment");
      dict[id] = { ...c, file, side, line, unplaced: false, origin: null };
      return Promise.resolve(null);
    },

    sendAll(): Promise<string[]> {
      const ids: string[] = [];
      for (const c of Object.values(dict)) {
        if ((c.delivery ?? "draft") === "draft") {
          dict[c.id] = { ...c, delivery: "sent" };
          ids.push(c.id);
        }
      }
      return Promise.resolve(ids);
    },

    retry(): Promise<PendingReviewState | null> {
      return Promise.resolve({ unsent: [], submitted_url: null, submitted_from: null, unanchored: 0 });
    },

    reconcile(): Promise<ReconcileResponse | null> {
      return Promise.resolve(null);
    },

    submit(): Promise<SubmitOutcome> {
      return Promise.resolve({ ok: false, status: 0, error: "no review server", unsent: [], submitted_url: null });
    },

    resolve(id: string, resolved: boolean): Promise<string | null> {
      for (const c of Object.values(dict)) {
        if (c.id === id || c.in_reply_to_id === id) dict[c.id] = { ...c, thread_resolved: resolved };
      }
      return Promise.resolve(null);
    },

    apply(c: ReviewerComment): void {
      dict[c.id] = c;
    },

    remove(id: string): void {
      delete dict[id];
    },
  };
}
