# CONTEXT — semantic-code-review

A glossary of domain terms used across the codebase. Each entry pins a
concept that recurs in source, tests, and docs so we can talk about it
without re-inventing vocabulary.

This file grows incrementally — add an entry when a refactor needs a
term, not all at once. Terms not yet listed but recurring in code
include: **pass** (overview / hunk / fold-summary), **annotation**,
**row**, **smell**, **theme**. Pin these the next time a refactor
brushes against them.

## Terms

**Run directory**
The per-review on-disk state, one directory per (repo, slug). Default
location is `~/.cache/scr/runs/<sha256-of-git-common-dir>/<run-slug>/`;
overridable with `--runs-root`. Contents:

- `meta.json` — PR-shaped metadata (title, body, base/head SHAs, file
  list, mode). A PR in a GitHub stack also carries `stack`: the stack
  number, the PR's 1-based position, and every layer's number, title
  and state, bottom to top (`fetch/github_stack.py`). The overview
  prompt renders it so a layer is read as one step of the stack.
- `raw.diff` — the unified diff before any LLM augmentation.
- `augmented.diff` + `augmented.scr.json` — the [[augmented-diff]]
  artefacts emitted by the augment pipeline (paired; same data, two
  shapes).
- `base/` and `head/` — git worktrees pinned to the diff's endpoints
  so `RepoTools` (the MCP-exposed read_file / grep) can resolve paths
  during the LLM passes.
- `comments.json` — the [[reviewer-comment]] store, with each comment's
  lifecycle state and the last [[batch]] number assigned; in PR mode
  also the GitHub ids of a comment the [[pending-review]] holds
  (`node_id`, `thread_id`) and why a delivery was refused
  (`send_error`). Written by the review server, and by `scr review
  --wait` once the server has gone. The pending review's own id is not
  kept here: it is looked up on GitHub at start and on the first Send.
- `server.json` — the review server holding the run (`stream.ServerInfo`):
  `url`, `port`, `pid`, `started_at`; its build identity `version`,
  `build` (`identity.this_build()` — a digest of the package's installed
  location, the interpreter and the viewer bundle's mtime and size) and
  `package`; `counterpart`; and `cwd` plus the server process's `argv`
  (`--serve-run` form), which `scr runs restart` re-executes. Present
  only while it runs (`serve_review` writes it once bound and removes
  it on exit); `GET /health` answers the same plus `listening` and
  `viewers`. On a stack's server (see **Stack document**) a mounted
  layer's record has the layer's mount in `url` (`…/pr/<n>`), the stack
  server's `pid`, and the server's argv retargeted at the layer's run;
  `GET <url>/health` answers for that layer. How `scr review --wait` and `scr comment` reach the
  server, and what a second `scr review` or `scr pr` reads to decide
  whether to reuse it (`servers.clear_for`). `server.log` beside it is
  the detached server's stdio.
- `explainer.json` — the [[change-explainer]] document, when one has
  been generated. Absent until the reviewer asks for it; written and
  refilled section by section by the `serve_review` explainer routes.
  Discarded on load if its `(base_sha, head_sha)` no longer match the
  run's.
- `trace/` — one JSON per LLM call (prompt, response, usage), plus
  `augment.log`. Every LLM call in the run writes one, live-session
  surfaces included: a fold summary, an explainer section and a console
  turn each land here as they happen.
- `usage.json` — token accounting for the run, derived from `trace/`
  by `augment/usage.py` after the passes finish: totals, a per-pass
  breakdown, and the per-call and (CLI backends) internal-turn
  distributions. Written once, so it is a snapshot of the run up to
  that point — the live-session traces arrive after it. Recomputable
  from the traces at any time, which is what makes them, not this file,
  the ledger.

The layout is owned by one type, `paths.RunDir`: the directory plus a
named accessor for everything in it — `head`, `base`, `repo_git`,
`raw_diff`, `files_txt`, `meta`, `spec_md`, `augmented`, `sidecar`,
`trace`, `usage`, `comments`, `explainer`, `server_json`, `server_log`.
Every subsystem under
`fetch/`, `review/`, `augment/`, and `viewer/` takes a
`run_dir: paths.RunDir` and operates inside it, so "everything I need
to do my job lives under this one path" is the type rather than a
convention, and no filename is spelled in two modules.

It wraps a `Path` instead of subclassing one — a `RunDir` is the whole
directory's contract, and must not be passable where a plain path is
meant. `RunDir(p)` is the way in from a bare path, `.path` the way back
out, `.slug` the directory's own name, `.create()` the mkdir. Accessors
name files; they don't promise the files exist, since a run is filled
in over its lifetime.

It lives in `paths.py` rather than beside its producer in
`fetch/run_source.py` because every layer reads a run while only
`fetch/` writes one, and `paths.py` already resolves the runs root
these directories sit under while depending on no other layer.

The act of *producing* a run directory is named: see [[run-spec]].

**Augmented diff**
The output of the augment pipeline, kept on disk in two paired forms:

- `augmented.diff` — the unified diff with LLM annotations encoded as
  line-prefix metadata (`# intent: …`, `# refs: …`, `# fold: …`, etc).
  Grammar lives in `format/parse.py` ↔ `format/emit.py`. The text form
  is what the HTML viewer ultimately renders.
- `augmented.scr.json` — the same content as a Pydantic-shaped JSON
  sidecar (an `AnnotatedDiff` tree of `AnnotatedFile` → `AnnotatedHunk`
  → annotations). Round-tripped by `format/sidecar.py`. Used when code
  needs to manipulate annotations structurally (e.g. the fold-summary
  pass writing a new `FoldDescription` back into the tree).

The two are kept in sync — any code that mutates one rewrites the
other. The sidecar is the canonical structural shape; the unified-diff
form is the canonical wire shape.

**RunSpec**
The shared shape both [[run-directory]] sources hand to the
materialise step. A `RunSpec` (in `fetch/run_source.py`) carries
`slug`, `raw_diff`, `base_sha`, `head_sha`, `files`, `meta` (PR-shaped,
written verbatim to `meta.json`), and an optional `spec_md_text`.
`materialize_run_metadata(spec, runs_root) → RunDir` writes the shared
artefacts (`raw.diff`, `files.txt`, `meta.json`, optional `spec.md`)
and hands back the [[run-directory]] naming them.

Two sources today (`fetch/github.py`, `fetch/local.py`), each
producing a `RunSpec` plus per-source extras carried on a wrapper —
`GithubResolved` adds the `PRRef`; `LocalResolved` adds the cwd
`.git` location, the working-state flag, and the diagnostic mode
(`"range"`, `"ref-working"`, etc.). The wrapper is transient: once
materialise + per-source worktree setup are done, downstream
consumers see only `run_dir: paths.RunDir`.

Worktree mechanics stay per-source on purpose — fresh bare clone +
remote fetch for GitHub, `worktree add` against the cwd repo (or a
symlink for working-state mode) for local. Unifying them would have
meant a multi-axis conditional inside `materialize_run_metadata` for
no callsite benefit.

**Review config**
The half of a review's inputs that is independent of where the diff
came from. `ReviewConfig` (in `review/config.py`) holds the fifteen
settings `scr review` and `scr pr` share — runs root, augment on/off,
model, concurrency, cache switches, port, idle timeout, browser,
skip globs, extra-review prompt, client, debug, explainer on/off and
its house style. Each flow's options type composes one as a `config`
field and adds only its own source-side fields: `ReviewOptions` the
[[run-spec]] endpoints, `PrFlowOptions` the repo/number.

The rule for what belongs in it is settings vs collaborators. A value
the user chose travels in the config; a constructed object a flow hands
to a callee — the [[client]], the `CacheStore`, the `on_event`
publisher — stays an explicit parameter. `no_cache` and `cache_dir` are
settings, the `CacheStore` built from them is not. Composition is one
level deep: `opts.config.model`, never deeper.

Two consumers derive from it rather than reading it whole:

- `ReviewConfig.for_augment()` projects an `AugmentConfig`
  (`augment/config.py`) — model, concurrency, skip globs, extra-review
  prompt. It exists so `augment_run_dir` can name its inputs without
  the augment layer importing the review layer.
- `build_server_tasks(run_dir, cfg)` (in `review/runner.py`) returns a
  `ServerTasks` bundle (defined in `review/session.py`, next to what
  consumes it): the augment, fold-summary, console and two explainer
  closures plus the `--debug` sink binder, all `None` on a
  `--no-augment` run. One builder feeds both entry points, so a
  generator added to the bundle reaches `scr review` and `scr pr`
  together — it was two independent builders that let the per-section
  explainer pass ship on one path and not the other.

**Review session**
The state of one live review and the operations over it — `ReviewSession`
in `review/session.py`. Holds the [[run-directory]], the [[viewer-data]]
served as `/data.json`, the [[reviewer-comment]] store, its
[[counterpart]] — and, when that is GitHub, the `ReviewSink`
(`review/pending_review.py`) every delivery goes through — the
`ServerTasks` once attached, and the guards that allow one console turn
and one explainer pass at a time. It also holds
the stream to Claude: `wait_for_batch` (behind `GET /wait`) blocks until
a [[batch]] is pending and hands the oldest over, marking it
[[delivered]]; a Send wakes it; while one is blocked the session is
[[listening]], which rides `/data.json`, goes out as a `listening` SSE
frame on each change, and holds the server's idle clock. The store owns
the lifecycle transitions; the session decodes what arrived, calls one
store method and fans the changed comments out (`comment`,
`comment-deleted`). `review/server.py` is HTTP transport in front of
sessions and holds no review state of its own: a route decodes the
request, calls one session operation, and turns the result — or the
failure — into a response. Each session is mounted at a path prefix with
its own SSE channel: a local review's at the root of a single-run
server, a PR's at `/pr/<n>` (ADR 0010). The server process keeps serving the build it started from,
so it records that build in `server.json` and a later `scr review` /
`scr pr` reuses it only when the build matches, stopping it otherwise
(`review/servers.py`; `scr runs` manages the processes directly).

Three rules make that split hold:

- **The session owns the request body.** An operation validates the
  payload it is given and refuses a malformed one itself; only values
  lifted out of a URL (a path segment, a query parameter) are parsed by
  the transport. The wire format is part of what the session promises,
  so `FoldAddress.from_payload` lives with the address type rather than
  in a handler.
- **Every refusal is a `ScrError`** (`semantic_code_review/errors.py`),
  carrying the `status` and `body()` the route answers with. That is the
  whole error-to-status map: `_Handler._dispatch` reads them off the
  error, and anything that is *not* a `ScrError` is a bug and answers
  500 naming its type. The augment-side refusals (`FoldSummaryNotReady`,
  `SectionNotReady`, …) derive from it where they are defined, so the
  server maps them without importing the augment package.
- **The SSE fan-out stays the server's.** The session publishes
  *through* an injected `EventPublisher`, which is what lets its
  broadcasts be asserted without a socket.

`attach(tasks, viewer_json)` is one call because it is one event: the
augment pass has left a sidecar, so the augmented view and every task
that resolves the diff arrive together. Before it, each LLM-backed route
409s — the state the viewer polls against.

**Viewer preference**
A viewer setting that is the reader's rather than the review's — the
span gutter's fold (`scr-gutter-fold`), the sidebar and explainer-column
divider widths (`scr-sidebar-width`, `scr-explainer-doc-width`). Kept
server-side in `~/.config/scr/viewer-prefs.json` (XDG-aware, beside
`config.toml`) by `PrefsStore` in `review/prefs.py`: a flat JSON object
of scalars, served whole by `GET /prefs`, merged by `PATCH /prefs` (a
null unsets a key), written atomically, re-read on every call so two
servers can share it. The store hangs off `ServerContext`, not the
[[review-session]]. The viewer's `Prefs` (`prefs.ts`) loads it once
before the first paint and coalesces sets into one PATCH per 200ms.

The split the term draws: `localStorage` cannot hold anything across
runs, because the server binds port 0 and every run is a new origin.
What should outlive a run is a preference and goes here; what belongs to
one run — the active sidebar pill, the open explainer section, the
regions the reviewer revealed and the definitions they folded, ids that
mean nothing in another run — is per-tab **view state**: one
`sessionStorage` record per run (`view_state.ts`, `ViewState`), keyed by
`/data.json`'s `run_id` (the [[run-directory]]'s name, added by
`ReviewSession.data_json`) and versioned; a record from another run or
another version is discarded, not migrated. A write the browser refuses
degrades to memory with one warning; a record that does not parse or
does not describe view state is logged as an error and read as empty. The
reveals and folds are a `Ledger` per pane: the diff pane's is the stored
record, the explainer panel's is in memory (`ViewState.transient()`),
since the panel's disclosure is its own (ADR 0007's free return trip).
The fold **overrides** (file and hunk headers) are not in it — the URL
hash carries those ([[fold-level]]).

**Hunk**
A contiguous range of changed lines in a diff, with its `@@` header
plus old/new start+count. Both on-disk forms — the
[[augmented-diff]] text and its sidecar — model files as ordered
lists of hunks. The augment pipeline runs the per-hunk LLM pass once
per hunk (`HunkAnnotations`: intent, smells, context, refs, confidence,
and the hunk's [[annotation-span]]s); the [[viewer-data]] addresses
each hunk by a stable id of the form `"H<file_idx>_<hunk_idx>"`. The
pass's prompt carries the hunk numbered two ways: post-image line
numbers, which same-file `refs` copy, and boundary ids, which spans
copy — the model computes neither.

The hunk's *content* — which lines are context, inserted, deleted —
is the differ's. The *order* its rows render in is not inherited from
the diff text: see [[positioning]].

**Positioning**
Where, within a [[hunk]], a run of inserted (or deleted) lines is drawn
(ADR 0008). A run of `n` lines whose text repeats the context beside
it can sit at any position in that repeat and render the identical
file — it can move up `k` lines exactly when each of the `k` lines
above it equals the line `n` further on, and down by the mirror rule.
The differ picks one such position; `hunk_layout.position_runs` picks
the best and re-orders the rows, so row order within a hunk is chosen,
not inherited.

Candidates are scored by their two seams — above the run's first line
and below its last — each: the line below the seam opens a definition
(2) > either side is blank (1) > anything else (0), summed. A
definition's opener is the leading edge of its `fold_symbols` span:
the `start_line` extended upward over attached decorator and comment
lines, so a decorated method's edge is its decorator, not its `def`.
Without spans (no grammar, no worktree) an opener is a line whose next
non-blank line is deeper-indented. Ties go to the smallest displacement
— the differ's position stands unless a better one exists — then
upward. Runs move only through `ctx` rows and only within the hunk;
runs of one row stay put.

Invariant: for every row, `(side, line) → text` is unchanged, and so is
the count of each row kind. Only which rows are `ctx` and which are
`ins`/`del` changes, so [[reviewer-comment]] anchors are unaffected.
[[fold-region]] ranges come from the file text, not the rows, so they
are unmoved too; only a region's `has_changes` (and with it `right` vs
`both`) reads the positioned rows — the function a run slides out of
is unchanged, the definition it slides onto is added.

**Fold region**
A foldable stretch of a file — a definition (class / function / method
/ module-level constant) with its tree-sitter line range, or, where no
definition covers the lines, an indentation stanza. Computed once, in
Python (`viewer/fold_regions.py`), over the whole file on both sides,
and shipped as `FileBlock.fold_regions`; the viewer places each region
on whichever of its rows a pane has rendered (chevron on the first,
the rest fold under it) and derives nothing. A region the diff never
carried folds the moment a chip discloses it. Addressed by
`(file_idx, context, right_range, left_range)`, ranges 1-indexed into
the worktree files; the address depends on the file text, not the
diff's row order, so `position_runs` cannot move it:

- `context = "right"` — post-image lines only: an unchanged region
  (its base lines are the same text, so no left range) or an added
  definition.
- `context = "left"` — pre-image lines only: a deleted definition.
- `context = "both"` — straddles changed content; both ranges set,
  and the LLM sees a unified-diff view of the two.

Block granularity is the definition: the AST is the structure inside
one, so a 40-line function is one region, not one per `if`. Outside
every definition, an indentation stanza folds when its opener is at
column 0 and ends with a bracket or colon (a multi-line import, an
object literal, `if TYPE_CHECKING:`); a file with no grammar folds
every indentation level. A binary file has none.

Summaries are produced on demand by the fold-summary pass the first
time a region is collapsed, then persisted in the `augmented.scr.json`
sidecar as a `FoldDescription` on the file (`FileAnnotations
.fold_descriptions`), keyed by the address above. A sidecar or
`augmented.diff` written when they lived on the file's first hunk is
read with them lifted to the file.

A collapsed region shows its labels (ADR 0008; hidden content is a
manifest, not an absence): its box is the summary line — `kind name —
summary`, or the pending / failed copy — and beneath it the **label
tree** (`render._labelTree`) over the rows the fold hid: every
[[annotation-span]] with a row among them, every named region inside
them holding a changed row, and every [[reviewer-comment]] thread on one
of them, nested by containment over row indices (the one coordinate a
deleted definition, a post-image span and a one-sided thread share). A
definition row is `kind name` plus its summary, else its opener line
when the rows carry it; a span row is its range, intent and smells; a
comment row (`render._renderCommentLabel`, `Comments.threadsFor`) is the
thread's line on its side (`+N` / `-N`), a state dot drawn as the
sidebar's — filled while open, a ring once resolved — and the root's
first line. A thread is a leaf; a one-line span and the thread on its
line are siblings, as two spans of one extent are. A span the reviewer
promoted is replaced by its comment (the same `_spanPromoted` test the
gutter uses); a promoted smell's pill is hidden as elsewhere. Anything
covering the chevron row — the region itself, a class enclosing it, a
span whose text is still on screen, a thread hanging off it — is not
inside the fold and is not listed; a body with nothing labelled shows
the summary line alone. Nothing is fetched for a label. Clicking a row
opens the fold and lands on what it names — a span's text, a thread's
row, a definition's first row. folds.ts owns the box and the summary line
and asks the renderer for the tree through `FoldLabels`;
`Render.attachFileFolds` is the entry every re-attach uses. A fold owns
what it hides: every body row and everything hanging off one (notes,
comments, their placeholders, a nested fold's box) that it hides carries
its key in `data-fold-by`, and it shows again only what carries its key,
so a nested fold keeps its own state through the enclosing fold closing
and opening. Which regions are collapsed is recorded per tab, per run,
in the pane's ledger ([[viewer-preference]] draws the split;
`view_state.ts`, `{ file, key }` with folds.ts's `foldKey`): a chevron
toggle writes it, and every attach reads it, so a recorded fold attaches
collapsed whatever its rows show — a fresh paint after a reload, rows a
re-applied reveal has just disclosed — and a fold not recorded attaches
as its rows are (still collapsed when they carry its key from before the
re-attach), so rows a chip has since disclosed and anything attached to a
hidden row meanwhile fold in. Attach runs enclosing-first; on a fresh
paint a recorded nested fold claims the body rows the enclosing fold hid
first, so it stays shut when that fold opens. A fold restored collapsed
over fresh rows with no summary requests one. The tree reads the comment
store, which loads after
the first paint and changes on every save, delete and promotion:
`Render.refreshCommentManifests` (the store's `onChange`, wired in
boot.ts) re-attaches each rendered file's fold chrome and rebuilds the
hunk and file manifests below in place, with no full render.

**Annotation span**
An LLM-produced label on a range of a [[hunk]]'s post-image lines
(`AnnotationSpan`, ADR 0008): inclusive `start`..`end`, with its own
`intent`, `smells`, `context`, `refs`, and a stable viewer id
(`H<f>_<h>:span:<start>-<end>`). A span over several lines is what a
segment was — a semantically distinct edit inside the hunk; a span over
one line is a callout (what a line note was). Spans nest, need not cover
or partition the hunk, and never partially overlap: two spans nest or
are disjoint. Storage order is outermost first.

The model does not emit coordinates. Each hunk's prompt carries a
**boundary list** (`augment/boundaries.py`): the post-image lines a span
may start or end on — the hunk's edges, every changed line and deletion
seam, every definition edge from the head-side tree-sitter parse, and
the edges of indentation blocks and blank-separated runs. A submitted
span (`SpanSubmission`) is a pair of boundary ids (`b7`, `b12`) which
`build_hunk_annotations` resolves; an id outside the list resolves to
nothing, so a span cannot leave the hunk, overshoot by one, or land in
pre-image coordinates. A deletion-only hunk has no post-image lines and
therefore no boundaries and no spans. In a batched prompt ids are
numbered continuously across the hunks. The extra-review pass still
buckets its integer `(file, line)` notes into single-line spans.

In the viewer a span is a label, and it shows only where its code does
(see [[fold-level]]). At `files` and `hunks` nothing mentions a span. At
`code` a span lives in the **span gutter** at the diff's right edge —
the new half's last two columns, `lineno · code · bars · text`, sticky
to the half's right edge as the line numbers are to its left, so the
strip stays put while the code scrolls under it. It has a fixed width
per file (26ch of text, one 6px bar column per level of nesting; nothing
for a file with no span), split between the halves so the two code
viewports stay equal and sit beside each other; the bars sit against the
code they mark, the text outside them. Every span takes one form,
whatever its length: a **block** (`.span-text`) — one grid item in the
text column over exactly the span's visible rows (`grid-row`, written by
the renderer), holding a widget with the span's **edge** and its
**body**. The edge is the span's bar in its own bars column (`--depth` on
the block; the outermost span's column is against the text and each level
of nesting is one column nearer the code) — a bar over the rows, or a dot
at the row's middle for a span of one line (`.dot`) — and, while the block
is open, the brace. The body at rest is a **ticket**: one code row tall,
on the span's first row — a chevron, the intent on one line cut with an
ellipsis, a dot per smell. A ticket never wraps and never takes more than
a row, so no row is ever sized for a span (the widget is absolute over
the block) and the only placement question is two spans starting on one
row: the pass (`render._layoutSpanTexts`, run whenever the half's rows
change — an annotation inserted, a fold hiding rows, a `MutationObserver`
— or its size does, a `ResizeObserver` on the next frame; it measures
once, writes once, and discards the mutation records its own writes
queue) gives a ticket whose start row is taken the first free row of its
span that is no other block's start, and stacks it a ticket's height
under the span's last row when there is none; the offset is `--chain` on
the block (`.chained`). Nothing of a span is in the code column.

A ticket is read by **opening** it: hovering the body or the edge has
the stylesheet unfold the ticket in place into the **card**: the chevron
turns, the intent wraps whole, the dots give way to the pill row — the
smell pills, each promotable to a [[reviewer-comment]] by a click, and
`+ comment`, which promotes the intent the same way, by the one-click
path (`Comments.promote`), as a comment on the span's first line — with a
ring separating it from what it covers. The card never leaves the grid:
it is absolute in its block, so it scrolls with the rows and nothing
keeps it up to date. Its bound is the half, a scroll container that would
cut a card running past the hunk's last row and grow a scrollbar for it:
the renderer fits the card when it opens (`render._fitCard`) — downward
from the ticket's top, so its first line stays where the ticket's was,
capped to the room and scrolling inside when it runs past; only when the
room below is too little to read (under three lines) and there is more
above does it open upward from the ticket's bottom (`.flipped`). The bar gives way
to the **brace** (`render._drawBrace`, an SVG in the edge, so it moves
with the card): a `}` over the span's rows whose spine projects 3px past
the bars column, into the code cell's padding, tip on the span's middle, stem
back across the bars to the card — straight when the card reaches the
tip's level, elbowed to the card's nearest corner otherwise; a one-line
span has the stem alone, from where the arms would reach. Inked in the
bar's colour, or the full accent when pinned, on a dark halo. Leaving
closes; a click on the body **pins** — one pin at a time, pinning a block
releases the one pinned before — and a second click unpins; the block's
controls (the pills, `+ comment`) are their own targets, not the pin's.
The card is the text column's width, so it covers gutter tickets alone,
within the hunk. Z-order is the block's:
hovered above pinned above the rest, so hovering the edge of a block an
open neighbour covers brings it up. The pin lives in memory, so a
repainted hunk's new blocks start unpinned, and folding the gutter clears
it. When a fold hides a span's first row the block goes **headless**: its
ticket hides, the fold's label tree lists it ([[fold-region]]), and its
bar alone stands over the rows still on screen; every row hidden, the
block hides. A span whose intent the reviewer has turned into a
[[reviewer-comment]] (a local comment `derived_from` its id, or the
`line_note` id a store written before spans used) is headless too — the
comment stands in the ticket's place; a multi-line span keeps its bar,
which marks a range the comment does not, and a span of one line hides
whole. The pass reads promotion from the comment store on every run, and
the comment's rows arriving or leaving is what runs it, so deleting the
comment brings the ticket back. `render._attachSpans` owns all of this;
the explicit `grid-row` on every row of a half with spans is what places
the blocks.

The gutter **folds**, globally: folded, it is the bars alone at the
right edge — the text column zero wide, every block headless, the bars
and dots still showing where each span is and how they nest, an edge's
tooltip its rationale. Clicking an edge unfolds it and brings that
span's text into view; clicking the strip's empty area, or `g`,
toggles. A reading preference like the [[fold-level]], not a rung of
it: a [[viewer-preference]] (`scr-gutter-fold`), default expanded, and
followed by every pane — the explainer's panel included — through one
class on the document (`html.gutter-collapsed`) that the stylesheet
zeroes the text column by. On disk,
`scr-span: +a..+b "intent"` is an intent-only span and `scr-span-begin`
… `scr-span-end` a block with smells/context/refs; the retired
`scr-segment-*` / `scr-line` directives and a sidecar's `segments` /
`line_notes` still load, as spans.

Spans are semantic and fallible, *not* the deterministic structural
[[symbol]] ranges: a span need not line up with one symbol — only its
edges are drawn from positions that exist.

**Collapsible region**
The viewer renders a file body from one model (`render._renderFileBody`):
an ordered run of *live hunks* and *collapsible regions*. Both are the
same diff-row stream (`_renderDiffRows`); the difference is only the
chrome — a live hunk shows the full [[hunk]] (header, intent, chips,
its code with its spans), a region shows a bare "expand N lines" chip
that opens to a continuous diff.

Which hunks are live is set by the active sidebar filter (the pill's
`activeHunkIds`): with no filter every hunk is live and regions hold only
unchanged context (the between-hunk expand gaps). With a filter, only the
pill's hunks are live (and, the click being a focus, open to their code — see [[fold-level]]) — every
other hunk *demotes*, folded together with its surrounding context into
one region whose expansion shows those changes inline with no header. A
file no live hunk touches is dropped from the render.

Disclosure is lazy and uncapped (ADR 0008): everything in the file is
reachable through a chip, whatever its size. A region is laid out from
the hunks' coordinates alone — its span, its row count and the chip's
label need no text; the region below the last hunk is bounded by
`FileBlock.head_line_count`. The unchanged lines come from the file's
full source, fetched from `/file-text` through the [[rendered-mode]]
source cache (`file_text.ts`) the first time any chip in the file is
clicked; the chip shows the wait, and a failed fetch (or text that does
not reach the region) is said on the chip and retried on the next click
rather than expanding to blank rows. A reveal is recorded per tab, per
run, in the pane's ledger ([[viewer-preference]] draws the split;
`view_state.ts`) by the region's boundaries on both sides
(`render._regionRef` — not by row indices, which depend on the text), and
every layout of the file body renders a recorded region expanded: off the
text cache, or as a chip already fetching, sharing a click's in-flight
fetch. So a filter that re-carves the file yields other boundaries and a
reveal returns with its filter; a region the diff no longer lays out is
never consulted; one the text cannot cover is dropped and shown as a
plain chip (the record is a hint). The collapse button and a failed
fetch take the reveal back. Regions read the post-image only:
unchanged lines are identical on both sides, and a file with no
post-image (deleted) has nothing unchanged to disclose — its diff
already carries every base line. `/data.json` carries no file text.

Distinct from [[fold-region]]: a fold region is a structural collapse
of rows already on screen (chevrons + the fold-summary pass); a
collapsible region is the between-/around-hunk expand chip that stands in
for context and, under a filter, demoted hunks. They compose: reveal
puts rows on screen, fold shows them at less detail (ADR 0008).

**Fold level**
The viewer's global collapse depth (`RenderState.fold`, driven by the
fold slider / keys 1–3): `files` → `hunks` → `code` (ADR 0008). The
ladder is progressive summarisation — the diff's own units at
decreasing detail, each with a summary the pipeline already writes:
`files` shows file headers and summaries; `hunks` shows hunk headers —
the `@@` line, the intent, the smell / context / confidence chips — and
nothing that mentions a span; `code` shows the rows. The one thing a
collapsed file or hunk says about its inside is the **comment manifest**
(`render._renderCommentManifest`): under the header, one label row per
[[reviewer-comment]] thread it hides — every thread on the file, or the
threads on the hunk's rows, either side — in the form the
[[fold-region]] label tree uses; nothing when there are none. The
reviewer's own notes are the exception to the one-line summary because
they are what the reviewer most needs to find again; spans and
definitions stay off these rungs. Clicking a row opens the file and the
hunk carrying the line, and scrolls to the thread. A rung that
re-carves the diff (`segments` by the model's intent, `definitions` by
the AST) is a projection, not a summary, and neither exists. The three
axes the ADR names are affordances at `code`, not rungs: the expand chip
hides ([[collapsible-region]]), the definition chevron folds
([[fold-region]] — a collapsed one shows its labels), the span labels
([[annotation-span]], in the span gutter). The gutter's own fold (`g`)
is not a rung either: it hides the spans' text, never rows, and is a
[[viewer-preference]] rather than a level carried by the hash.

Per-item exceptions live in `RenderState.overrides` — a reviewer
expanding/collapsing one file (`F0`) or hunk (`H0_1`, header open or
closed); an override wins over the item's baseline (the level's default,
or open under a focus), and records a departure from it, not a state —
toggling back to the baseline drops it. Picking a level
(`_setGlobalFold`) is a bulk action, not a reset: the overrides stand, so
a file the reviewer folded away stays shut when the rest opens to code;
the focus does clear, since the level says what every hunk folds to. The
Reset button is the one control that retracts the overrides. Picking a
level from inside overview mode also leaves the mode into the diff at that
level — the document is not shown at a level, so reaching for the zoom
while reading it is a request for the ladder. The URL hash carries the
level and the overrides; `fold=segments`, `fold=definitions` and
`fold=off` in a link written before the ladder settled all read as
`code` and are rewritten.

A reveal — an expand chip, a filter restored at boot — puts rows on
screen at the current depth and does not unfold (ADR 0008). The one
exception is a **focus** (`RenderState.focus`, the set of hunk ids the
gesture asked for, or null): a sidebar pill click
(`Render.applyFilterChange`, the pill's `hunk_ids`) and the explainer
panel's "Open in diff" (`Render.focusRef`: the hunk, or every hunk of a
file reference) are requests to see that code, so a focused hunk renders
open to its code and its file open, whatever the level. It is a property
of the gesture, not an override: the slider and entering overview mode
clear it, "show all" replaces it with nothing, it never reaches the URL
hash, and it cannot leak an expanded hunk into the unfiltered view. Fold
toggles flip the actually-visible state, so one header click collapses a
focused hunk rather than no-op'ing against the level default. The
overview-mode detail panel has no focus; `openReference` seeds the
panel's own overrides per reference instead.

**Viewer data**
The in-memory runtime data structure served as `/data.json` by the
review server and consumed by the TS viewer. Defined by the
`ViewerData` interface in `viewer/assets/types.d.ts`, with subtypes
`FileBlock`, `HunkBlock`, `RowBlock`, `FoldRegion`, etc. Built from
the [[augmented-diff]] sidecar by `viewer/build_json.py` +
`viewer/hunk_layout.py`, augmented with metadata from `meta.json`.

Distinct from the [[augmented-diff]] sidecar in two ways: (1) it
includes pre-rendered row layout (the diff's two-column structure
expanded into row objects) which the sidecar leaves implicit; (2)
it carries transient runtime flags (e.g. `pending` while the
augment pass is still streaming) that have no place on the
persisted sidecar. `ReviewSession.data_json` adds the session's own
fields at read time — `debug`, `explainer`, `stack` (whether the run
is a layer on its stack's server), and `run_id`, the
[[run-directory]]'s name that keys the tab's view state
([[viewer-preference]]) — so the pending and augmented payloads carry
the same ones.

It carries no file text. The diff's rows are the only source lines in
it; the rest of a file is served by `/file-text` on demand (both sides,
no size cap) to [[rendered-mode]] and to [[collapsible-region]]
expansion alike. A `FileBlock` carries `head_line_count` — the
post-image's length, null for a file with none — so the region below
the last hunk can be laid out without the text.

The TS side has no single owner for the in-memory tree today —
`boot.ts` fetches it and mutates it in response to SSE events,
while every other module reads from the same global reference. A
deepening to give it a typed owner is in flight.

**Viewer id**
The stable per-node identity the viewer keys DOM and state on, minted in
`build_json.py`: `F<idx>` per file (index into the diff's file list),
`H<fileidx>_<hunkidx>` per [[hunk]], `G<i>` per [[overview-seed]] group,
`SY<i>` per [[symbol]] node ([[symbols-axis]]). The `F<idx>` id is a
file's identity everywhere client-side: [[rendered-mode]] keys both its
source cache and each pane's view state (flipped set, fold level,
reveal/section overrides) on it, and parses the index back out for the
`/file-text?file_idx=` fetch. Ids are position-derived, so they're
stable only within one build of a given diff — not across diffs.

**Rendered mode**
A second body renderer for `.md` files (ADR 0004), switched in by a
per-file toggle in the file header. The text-diff renderer
(`_renderDiffRows`, `hunk_layout.py`, the [[collapsible-region]] model)
stays untouched and authoritative — it owns "what changed", hunks,
spans, and comment anchoring; rendered mode answers only "does the
finished prose read well". It is a separate renderer, not a feature on
the existing one: nothing keyed on row objects carries over.

Client-side given two inputs: the file's full base+head source (fetched
lazily from the `/file-text` server route on first flip, cached per
file — kept out of [[viewer-data]] so untoggled docs stay lean) and the
existing line diff. `markdown.ts` turns source into sanitized HTML
(markdown-it GFM → DOMPurify); `render.ts` consults `Rendered.isOn` and
delegates the body. The dependency is one-way (`render.ts →
rendered.ts`); every control repaints via a callback rather than
importing back.

State splits two ways. The **view** state — which files are flipped,
and per file the fold level, run reveals and forced-open sections — is
a `Rendered.PaneState` the caller owns; `render.ts` hangs one off each
`PaneScope`, so the diff pane and the explainer's detail panel each
have their own and a control repaints only the pane it sits in. Two
consequences: a `.md` reference opens in the panel on the text diff
even when the diff pane has it flipped, and flipping it there leaves
the diff as the reviewer left it (the rule `PaneScope.overrides`
already states). The **source cache** is module-global in
`file_text.ts` (`FileTextCache`), a leaf both `render.ts` and
`rendered.ts` import: base+head text is pane-independent and costs a
`/file-text` round trip, so a second pane flipping the same file reads
it back rather than refetching, and two askers during one flight share
the request.

Fully built (ADR 0004 slices 1–4 plus follow-ups). Two-pane base→head
render with block-level delta and run folding — `_plan` in `rendered.ts`
collapses contiguous runs of unchanged block-pairs into a full-width
chip, breaking runs at unchanged headings which stay visible as
landmarks, with context bleed and a min-run threshold. Controls are
**per-file, in the file body** (not the global slider/sidebar — rendered
mode is a per-file toggle, so a mixed text/rendered file set can't share
one global ladder): a `sections → runs → open` fold ladder and a heading
**outline** badged changed/unchanged. The outline is a third structural
notion alongside the LLM-semantic ([[annotation-span]]) and tree-sitter-
structural ([[symbol]]) models; like them it answers a different
question and is not reconciled with them.

Delta specifics worth pinning:

- **List splitting.** `markdown.ts` splits a top-level list into one
  block per item (each re-wrapped in its own single-item `<ul>`/`<ol>`),
  so a single changed item classifies/aligns/folds alone instead of
  reddening the whole list.
- **Alignment projects the diff's own pairing**, not a positional zip: a
  block keeping any diff-aligned line (`ctx`/`pair` row) is *matched* and
  pairs 1:1 in order with the next matched block opposite; a fully
  one-sided block (`del`/`ins` only) drains against a blank cell. Still
  no cross-side content matching. See `_diffLines`/`_classify`/`_align`.
- **Intra-block sub-diff** marks the changed characters inside a replaced
  pair (deleted red left / added green right) by reusing the text diff's
  `blockDiff` + `wrapRanges` over each block's *rendered* `textContent`.
- **Math + mermaid** render from their source delimiters via the shared
  `katex.ts` / `mermaid.ts` modules (lazy-loaded, off the DOMPurify
  path), hydrated by `Markdown.hydrate` once a block is in the DOM.

**Reviewer comment**
A reviewer-authored inline comment anchored to a specific
`(file, side, line)`. Round-trips between the viewer and the
review server's `/comments` route during a session, and is
persisted to `comments.json` in the [[run-directory]]. Grouped into
threads by anchor and reply chain (`comments._buildThreads`;
`Comments.threadsFor` is the per-file summary). A thread whose row is
hidden is never absent from the screen: it is listed where its rows
went — a [[fold-region]]'s label tree, or the comment manifest under a
collapsed hunk or file ([[fold-level]]).

Named `ReviewerComment` in TypeScript and `Comment` in Python —
the TS name is qualified because `lib.dom.Comment` (a `Node`
subtype) is in the global namespace and an unqualified `Comment`
would shadow it.

A comment has a lifecycle towards its [[counterpart]] (ADR 0009):
[[draft]], then [[sent]], then [[delivered]].

**Counterpart**
Who a review's comments are for: Claude, in review mode (`scr review`,
the plugin's loop); GitHub, in PR mode (`scr pr`). One lifecycle serves
both; only the sink differs.
_Avoid_: recipient, target, upstream (which names GitHub's side only)

**Draft**
A [[reviewer-comment]] the reviewer has written but not [[sent]]: their
own, editable, persisted in the [[run-directory]], never lost, and unseen
by the [[counterpart]]. Drafts are the reviewer's notes; the selection of
which to send is the priority signal.
_Avoid_: pending (which is GitHub's word for a [[pending-review]]), local

**Send**
The reviewer's explicit gesture that hands a [[draft]] to the
[[counterpart]] — one comment, or every draft at once (*Send all*). The
one thing sent alone is the one that matters now.
_Avoid_: post, submit (which publishes a [[pending-review]]), save

**Sent**
A comment the reviewer has [[send|sent]] and the [[counterpart]] does not
yet hold. An edit to a sent comment replaces its text; nothing has been
seen. In PR mode a sent comment lives in the [[pending-review]]; one the
network refused is *unsent* and retried.

**Delivered**
A [[sent]] comment the [[counterpart]] holds: Claude has received the
[[batch]] carrying it, or GitHub has it in the [[pending-review]]. An
edit makes it a [[draft]] again, and re-sending delivers it as *revised*
— in PR mode the edit is sent again on save, since the pending comment
is editable in place; deleting it delivers *withdrawn*.
_Avoid_: acknowledged, received

**Batch**
What one [[send]] gesture delivers to Claude, returned by one
`scr review --wait`: one comment for Send, every draft for Send all.
Never grouped by time. Carries the run id and a batch number, and per
comment its id, state (new, revised, withdrawn, reply), anchor, body and
the anchored code.

**Listening**
Whether Claude is attached to the review — a `--wait` in flight. Shown in
the viewer, since a [[send]] into a review nobody is waiting on lands
only when Claude is asked to resume.

**Pending review**
GitHub's draft of a review: visible only to its author, its comments
addable, editable and deletable until [[submit|submitted]]; one per user
per PR. In PR mode it is where [[sent]] comments go; an existing one is
resumed, not replaced. GitHub is authoritative for it: the store
reconciles to it on any sign of divergence (a refusal naming an unknown
node, the Submit chooser opening, a Submit, the retry tick).
_Avoid_: draft review (a [[draft]] is a comment the counterpart has not seen)

**Submit**
Publishes the [[pending-review]] as one GitHub review with a verdict —
Comment, Approve or Request changes — and an optional body. Approve with
no comments is the LGTM. Refused while any comment is unsent. The end of
posting, not of the session: the tab closing ends that.
_Avoid_: done, post

**Outdated**
A [[reviewer-comment]] whose anchored line changed under it while the
review followed the code. Still readable against the text it was written
on, re-anchored where propagation can find the line. Mechanical: says the
code moved, not that the point was met.
_Avoid_: stale (annotations go stale; comments go outdated)

**Addressed**
An [[outdated]] or open [[reviewer-comment]] whose thread has been
resolved — by Claude's explicit resolve with a reply, or by the reviewer.
A judgement, never inferred from the code changing.
_Avoid_: fixed, done

**Backend**
A registered LLM provider that the CLI resolves a name to. Each backend
is a `Backend` subclass under `semantic_code_review/backends/`; the
registry (`backends/__init__.py`) maps `BackendType → Backend`. The
backend owns credential resolution and constructs the `Client` that
the augment pipeline drives.

**Client**
The handle the augment pipeline and the review console drive. Wraps
either a pydantic-ai model id string (for SDK backends) or a
`pydantic_ai.models.Model` instance (for CLI subprocess backends).
Constructed by `Backend.resolve(model=...)`. Defined in
`augment/agents.py`. Its `request_limit` bounds every agent loop driven
against it — an augment pass and a console turn alike, via
`augment/recording.py`, which also writes each one's trace.

**CLI driver**
A concrete `pydantic_ai.Model` subclass we author to wrap a specific
third-party LLM CLI. One today: `ClaudeCLIModel` (wraps `claude -p`).
It spawns the CLI on every
`request()`, parses its envelope, and returns a synthetic
`ModelResponse`; the multi-turn tool-call loop runs inside the
subprocess via MCP, not in pydantic-ai.

CLI drivers share `SubprocessModel` (in `backends/_cli_driver.py`) as
a base — not itself a driver, just the scaffolding they extend. Each
driver lives in its per-backend file alongside the `Backend` adapter
that constructs it.

Only `claude` has a CLI driver. The gemini-cli driver was removed
(commit b210096); Gemini access stays on the `gemini-api` SDK backend.
agy (the Gemini CLI successor) is re-checked periodically for
reintroduction. Last reviewed 2026-07 (agy 1.0.16): still blocked. It
now has `--json-schema` (validated `structured_output` in the envelope)
and `--output-format=json`, and plan-quota auth works via subprocess —
so a single-shot, no-tools pass could run on it. But it exposes no
per-invocation `--mcp-config`, so the console and per-hunk/fold-summary
passes can't ground the model in the worktree (the core mechanism, ADR
0002/0003); no `--system-prompt` (and ~31k tokens of un-suppressible
own-scaffolding per call); and only all-or-nothing
`--dangerously-skip-permissions`, not read-only tool scoping. Gate for
reintroduction: `--mcp-config` + `--system-prompt`.

Distinct from the `Model` subclasses pydantic-ai ships
(`AnthropicModel`, `GoogleModel`, …), which we instantiate but do not
author. pydantic-ai itself has no word for this distinction —
"`Model`" covers both — but our tree splits along it: drivers are
ours, other `Model`s come from pydantic-ai.

**Symbol**
The normalized unit of the *structural layer* — `Symbol{kind, name,
qualified_name, range, signature?, children[]}`, defined in
`structural/symbols.py`. Produced deterministically by tree-sitter
(no LLM, no hallucination): one definition (class / function /
constant) with its declared signature and exact 1-indexed line range,
nested by source containment (class ▸ method). `structural.parse`
runs a grammar's `tags.scm` tag query and folds the `@definition.*`
captures into this tree; `outline_symbols(source, lang)` is the entry
point, returning `[]` for an unsupported language or a parse failure
rather than raising.

This is the single internal currency the structural consumers read:
the `RepoTools.outline` / `symbol_at` tools, the diff-wide delta, the
overview-prompt seed, the sidebar Symbols axis, run positioning, and
the [[fold-region]]s.
It is deliberately *not* reconciled with the LLM-derived
per-file `FileSymbols` — that answers "why did this change" (semantic,
fallible); `Symbol` answers "where is the code and what does it
literally declare" (structural, exact). The two coexist as separate
layers by design (ADR 0001). The PR-level `Overview.symbols_*` used to
be the other half of that pairing and is gone: it was the model
transcribing the [[SymbolDelta]] out of its own prompt, 89% of the
overview pass's output, read by nothing.

**SymbolDelta**
The deterministic base→head structural delta — `{added, removed,
modified, moved}` lists of flat `ChangedSymbol`s, defined in
`structural/diff.py`. Computed by a `qualified_name` set-diff over the
flattened base and head `Symbol` forests (`diff_file` per file, `merge`
diff-wide), refined by comparing the two sides' **span text**:

- `added` / `removed` — the name exists on one side only.
- `modified` — the text differs. `reason` is `ChangeReason.SIGNATURE`
  when the declared header moved (an API change) or `BODY` when only the
  implementation did.
- `moved` — the text is byte-identical in a new position. Its own bucket
  rather than a reason, because it is the bulk of the delta and says
  nothing about the change: `added + removed + modified` is "what
  changed" with nothing to filter. Measured on cpg-infrastructure#373,
  244 of 262 same-name-both-sides symbols were moves.

Text is the comparison, not the span: a body edit that adds and removes
the same number of lines preserves `end - start`, and an in-place edit
preserves the span outright — both would read as no-change under a range
or length test. `merge` also collapses **cross-file** moves diff-wide: a
qualified name `removed` at one path and `added` at another with
identical text becomes one `moved` entry carrying `from_path`. Identity
is required, not similarity — `qualified_name` is unique only within a
file — so a symbol that both moved and changed stays two entries.
`ChangedSymbol.body_sha` is the comparison key `merge` needs across
files; it is excluded from every serialisation.

Each `ChangedSymbol` carries its `path` and the span on its live side
(head for added/modified/moved, base for removed). Computed by
`RepoTools.compute_symbol_delta()`, which reads base via `git show` and
head from the worktree for every changed file in a supported language;
`changed_symbols()` is its JSON wrapper for the LLM tool surface.

**Overview seed**
Before the overview pass, the pipeline computes the [[SymbolDelta]] and
passes it to `format_overview_prompt`, which appends a `# Symbols
changed (deterministic …)` section listing each changed symbol by kind
and `qualified_name`, tagging a `modified` entry with its reason. It is
context, not an order: the model uses it to ground `summary` / `themes`
/ `groups` and reports none of it back. Asking for it back was 89% of
the pass's output tokens and a pure transcription of the prompt (ADR
0001, amended). The `moved` bucket is omitted — byte-identical code that
shifted lines is prompt weight with no signal. The explainer skeleton's
`_format_symbol_section` renders the same shape for the same reasons.

The seed is our own tree-sitter parse rather than LLM tool access, and
best-effort (a failure leaves the overview unseeded). When every
rendered bucket is empty — e.g. every changed file is in an unsupported
language — no section is appended and the prompt is byte-identical to
the pre-seed form.

**Symbols axis**
The third sidebar grouping axis (after Themes and Files), built
deterministically from the `SymbolDelta`. `build_json._symbol_blocks`
parses each changed file's base/head worktree, takes the per-file
`diff_file` set-diff, and maps every changed symbol to the hunk ids its
*live*-side range overlaps (head for added/modified, base for removed).
The changed symbols are then nested by `qualified_name` into a forest of
`GroupBlock` nodes (id `SY<i>`, class ▸ method): a changed method hangs
off its enclosing class, and an unchanged ancestor is synthesized as a
context node from the live forest. A `moved` symbol is context too — its
text is byte-identical across the revisions, so it earns no pill of its
own and renders only when a changed descendant keeps it alive. A
`modified` pill's rationale names its reason ("function signature
changed in …"). A parent's `hunk_ids` is its subtree
union (clicking it filters to every changed descendant) and the count is
the distinct hunks beneath it; a leaf carries only its own. Any node
whose whole subtree touches no hunk yields no block. The Files axis
(built client-side by `Sidebar.rebuildFilesAxis` from `DATA.files`, not
on the wire) is the one axis whose pill is not a hunk count: its nodes
carry `adds`/`dels` — a file's own on a leaf, the subtree sum on a
directory — and the pill reads `+N -M` like the file header. The viewer's
`Sidebar.rebuildSymbolsAxis` loads the forest from `DATA.symbols` at boot
(flattening every node into `byId` for active-pill lookup) and
`Sidebar` renders it as an expand/collapse tree (`_symbolNode`) reusing
the existing pill machinery (`applyFilter`, the per-tab `<axis>:<id>` in
sessionStorage, count badges). Like the Files axis it's structural — present from boot,
never refreshed by an SSE pass (ADR 0001 Slice 5).

Filtering is hunk-granular, not symbol-precise: a pill resolves to the
*hunks* its symbols overlap, and focus renders those whole hunks live
(see [[collapsible-region]]). Two symbols in one hunk — adjacent edits
with no unchanged gap between them — share that hunk id, so focusing
either surfaces both. Sub-hunk narrowing would key on [[annotation-span]] ranges
(which carry line coordinates) but isn't done today.

**Stack document**
The account of a whole GitHub stack — Arc, Layers (contribution,
builds-on, review weight), Revisions (files more than one layer
touches) — shown whole on the stack page, and each layer's own entry
at the top of that layer's overview (ADR 0010). One pass
(`augment/stack_doc.py`) over every layer's title, description,
diffstat and hunk headers, with the multi-layer file list computed and
seeded; no layer augmentation and no tools, since the document exists to
say which layers to spend those on. Stored once per stack at
`<runs-root>/stacks/<owner>-<repo>-stack<n>.json`
(`stack_doc_schema.document_path`), beside the layer runs that share it;
it records each layer's `(number, head_sha, state)` and reads as stale
when the stack no longer matches, and a `format`: a file of another
format is not read. Each layer has a one-line `summary` for the stack
rail.

Every PR is served by one kind of server (`review/stack_server.py`):
one process, a session per PR opened, mounted at `/pr/<n>`, each
augmented on its own thread when opened. A stacked PR's is its stack's:
its root is the stack page (`stack.html`,
`viewer/assets/stack_page.ts`), with an SSE channel of its own at
`/events`, and its record is
`<runs-root>/stacks/<owner>-<repo>-stack<n>.server.json`, its log beside
it. A PR outside any stack has the same server with one mount and no
stack: no rail, no stack routes, its root redirects to the PR, and its
record is `<runs-root>/stacks/<owner>-<repo>-pr<n>.server.json` —
outside the run directory, because the server outlives the run of one
head. `scr pr` on a PR reuses its server (`servers.ensure_pr`:
`POST /open/<n>` to it, then `POST <mount>/refresh` when it holds the PR
at another head) or starts one with the run open (`--serve-run`);
`scr pr` on a stack's number reuses the stack's server or starts one
with no layer open (`servers.ensure_stack`, `--serve-stack <n>`) and
lands on the stack page. The server starts
generating the document when it starts, if it is missing or stale
(`StackService.start_generation`); it does not regenerate by itself
after that. Its root serves `GET /stack` (the layers with each one's
review status — `reviewed`, `processing`, `open`, `reviewed-earlier`,
`not-opened` — the document, and whether it is stale, `generating`, or
failed with `error`) and `POST /stack/refresh`,
all through `StackService` (`review/stack.py`); `POST /open/<n>` mounts a
PR (`StackServer.open_pr`).
The stack-wide SSE frame (`stack-status`) goes to every channel
unbuffered: a tab fetches the stack fresh on load.

**Refresh** (ADR 0011) re-reads a page's subject from GitHub: one
control in the top bar of every page whose counterpart is GitHub
(`viewer/assets/refresh.ts`). `POST /stack/refresh` re-reads the stack
and starts a generation only when the document is missing or stale; no
layer is re-reviewed. `POST <mount>/refresh` (`review/refresh.py`,
`LayerRefresher`) reads the PR's head and state. Head unmoved:
`ReviewSession.refresh` merges the PR's review comments into the store
(`CommentStore.merge_upstream` — upstream comments added, updated,
dropped; the reviewer's own never written), takes over the pending
review as at start, records the state, and publishes `refreshed`; no
tokens. Head moved: a run at the new head is mounted at the same prefix
(`StackServer.replace_run`) and the old session's tabs get `moved` and
reload; it is refused while the old head is still augmenting.

The reviewer's own comments cross a moved head (ADR 0012).
`carry.carry` copies the old store's drafts and pending-review comments
into the new run's store before the session mounts, each with its
`origin` (the line and the code around it). `placing.place` gives a
comment a line when its line's text is unique in the file at the new
head, or unique together with the lines around it; the comment then
carries the *moved from line N* chip until edited. The rest are
`unplaced`: not rendered in the diff, never sent, and Submit is refused
while one exists. The palette (`viewer/assets/palette.ts`, a button at
the end of the top bar) lists them with their original code; a card is
placed by dragging it onto a line or with its form
(`POST /comments/<id>/place`, `CommentStore.place`), and its unplaced
replies go with it. A pending-review comment cannot be moved on GitHub:
placing it leaves a withdrawn tombstone for the old comment and sends
the comment again from its new line. `scr review` has no refresh: its subject is the working
tree.

Every page of a stack's server shows one subject, the stack or one
layer, and carries the stack rail (`viewer/assets/stack.ts`) as the
layout's first cell: the stack icon, then a bead per layer, bottom of
the stack first. A bead's fill is the layer's review status, its shape
whether the PR is open (round) or merged/closed (square), its size the
document's review weight; the tooltip says all three in words. Closed
(the default) it is beads only; open, each row adds `#n` and the
summary. Choosing a bead opens the layer and navigates to its mount; the
payload is kept in sessionStorage so the next page draws the rail before
asking the server.

**Change explainer**
The generated document *about* a change, as opposed to the per-hunk
annotations *on* it — Background, Intuition, Code and Map, with typed
references into the diff (ADR 0007). Lives in `explainer.json` in the
[[run-directory]], generated by `serve_review` routes on request rather
than by the augment pipeline, and filled section by section as the
reviewer opens them.

The four sections are not four calls: sections are what a reader
navigates, a **pass** is what gets paid for, and `PROSE_PASSES` maps
between them. The skeleton writes the Map and assigns each prose section
the files it is about. Background is then one call keyed on `base_sha`
alone, so it survives head movement; Intuition and Code are one merged
call keyed on its seed, since they are the two that most need to agree
and the seed is the dominant cost to re-pay. Both prose passes get
`RepoTools` under one turn budget shared by the whole document
(`turns_used` on the file), and both cite the files they opened —
recorded from the tool surface rather than claimed by the model, and
rendered once per call. Every section carries its `pass_id`, so the
viewer never buys one call twice (ADR 0007 addendum).

Not a partition of hunks: the themes axis stays the only one of those.
References address a [[viewer-id]] — a file (`F<i>`) or a [[hunk]]
(`H<fi>_<hi>`), never a line range — and are validated by membership,
with invalid ones dropped, counted and surfaced. Index-based ids are
safe here precisely because the document is *not* durable across a
moving diff: it is discarded wholesale when `(base_sha, head_sha)`
changes, since re-anchoring prose that describes vanished code yields a
correct pointer to a wrong sentence.

The reviewed repo can add **house style** to the three explainer passes
— `[augment].explainer_prompt`, or `--explainer-prompt PATH` per run
(ADR 0007's second addendum). It reaches the document and nothing else:
`augment_run_dir` has no parameter for it, because the hunk intents are
what the document's claims are checked against and one instruction able
to shape both would let the two agree for the wrong reason. It also
widens nothing structural — the figure allowlists and reference
validation by membership do not consult the prompt.

Rendered in **overview mode**, which is orthogonal to [[fold-level]]
rather than a fifth value of it — it hides nothing, so it has no span
set, and leaving it restores the reviewer's zoom and hand-set folds
untouched. Inside the mode a reference opens the file it addresses in a
detail panel beside the document, with its own pane state — text-mode
folds and [[rendered-mode]]'s alike — so checking a claim costs no mode
switch and moves nothing in the diff; the panel's
"Open in diff" is the way out, a focus on the reference in the full
ladder (see [[fold-level]]). The viewer opens in
the mode when a document already exists, since showing one that is
written spends nothing; with none it opens on the diff, because entering
the mode is what buys the skeleton. A `mode=` in the URL hash outranks
both. The presentation vocabulary is `docs/explainer-presentation.md`,
and it has three consumers that must agree: the prompt
(`augment/prompts.py`), the stylesheet (`viewer/assets/viewer.css`) and
the figure sanitiser, which runs on the way to disk
(`augment/explainer_figures.py`, from `save_explainer`) and again at
render (`viewer/assets/explainer_figure.ts`).

The document **downloads** as one self-contained HTML file
(`viewer/assets/explainer_export.ts`), for sharing outside the viewer.
The press writes any unwritten prose section first and downloads after
the last lands; a section that cannot be written drops the download
with its name shown. The file is the pane's own render, serialised — not
a second renderer, which would be a fourth party to the vocabulary
contract above — with the viewer's controls translated: a reference
links to its file or hunk on the PR's diff (`#diff-<sha256(path)>`,
`R`/`L` line), or is text naming it in a local review; the skip box
links to its heading. A control the export does not translate throws.
CSS is read off the page's stylesheets (theme variables, explainer and
highlight.js rules), so it tracks the pane; a CSP allows inline styles
only.
