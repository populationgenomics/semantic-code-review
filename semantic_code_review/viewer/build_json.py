"""Transform an AnnotatedDiff + run metadata into the viewer JSON schema.

The viewer's JS consumes this structure directly; it does not re-parse
the unified diff. Per-hunk `rows` are pre-paired in
``viewer/hunk_layout.py`` (sequential `-`/`+` matching) so the renderer
can emit the side-by-side DOM without running a diff algorithm in the
browser.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .. import paths, structural
from ..augment import skip
from ..augment.schemas import (
    SMELL_CATALOGUE,
    AnnotatedDiff,
    AnnotatedFile,
    FileAnnotations,
    FileRole,
    Overview,
    PRInfo,
    lift_file,
)
from ..format.parse import parse_raw_diff
from . import fold_regions, hunk_layout


def build_viewer_json(
    diff: AnnotatedDiff,
    meta: dict[str, Any],
    head_dir: Path | None = None,
    base_dir: Path | None = None,
) -> dict[str, Any]:
    # Parse the head/base Symbol trees once per file and share them: the
    # Symbols axis reads the base→head delta, each FileBlock's rows are
    # positioned and its fold regions computed against them.
    file_syms = [_file_symbols(f, base_dir, head_dir) for f in diff.files]
    return {
        "version": "1",
        "pr": _pr_block(diff, meta),
        "smells_catalogue": {
            tag: {
                "label": d.label,
                "severity": d.severity.value,
                "color": d.color,
            }
            for tag, d in SMELL_CATALOGUE.items()
        },
        "files": [_file_block(f, i, file_syms[i]) for i, f in enumerate(diff.files)],
        "groups": _group_blocks(diff),
        "symbols": _symbol_blocks(diff, file_syms),
    }


def build_pending_viewer_json(run_dir: paths.RunDir, skip_globs: tuple[str, ...] = ()) -> dict[str, Any]:
    """Build viewer JSON from raw.diff alone, before augmentation runs.

    Annotations are empty except for skipped files (lock/vendored/binary,
    per `skip.should_skip`), which are pre-marked GENERATED — the same
    files `augment_run_dir` won't dispatch. This keeps the pending page's
    progress grid in step with what the pipeline actually analyses;
    without it, a skipped file's hunks sit "queued" forever because no
    per-hunk event ever arrives for them. The top-level `pending` flag
    drives the "analysing…" placeholders for the files that *are* queued.
    Replaced by a full re-render when the augmentation pass completes.

    `skip_globs` must match what `augment_run_dir` is given (config
    `[augment].skip_globs`), or the two disagree on the skip set.
    """
    meta = json.loads(run_dir.meta.read_text(encoding="utf-8"))
    parsed = parse_raw_diff(run_dir.raw_diff.read_text(encoding="utf-8"))
    pr = PRInfo(
        pr_url=meta.get("url", ""),
        base_sha=meta.get("baseRefOid", ""),
        head_sha=meta.get("headRefOid", ""),
        model="",
    )

    def _pending_ann(path: str) -> FileAnnotations:
        if skip.should_skip(path, skip_globs):
            return FileAnnotations(role=FileRole.GENERATED, summary=skip.SKIP_SUMMARY, skipped=True)
        return FileAnnotations()

    diff = AnnotatedDiff(
        version=parsed.version,
        pr=pr,
        files=[lift_file(pf, ann=_pending_ann(pf.path)) for pf in parsed.files],
    )
    head_dir = run_dir.head
    base_dir = run_dir.base
    data = build_viewer_json(
        diff,
        meta,
        head_dir=head_dir if head_dir.exists() else None,
        base_dir=base_dir if base_dir.exists() else None,
    )
    data["pending"] = True
    return data


@dataclass(frozen=True)
class ViewerIdIndex:
    """Every viewer id one build of a diff addresses.

    The [[change-explainer]] validates its references by membership here
    (ADR 0007): a reference naming an id outside these sets is dropped,
    counted and surfaced. Position-derived, so an index is valid only
    for the build it came from.
    """

    files: frozenset[str]
    hunks: frozenset[str]


def viewer_id_index(diff: AnnotatedDiff) -> ViewerIdIndex:
    """Enumerate the `F<i>` / `H<fi>_<hi>` ids this diff renders as."""
    return ViewerIdIndex(
        files=frozenset(f"F{fi}" for fi in range(len(diff.files))),
        hunks=frozenset(f"H{fi}_{hi}" for fi, f in enumerate(diff.files) for hi in range(len(f.hunks))),
    )


def _group_blocks(diff: AnnotatedDiff) -> list[dict[str, Any]]:
    """Translate Overview.groups into viewer-friendly blocks.

    Each member's (path, hunk_index) becomes a stable viewer hunk id
    of the form "H{fileIdx}_{hunkIdx}", matching the per-hunk block.
    Members whose path isn't in the diff (e.g. the file got filtered
    after the overview ran) are silently dropped.
    """
    ov = diff.overview
    if not isinstance(ov, Overview) or not ov.groups:
        return []
    path_to_file_idx = {fp.path: i for i, fp in enumerate(diff.files)}
    out: list[dict[str, Any]] = []
    for gi, g in enumerate(ov.groups):
        hunk_ids: list[str] = []
        for m in g.members:
            fi = path_to_file_idx.get(m.path)
            if fi is None:
                continue
            hunk_ids.append(f"H{fi}_{m.hunk_index}")
        if not hunk_ids:
            continue
        out.append(
            {
                "id": f"G{gi}",
                "title": g.title,
                "rationale": g.rationale,
                "hunk_ids": hunk_ids,
            }
        )
    return out


@dataclass
class _SymNode:
    """A node in the per-file changed-symbol tree (slice 5 nesting).

    Directly-changed symbols carry a `status`; ancestors synthesized only
    to give a changed descendant its context have `status=None`, as does a
    symbol that merely moved. `reason` refines a `modified` status into
    `signature` or `body`. `name` is the short segment (the title shown in
    the tree); `hunk_ids` is the distinct subtree union, filled bottom-up
    by `_rollup`.
    """

    qn: str
    parent: str | None
    name: str = ""
    kind: str = ""
    status: str | None = None
    reason: str | None = None
    start_line: int = 0
    own_hunks: list[str] = field(default_factory=list)
    children: list[str] = field(default_factory=list)
    hunk_ids: list[str] = field(default_factory=list)


@dataclass
class _FileSymbols:
    """One file's base/head source, and the `Symbol` forests parsed from it.

    A source is None when that side has no file or no worktree. Both
    forests are empty for an unsupported language or an unavailable
    worktree — the same graceful-degradation guard the changed-symbol
    delta uses, so a file with no parse simply carries no spans. The
    sources ride along because `structural.diff_file` compares span text
    to tell a moved definition from an edited one, and the file block
    counts the post-image's lines and folds both sides.
    """

    base: list[structural.Symbol] = field(default_factory=list)
    head: list[structural.Symbol] = field(default_factory=list)
    base_src: str | None = None
    head_src: str | None = None


def _file_symbols(
    f: AnnotatedFile,
    base_dir: Path | None,
    head_dir: Path | None,
) -> _FileSymbols:
    """Read one file's base/head source and parse its `Symbol` forests."""
    base_src = _read_tree_source(base_dir, f.old_path or f.path)
    head_src = _read_tree_source(head_dir, f.path)
    lang = structural.language_for_path(f.path)
    if lang is None:
        return _FileSymbols(base_src=base_src, head_src=head_src)
    return _FileSymbols(
        base=structural.outline_symbols(base_src, lang) if base_src is not None else [],
        head=structural.outline_symbols(head_src, lang) if head_src is not None else [],
        base_src=base_src,
        head_src=head_src,
    )


def _fold_spans(symbols: list[structural.Symbol], depth: int = 0) -> list[dict[str, Any]]:
    """Flatten a `Symbol` forest to per-definition line spans, depth-first.

    Each entry is `{start_line, end_line, kind, qualified_name, depth}` —
    what `hunk_layout.position_runs` scores seams against. Source order is
    preserved; `depth` is the nesting level (0 for top-level defs).
    """
    out: list[dict[str, Any]] = []
    for s in symbols:
        out.append(
            {
                "start_line": s.range.start_line,
                "end_line": s.range.end_line,
                "kind": s.kind,
                "qualified_name": s.qualified_name,
                "depth": depth,
            }
        )
        out.extend(_fold_spans(s.children, depth + 1))
    return out


def file_fold_spans(
    f: AnnotatedFile,
    base_dir: Path | None,
    head_dir: Path | None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Flattened per-side definition spans for one file, as `(head, base)`.

    What `layout_hunk_rows` positions runs against. Empty lists for an
    unsupported language / unavailable worktree.
    """
    syms = _file_symbols(f, base_dir, head_dir)
    return _fold_spans(syms.head), _fold_spans(syms.base)


def _symbol_blocks(
    diff: AnnotatedDiff,
    file_syms: list[_FileSymbols],
) -> list[dict[str, Any]]:
    """Deterministic Symbols axis: a nested changed-symbol tree (ADR 0001).

    The tree-sitter base→head set-diff (`structural.diff_file`) gives the
    added / modified / removed symbols per file; each is mapped to the
    viewer hunk ids whose line span its *live*-side range overlaps (head
    for added/modified, base for removed). Changed symbols are then nested
    by `qualified_name` (class ▸ method): a changed method renders under
    its enclosing class even when the class itself is unchanged — those
    ancestors are synthesized as context nodes from the live forest.

    A `moved` symbol is context, not a change: its text is byte-identical
    across the revisions, so it renders only when a changed descendant
    keeps it alive, exactly like an unchanged ancestor. Without that the
    axis is mostly noise — on a measured 6-file diff, 245 of 262
    same-name-both-sides symbols had shifted only because lines above
    them moved.

    A parent's `hunk_ids` is the union of its subtree's hunks (clicking it
    filters to every changed descendant); a leaf carries only its own.
    Any node whose whole subtree touches no hunk yields no block, so every
    pill filters to at least one hunk. Absent entirely when neither
    worktree is available or the language is unsupported — those files
    carry empty `file_syms` and are skipped.
    """
    out: list[dict[str, Any]] = []
    counter = [0]
    for fi, (f, syms) in enumerate(zip(diff.files, file_syms, strict=False)):
        base_syms, head_syms = syms.base, syms.head
        if not base_syms and not head_syms:
            continue
        delta = structural.diff_file(f.path, base_syms, head_syms, base_src=syms.base_src, head_src=syms.head_src)
        head_spans = [
            (h.parsed.new_start, h.parsed.new_start + h.parsed.new_count - 1, f"H{fi}_{hi}")
            for hi, h in enumerate(f.hunks)
        ]
        base_spans = [
            (h.parsed.old_start, h.parsed.old_start + h.parsed.old_count - 1, f"H{fi}_{hi}")
            for hi, h in enumerate(f.hunks)
        ]
        out.extend(_symbol_tree_blocks(f.path, delta, head_spans, base_spans, head_syms, base_syms, counter))
    return out


def _symbol_tree_blocks(
    path: str,
    delta: structural.SymbolDelta,
    head_spans: list[tuple[int, int, str]],
    base_spans: list[tuple[int, int, str]],
    head_syms: list[structural.Symbol],
    base_syms: list[structural.Symbol],
    counter: list[int],
) -> list[dict[str, Any]]:
    """Build one file's nested changed-symbol blocks (see `_symbol_blocks`)."""
    # Live side is head for added/modified, base for removed. `delta.moved`
    # is deliberately absent: byte-identical code is context, not a change.
    changed: dict[str, tuple[str, structural.ChangedSymbol, list[str]]] = {}
    for status, spans, syms in (
        ("added", head_spans, delta.added),
        ("modified", head_spans, delta.modified),
        ("removed", base_spans, delta.removed),
    ):
        for cs in syms:
            changed[cs.qualified_name] = (status, cs, _overlapping_hunks(spans, cs.range))
    if not changed:
        return []

    nodes: dict[str, _SymNode] = {}

    def ensure(qn: str) -> _SymNode:
        node = nodes.get(qn)
        if node is not None:
            return node
        parent_qn = qn.rsplit(".", 1)[0] if "." in qn else None
        node = _SymNode(qn=qn, parent=parent_qn)
        nodes[qn] = node
        if parent_qn is not None:
            parent = ensure(parent_qn)
            if qn not in parent.children:
                parent.children.append(qn)
        return node

    for qn, (status, cs, hids) in changed.items():
        node = ensure(qn)
        node.status, node.kind, node.name = status, cs.kind, cs.name
        node.reason = cs.reason.value if cs.reason is not None else None
        node.start_line, node.own_hunks = cs.range.start_line, hids

    # Fill metadata for synthesized ancestors from the live forests so the
    # context node shows the class's real name/kind, not just a name guess.
    head_flat = structural.flatten(head_syms)
    base_flat = structural.flatten(base_syms)
    for qn, node in nodes.items():
        if node.status is None:
            sym = head_flat.get(qn) or base_flat.get(qn)
            node.name = sym.name if sym else qn.rsplit(".", 1)[-1]
            node.kind = sym.kind if sym else "container"
            node.start_line = sym.range.start_line if sym else 0

    def rollup(qn: str) -> list[str]:
        node = nodes[qn]
        node.children.sort(key=lambda c: (nodes[c].start_line, c))
        ids = list(node.own_hunks)
        for c in node.children:
            for h in rollup(c):
                if h not in ids:
                    ids.append(h)
        node.hunk_ids = sorted(ids, key=_hunk_sort_key)
        return node.hunk_ids

    roots = sorted(
        (qn for qn, n in nodes.items() if n.parent not in nodes),
        key=lambda q: (nodes[q].start_line, q),
    )
    for r in roots:
        rollup(r)

    def emit(qn: str) -> dict[str, Any] | None:
        node = nodes[qn]
        if not node.hunk_ids:  # nothing in this subtree touches a hunk
            return None
        rationale = _symbol_rationale(node, path)
        block: dict[str, Any] = {
            "id": f"SY{counter[0]}",
            "title": node.name,
            "rationale": rationale,
            "hunk_ids": node.hunk_ids,
        }
        counter[0] += 1
        children = [b for c in node.children if (b := emit(c)) is not None]
        if children:
            block["children"] = children
        return block

    return [b for r in roots if (b := emit(r)) is not None]


def _symbol_rationale(node: _SymNode, path: str) -> str:
    """One line of context under a Symbols-axis pill."""
    if node.status is None:
        return f"{node.kind} (unchanged) in {path}"
    if node.reason is not None:
        return f"{node.kind} {node.reason} changed in {path}"
    return f"{node.status} {node.kind} in {path}"


def _hunk_sort_key(hid: str) -> tuple[int, int]:
    """Sort key for "H{file}_{hunk}" ids → (file_idx, hunk_idx)."""
    try:
        fi, hi = hid[1:].split("_", 1)
        return int(fi), int(hi)
    except (ValueError, IndexError):
        return 0, 0


def _overlapping_hunks(
    spans: list[tuple[int, int, str]],
    rng: structural.SymbolRange,
) -> list[str]:
    """Hunk ids whose [start, end] line span overlaps `rng`.

    Empty hunk spans (count 0 — e.g. a pure deletion on the head side)
    have end < start and so never overlap.
    """
    return [hid for start, end, hid in spans if start <= end and rng.start_line <= end and start <= rng.end_line]


def _read_tree_source(tree_dir: Path | None, rel_path: str) -> str | None:
    """Read `rel_path` from a worktree dir, or None if unavailable."""
    if tree_dir is None:
        return None
    path = tree_dir / rel_path
    if not path.exists() or not path.is_file():
        return None
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None


def _pr_block(diff: AnnotatedDiff, meta: dict[str, Any]) -> dict[str, Any]:
    ov = diff.overview if isinstance(diff.overview, Overview) else None
    return {
        "title": meta.get("title", ""),
        "number": _try_int(meta.get("number") or _number_from_url(meta.get("url", ""))),
        "repo": _repo_from_url(meta.get("url", "")),
        "base_sha": diff.pr.base_sha,
        "head_sha": diff.pr.head_sha,
        "author": (meta.get("author") or {}).get("login", ""),
        "url": meta.get("url", ""),
        # open | merged | closed; None for a local review, and for a PR
        # run materialised before the state was recorded.
        "state": str(meta["state"]).lower() if meta.get("state") else None,
        "summary": ov.summary if ov else "",
        "themes": ov.themes if ov else [],
        "callgraph_edges": [e.model_dump(by_alias=True) for e in (ov.callgraph_edges if ov else [])],
    }


def _file_block(f: AnnotatedFile, idx: int, syms: _FileSymbols) -> dict[str, Any]:
    head_spans = _fold_spans(syms.head)
    base_spans = _fold_spans(syms.base)
    rows = [hunk_layout.layout_hunk_rows(h.parsed, head_spans, base_spans) for h in f.hunks]
    hunks = [hunk_layout.build_hunk_viewer_block(h, idx, hi, rows[hi]) for hi, h in enumerate(f.hunks)]
    adds = sum(h["adds"] for h in hunks)
    dels = sum(h["dels"] for h in hunks)
    ann = f.ann
    head_lines = _split_lines(syms.head_src)
    return {
        "id": f"F{idx}",
        "path": f.path,
        "old_path": f.old_path,
        "status": ann.role.value if ann.role else "modified",
        "language": ann.lang or _lang_from_path(f.path),
        "adds": adds,
        "dels": dels,
        "summary": ann.summary,
        "symbols": ann.symbols.model_dump() if ann.symbols else {"added": [], "modified": [], "removed": []},
        "fold_regions": _fold_region_blocks(f, syms, rows, head_lines),
        "head_line_count": None if head_lines is None else len(head_lines),
        "hunks": hunks,
    }


def _fold_region_blocks(
    f: AnnotatedFile,
    syms: _FileSymbols,
    rows: list[list[hunk_layout.Row]],
    head_lines: list[str] | None,
) -> list[dict[str, Any]]:
    """The file's whole-file fold regions, each carrying its persisted
    summary (`FileAnnotations.fold_descriptions`) or "".

    A binary file's text is not structure; it gets none.
    """
    if f.ann.role is FileRole.BINARY:
        return []
    regions = fold_regions.compute_fold_regions(
        [(h.parsed, r) for h, r in zip(f.hunks, rows, strict=True)],
        head_lines,
        _split_lines(syms.base_src),
        syms.head,
        syms.base,
        has_grammar=structural.language_for_path(f.path) is not None,
        path=f.path,
    )
    summaries = {
        (fd.context, fd.right_start, fd.right_end, fd.left_start, fd.left_end): fd.summary
        for fd in f.ann.fold_descriptions
    }
    return [r.to_dict(summary=summaries.get(r.key, "")) for r in regions]


def _split_lines(text: str | None) -> list[str] | None:
    r"""`text` as the lines the diff numbers (line n is index n - 1), or
    None for no file. Splits on "\n" only, as tree-sitter counts rows and
    the viewer's `FileTextCache.splitLines` splits; a trailing newline
    closes the last line rather than opening an empty one, so a line
    number `len()` admits indexes the fetched text.
    """
    if text is None:
        return None
    lines = text.split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    return lines


# Maps a file extension to a highlight.js language *registered in the
# vendored build* (see vendor/highlight.min.js; the set is asserted in
# tests/test_viewer_json.py). An unmapped extension yields "", which the
# viewer renders as plain text. Values must be canonical hljs names, not
# aliases, so the test guard stays simple.
_LANG_BY_EXT = {
    # Python / JS / TS (incl. the module variants the structural layer parses)
    ".py": "python",
    ".js": "javascript",
    ".jsx": "javascript",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".ts": "typescript",
    ".tsx": "typescript",
    ".mts": "typescript",
    ".cts": "typescript",
    # Systems / compiled
    ".go": "go",
    ".rs": "rust",
    ".c": "c",
    ".h": "c",
    ".cc": "cpp",
    ".cpp": "cpp",
    ".cxx": "cpp",
    ".hpp": "cpp",
    ".hh": "cpp",
    ".cs": "csharp",
    ".java": "java",
    ".kt": "kotlin",
    ".kts": "kotlin",
    ".swift": "swift",
    ".vb": "vbnet",
    # Scripting
    ".rb": "ruby",
    ".php": "php",
    ".lua": "lua",
    ".pl": "perl",
    ".pm": "perl",
    ".r": "r",
    ".sh": "bash",
    ".bash": "bash",
    ".zsh": "bash",
    # Web / styling
    ".css": "css",
    ".scss": "scss",
    ".sass": "scss",
    ".less": "less",
    ".html": "xml",
    ".xml": "xml",
    ".svg": "xml",
    # Data / config / docs
    ".yaml": "yaml",
    ".yml": "yaml",
    ".json": "json",
    ".toml": "ini",
    ".ini": "ini",
    ".cfg": "ini",
    ".sql": "sql",
    ".graphql": "graphql",
    ".gql": "graphql",
    ".md": "markdown",
    ".markdown": "markdown",
    ".diff": "diff",
    ".patch": "diff",
}


def _lang_from_path(path: str) -> str:
    p = Path(path)
    return _LANG_BY_EXT.get(p.suffix.lower(), "")


def _number_from_url(url: str) -> str:
    if "/pull/" in url:
        return url.rsplit("/pull/", 1)[1].split("/", maxsplit=1)[0]
    return ""


def _repo_from_url(url: str) -> str:
    # https://github.com/owner/repo/pull/N -> owner/repo
    parts = url.split("/")
    if len(parts) >= 5 and "github.com" in parts[2]:
        return f"{parts[3]}/{parts[4]}"
    return ""


def _try_int(value: Any) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None
