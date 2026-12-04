"""Placing a comment at a new head by the text of its line (ADR 0012).

A comment written against one version of a file is carried to another
by what its line says, not by diffing the two versions: after a
force-push or a rebase there may be no diff to follow. `Origin` is what
a comment remembers of where it was written — the line and its
neighbours — and `place` finds the one line of the new text it can only
mean, or none.
"""

from __future__ import annotations

from collections.abc import Sequence

from pydantic import BaseModel

#: Lines kept either side of the commented line.
CONTEXT = 3

#: A line with fewer letters and digits than this does not identify
#: itself (`}`, `)`, `else:`): it places only with its neighbours.
_SELF_IDENTIFYING = 6


class Origin(BaseModel):
    """Where a comment was written: the run, the line, and the code
    around it — `lines[index]` is the commented line.
    """

    run_id: str
    line: int
    lines: list[str]
    index: int

    @property
    def text(self) -> str:
        return self.lines[self.index]


def origin_of(run_id: str, source: Sequence[str], line: int) -> Origin | None:
    """The origin of a comment on 1-based `line` of `source`; None when
    the file has no such line.
    """
    if not 1 <= line <= len(source):
        return None
    start = max(0, line - 1 - CONTEXT)
    return Origin(run_id=run_id, line=line, lines=list(source[start : line + CONTEXT]), index=line - 1 - start)


def place(origin: Origin, target: Sequence[str]) -> int | None:
    """The 1-based line of `target` that `origin`'s comment belongs on,
    or None when no line, or more than one, could be it.

    A line whose trimmed text occurs once in `target` and identifies
    itself is the place. Otherwise the line must occur with the same
    nearest non-blank line before it and after it, exactly once.
    """
    text = origin.text.strip()
    if not text:
        return None
    candidates = [i for i, line in enumerate(target) if line.strip() == text]
    if len(candidates) == 1 and sum(ch.isalnum() for ch in text) >= _SELF_IDENTIFYING:
        return candidates[0] + 1
    before = _neighbour(origin.lines, origin.index, -1)
    after = _neighbour(origin.lines, origin.index, 1)
    if before is None and after is None:
        return None
    in_context = [i for i in candidates if _neighbour(target, i, -1) == before and _neighbour(target, i, 1) == after]
    return in_context[0] + 1 if len(in_context) == 1 else None


def _neighbour(lines: Sequence[str], index: int, step: int) -> str | None:
    """The nearest non-blank line from `index` in direction `step`,
    trimmed; None at the edge.
    """
    i = index + step
    while 0 <= i < len(lines):
        if lines[i].strip():
            return lines[i].strip()
        i += step
    return None


__all__ = ["CONTEXT", "Origin", "origin_of", "place"]
