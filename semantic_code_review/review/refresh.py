"""Refresh a PR's review from GitHub (ADR 0011).

`POST <mount>/refresh` lands here. The PR's head and state are read; a
head that has not moved refreshes the session in place
(`ReviewSession.refresh`: upstream comments merged, the pending review
taken over again); a head that has moved is followed — a run at the new
head mounted at the same prefix — where the server can do that and the
old session holds nothing of the reviewer's that the move would strand.
"""

from __future__ import annotations

import json
import threading
from collections.abc import Callable

from .. import git_ops, paths
from ..fetch import github, github_comments
from . import comments
from .session import ReviewSession, ReviewSessionError

#: Mount a run at the PR's current head in place of the session at a
#: prefix; returns the new run's id.
Follow = Callable[[str, ReviewSession], str]


class LayerRefresher:
    """Refreshes the sessions of one server, one refresh per mount at a
    time.

    `follow` is None on a server that cannot replace a mount; a moved
    head is then refused. `processing` says whether the session at a
    prefix is still being augmented.
    """

    def __init__(
        self,
        *,
        follow: Follow | None = None,
        processing: Callable[[str], bool] = lambda _prefix: False,
        pr_now: Callable[[github.PRRef], github.PrNow] = github.fetch_pr_now,
        fetch_comments: Callable[
            [paths.RunDir, github.PRRef, str], list[comments.Comment]
        ] = github_comments.fetch_placed_pr_comments,
    ) -> None:
        self._follow = follow
        self._processing = processing
        self._pr_now = pr_now
        self._fetch_comments = fetch_comments
        self._lock = threading.Lock()
        self._running: set[str] = set()

    def refresh(self, prefix: str, session: ReviewSession) -> dict[str, object]:
        """Refresh the session mounted at `prefix`. Answers
        `ReviewSession.refresh`'s result (`moved` false), or `moved`
        true with the new `head_sha` and `run_id` once the mount holds
        the run at the new head.

        Raises:
            ReviewSessionError: 409 — the counterpart is Claude; another
                refresh of this mount is running (`retry`); or the head
                moved and cannot be followed: the server does not
                replace mounts, the earlier head is still being
                reviewed, or the session holds the reviewer's own
                comments (`blocking` lists them). 502 — GitHub could
                not be asked.
        """
        if session.counterpart != "github":
            raise ReviewSessionError(409, "this review's counterpart is Claude; there is nothing to refresh")
        with self._lock:
            if prefix in self._running:
                raise ReviewSessionError(409, "a refresh is already running", retry=True)
            self._running.add(prefix)
        try:
            return self._refresh(prefix, session)
        finally:
            with self._lock:
                self._running.discard(prefix)

    def _refresh(self, prefix: str, session: ReviewSession) -> dict[str, object]:
        meta = json.loads(session.run_dir.meta.read_text(encoding="utf-8"))
        ref = github.parse_pr_url(str(meta["url"]))
        head_sha = str(meta["headRefOid"])
        try:
            now = self._pr_now(ref)
            if now.head_sha == head_sha:
                fetched = self._fetch_comments(session.run_dir, ref, head_sha)
                return session.refresh(fetched, state=now.state)
        except git_ops.GhError as e:
            raise ReviewSessionError(502, f"could not read #{ref.number} from GitHub: {e}") from e
        moved = f"#{ref.number} has moved to {now.head_sha[:8]}"
        if self._follow is None:
            raise ReviewSessionError(409, f"{moved}; run `scr pr` again to review it", head_sha=now.head_sha)
        if self._processing(prefix):
            raise ReviewSessionError(
                409, f"{moved}, and the review of {head_sha[:8]} is still running; refresh once it has finished"
            )
        held = session.reviewer_comments()
        if held:
            raise ReviewSessionError(
                409,
                f"{moved}; send and submit, or discard, your {len(held)} comment(s) on {head_sha[:8]} first",
                blocking=held,
                head_sha=now.head_sha,
            )
        return {"moved": True, "head_sha": now.head_sha, "run_id": self._follow(prefix, session)}


__all__ = ["Follow", "LayerRefresher"]
