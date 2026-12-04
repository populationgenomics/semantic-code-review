// Server-Sent Events wiring.
//
// Opens the /events stream on the review server, parses each
// per-type JSON payload, and dispatches to typed handlers the
// caller registers. The wire format is one EventSource frame per
// pipeline phase (overview-start, overview, overview-failed,
// hunk-start, hunk, fold-summary, explainer, stack-status, done, comment,
// comment-deleted, listening, pending-review, refreshed, moved); payload shapes live in
// `types.d.ts`. Replay on reconnect is handled by the browser's
// EventSource implementation (it sends Last-Event-ID automatically;
// the server replays from its buffer).

interface SseHandlers {
  overviewStart?: () => void;
  overviewFailed?: () => void;
  overview?: (payload: SseOverviewEvent) => void;
  hunkStart?: (payload: SseHunkStartEvent) => void;
  hunk?: (payload: SseHunkEvent) => void;
  foldSummary?: (payload: SseFoldSummaryEvent) => void;
  explainer?: (payload: SseExplainerEvent) => void;
  /** A layer of the stack finished augmenting on the stack's server
   *  (`pr`), or the stack document's generation ended. */
  stackStatus?: (payload: { pr?: number }) => void;
  done?: (payload: SseDoneEvent) => void;
  consoleDelta?: (payload: SseConsoleDeltaEvent) => void;
  consoleTool?: (payload: SseConsoleToolEvent) => void;
  consoleDone?: (payload: SseConsoleDoneEvent) => void;
  consoleError?: (payload: SseConsoleErrorEvent) => void;
  debugLog?: (payload: SseDebugLogEvent) => void;
  comment?: (payload: SseCommentEvent) => void;
  commentDeleted?: (payload: SseCommentDeletedEvent) => void;
  listening?: (payload: SseListeningEvent) => void;
  pendingReview?: (payload: SsePendingReviewEvent) => void;
  /** A refresh of this PR ended with its head where it was (ADR 0011). */
  refreshed?: (payload: LayerRefreshed) => void;
  /** The mount now holds the PR's run at a new head (ADR 0011). */
  moved?: (payload: { run_id: string }) => void;
}

/** Subscribe to `<endpoint>/events`. Returns the EventSource so
 *  callers can close it explicitly if needed (rare — the connection
 *  stays open for the review session). Returns `null` if the browser
 *  doesn't support EventSource or the connection couldn't be opened.
 */
function connect(endpoint: string, handlers: SseHandlers): EventSource | null {
  // Empty `endpoint` is valid — it means "same origin" and the
  // resulting `/events` URL is relative to the page. Only the
  // browser's missing EventSource (jsdom without our stub) bails.
  if (typeof EventSource === "undefined") return null;
  let es: EventSource;
  try {
    es = new EventSource(endpoint + "/events");
  } catch (_) {
    return null;
  }

  // Frames without a JSON body (the server sends no `data:` for
  // overview-start / overview-failed) just fire the handler.
  const wireBare = (type: string, fn: () => void): void => {
    es.addEventListener(type, fn);
  };
  // Frames with a JSON body: parse + dispatch with the typed
  // payload. JSON.parse errors are swallowed so a corrupt frame
  // doesn't take down the whole channel.
  const wireJson = <T>(type: string, fn: (payload: T) => void): void => {
    es.addEventListener(type, (e: MessageEvent) => {
      let parsed: T;
      try {
        parsed = JSON.parse(e.data) as T;
      } catch (_) {
        return;
      }
      fn(parsed);
    });
  };

  if (handlers.overviewStart) wireBare("overview-start", handlers.overviewStart);
  if (handlers.overviewFailed) wireBare("overview-failed", handlers.overviewFailed);
  if (handlers.overview) wireJson<SseOverviewEvent>("overview", handlers.overview);
  if (handlers.hunkStart) wireJson<SseHunkStartEvent>("hunk-start", handlers.hunkStart);
  if (handlers.hunk) wireJson<SseHunkEvent>("hunk", handlers.hunk);
  if (handlers.foldSummary) wireJson<SseFoldSummaryEvent>("fold-summary", handlers.foldSummary);
  if (handlers.explainer) wireJson<SseExplainerEvent>("explainer", handlers.explainer);
  if (handlers.stackStatus) wireJson<{ pr?: number }>("stack-status", handlers.stackStatus);
  if (handlers.done) wireJson<SseDoneEvent>("done", handlers.done);
  if (handlers.consoleDelta) wireJson<SseConsoleDeltaEvent>("console-delta", handlers.consoleDelta);
  if (handlers.consoleTool) wireJson<SseConsoleToolEvent>("console-tool", handlers.consoleTool);
  if (handlers.consoleDone) wireJson<SseConsoleDoneEvent>("console-done", handlers.consoleDone);
  if (handlers.consoleError) wireJson<SseConsoleErrorEvent>("console-error", handlers.consoleError);
  if (handlers.debugLog) wireJson<SseDebugLogEvent>("debug-log", handlers.debugLog);
  if (handlers.comment) wireJson<SseCommentEvent>("comment", handlers.comment);
  if (handlers.commentDeleted) wireJson<SseCommentDeletedEvent>("comment-deleted", handlers.commentDeleted);
  if (handlers.listening) wireJson<SseListeningEvent>("listening", handlers.listening);
  if (handlers.pendingReview) wireJson<SsePendingReviewEvent>("pending-review", handlers.pendingReview);
  if (handlers.refreshed) wireJson<LayerRefreshed>("refreshed", handlers.refreshed);
  if (handlers.moved) wireJson<{ run_id: string }>("moved", handlers.moved);
  return es;
}

export const Sse = { connect };
export type { SseHandlers };
