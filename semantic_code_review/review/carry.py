"""Carrying the reviewer's comments to a run at a new head (ADR 0012).

When a refresh replaces a PR's mount with a run at the head it moved to,
the comments that are the reviewer's own — drafts, and those in the
pending review — go with it: each is placed by the text of its line
(`placing`) where that names one line of the new head, and is otherwise
left unplaced, for the reviewer to place from the palette.
"""

from __future__ import annotations

import dataclasses
import logging
import pathlib

from .. import paths
from ..format.parse import parse_raw_diff
from . import placing
from .comments import Comment, CommentStore

log = logging.getLogger(__name__)


@dataclasses.dataclass(frozen=True)
class Carried:
    """How many comment threads a carry placed, and how many it left
    for the palette.
    """

    placed: int
    unplaced: int


def carry(old: CommentStore, old_run: paths.RunDir, new_run: paths.RunDir) -> Carried:
    """Carry the reviewer's comments from `old` (the store of `old_run`)
    into `new_run`'s `comments.json`, before a session is mounted on it.

    A reply to an upstream comment goes where that comment is in the new
    run, or is unplaced when it is no longer there. Every other thread
    is carried unplaced, with its origin, and then placed if its line's
    text names one line of the file at the new head. Withdrawn
    tombstones are carried as they are, so their deletions still reach
    GitHub.
    """
    new = CommentStore(new_run.comments)
    mine = old.reviewers()
    ids = {c.id for c in mine}
    upstream = {c.id: c for c in old.all() if c.id not in ids}
    here = new.node_index()
    renames = _renames(new_run)
    prepared: list[Comment] = []
    roots: list[Comment] = []
    for c in mine:
        if c.withdrawn:
            prepared.append(c)
            continue
        parent = upstream.get(c.in_reply_to_id or "")
        if parent is not None:
            prepared.append(_under(c, new.find(here.get(parent.node_id or "", parent.id)), old_run))
            continue
        origin = c.origin if c.unplaced else _origin(c, old_run)
        prepared.append(c.model_copy(update={"unplaced": True, "origin": origin}))
        if c.in_reply_to_id not in ids:
            roots.append(prepared[-1])
    taken = {c.id for c in new.carry_in(prepared)}
    placed = 0
    for root in roots:
        if root.id not in taken or root.origin is None:
            continue
        path = renames.get(root.file, root.file) if root.side == "new" else root.file
        source = _lines(new_run.head if root.side == "new" else new_run.base, path)
        line = placing.place(root.origin, source) if source is not None else None
        if line is not None:
            new.place(root.id, file=path, side=root.side, line=line, by_hand=False)
            placed += 1
    return Carried(placed=placed, unplaced=len([r for r in roots if r.id in taken]) - placed)


def _under(c: Comment, parent: Comment | None, old_run: paths.RunDir) -> Comment:
    """A reply to an upstream comment, as it stands in the new run."""
    if parent is None or parent.withdrawn:
        return c.model_copy(update={"unplaced": True, "origin": _origin(c, old_run), "in_reply_to_id": None})
    return c.model_copy(
        update={
            "in_reply_to_id": parent.id,
            "file": parent.file,
            "side": parent.side,
            "line": parent.line,
            "head_line": parent.head_line,
            "anchor_status": parent.anchor_status,
        }
    )


def _origin(c: Comment, old_run: paths.RunDir) -> placing.Origin | None:
    source = _lines(old_run.head if c.side == "new" else old_run.base, c.file)
    line = c.head_line if c.head_line is not None and c.side == "new" else c.line
    return None if source is None else placing.origin_of(old_run.slug, source, line)


def _lines(worktree: pathlib.Path, rel: str) -> list[str] | None:
    """A worktree file's lines; None when it is absent or unreadable."""
    if not rel or ".." in pathlib.Path(rel).parts:
        return None
    path = worktree / rel
    try:
        return path.read_text(encoding="utf-8", errors="replace").splitlines() if path.is_file() else None
    except OSError:
        log.warning("carry: %s is unreadable", path, exc_info=True)
        return None


def _renames(run_dir: paths.RunDir) -> dict[str, str]:
    """Old path to new path for every file the run's diff renames."""
    parsed = parse_raw_diff(run_dir.raw_diff.read_text(encoding="utf-8"))
    return {f.old_path: f.path for f in parsed.files if f.old_path}


__all__ = ["Carried", "carry"]
