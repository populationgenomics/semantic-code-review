"""Refresh (ADR 0011): a PR's review re-read from GitHub.

The comment store's merge of upstream comments, the session's refresh
for a head that has not moved, and the refresher's choice between that
and following a moved head. GitHub is faked at the two calls the
refresher makes and at the session's `ReviewSink`.
"""

from __future__ import annotations

import json
import threading
import urllib.error
import urllib.request
from typing import Any

import pytest

from semantic_code_review import errors, git_ops, paths
from semantic_code_review.fetch import github, github_comments
from semantic_code_review.review import pending_review, refresh
from semantic_code_review.review.comments import Comment, CommentStore
from semantic_code_review.review.server import ReviewServer
from tests.test_review_session_github import FakeSink, _Harness, _ingested, _note, _seeded

HEAD = "a" * 40
MOVED = "b" * 40


def _upstream(cid: str = "gh-1", **extra: Any) -> Comment:
    base: dict[str, Any] = {"source": "github", "node_id": f"N_{cid}", "body": "theirs", "updated_at": 1.0}
    base.update(extra)
    return Comment(id=cid, file="a.py", side="new", line=3, created_at=1.0, **base)


def _store(run_dir: paths.RunDir, *seed: Comment) -> CommentStore:
    run_dir.comments.write_text(json.dumps({"comments": [c.model_dump() for c in seed]}), encoding="utf-8")
    return CommentStore(run_dir.comments)


# --- CommentStore.merge_upstream ---------------------------------------------


def test_merge_adds_updates_and_drops_upstream_comments(run_dir: paths.RunDir) -> None:
    store = _store(run_dir, _upstream("gh-1"), _upstream("gh-2"), _upstream("gh-3"))
    merge = store.merge_upstream(
        [
            _upstream("gh-1"),
            _upstream("gh-2", body="edited", thread_resolved=True),
            _upstream("gh-4", in_reply_to_id="gh-1"),
        ]
    )
    assert [c.id for c in merge.added] == ["gh-4"]
    assert [(c.id, c.body, c.thread_resolved) for c in merge.updated] == [("gh-2", "edited", True)]
    assert merge.removed == ["gh-3"]
    assert sorted(c.id for c in store.all()) == ["gh-1", "gh-2", "gh-4"]
    # What was written is what a restart reads.
    assert sorted(c.id for c in CommentStore(run_dir.comments).all()) == ["gh-1", "gh-2", "gh-4"]


def test_merge_never_writes_the_reviewers_own_comments(run_dir: paths.RunDir) -> None:
    store = _store(run_dir)
    store.upsert(_note("draft"))
    # GitHub lists the reviewer's pending comment, as it does to its author.
    store.adopt(Comment(id="gh-9", file="a.py", side="new", line=3, body="mine", node_id="N_9"))
    before = {c.id: c for c in store.all()}
    merge = store.merge_upstream([_upstream("gh-9", node_id="N_9", body="GitHub's copy")])
    assert (merge.added, merge.updated, merge.removed) == ([], [], [])
    assert {c.id: c for c in store.all()} == before


def test_merge_matches_a_comment_submitted_from_here_by_its_node_id(run_dir: paths.RunDir) -> None:
    submitted = _upstream("local-1", node_id="N_x", delivery="delivered", deliveries=1, derived_from="H0:smell:perf")
    store = _store(run_dir, submitted)
    merge = store.merge_upstream(
        [_upstream("gh-50", node_id="N_x", body="edited on GitHub"), _upstream("gh-51", in_reply_to_id="gh-50")]
    )
    # One comment, under the id the store knows it by; the reply hangs off that id.
    assert [(c.id, c.body, c.deliveries, c.derived_from) for c in merge.updated] == [
        ("local-1", "edited on GitHub", 1, "H0:smell:perf")
    ]
    assert [(c.id, c.in_reply_to_id) for c in merge.added] == [("gh-51", "local-1")]
    assert sorted(c.id for c in store.all()) == ["gh-51", "local-1"]


def test_merge_without_node_ids_drops_nothing_held_under_a_local_id(run_dir: paths.RunDir) -> None:
    store = _store(run_dir, _upstream("local-1", node_id="N_x"), _upstream("gh-2"))
    merge = store.merge_upstream([_upstream("gh-7", node_id=None)])
    assert merge.removed == ["gh-2"]
    assert sorted(c.id for c in store.all()) == ["gh-7", "local-1"]


def test_an_unchanged_merge_writes_nothing(run_dir: paths.RunDir) -> None:
    store = _store(run_dir, _upstream("gh-1"))
    stamp = run_dir.comments.stat().st_mtime_ns
    merge = store.merge_upstream([_upstream("gh-1")])
    assert (merge.added, merge.updated, merge.removed) == ([], [], [])
    assert run_dir.comments.stat().st_mtime_ns == stamp


# --- ReviewSession.refresh -----------------------------------------------------


def test_refresh_merges_takes_over_the_pending_review_and_tells_every_tab(run_dir: paths.RunDir) -> None:
    h = _seeded(run_dir, _ingested("gh-1"), _ingested("gh-2", node_id="PRRC_2"))
    h.session.set_viewer_json({"version": "1", "files": [], "pr": {"number": 7, "state": "open"}})
    h.session.upsert_comment(_note("mine"))
    h.sink.pending = pending_review.Resumed(comments=[], reclaimed=["gh-5"], unanchored=0)
    fetched = [
        _ingested("gh-1").model_copy(update={"body": "edited"}),
        # The reviewer's own pending comment, made on GitHub since.
        _ingested("gh-5", node_id="PRRC_5"),
    ]

    result = h.session.refresh(fetched, state="merged")

    assert result["moved"] is False
    assert (result["state"], result["comments"]) == ("merged", {"added": 1, "updated": 1, "removed": 1})
    by_id = h.by_id()
    assert sorted(by_id) == ["gh-1", "gh-5", "mine"]
    assert by_id["gh-1"].body == "edited"
    assert (by_id["gh-5"].source, by_id["gh-5"].delivery) == ("local", "delivered")
    assert by_id["mine"].is_draft
    assert h.kinds() == ["resume", "reconcile"]
    assert h.frames.payloads("comment-deleted") == [{"id": "gh-2"}]
    assert h.frames.payloads("refreshed") == [result]
    assert h.session.data_json()["pr"] == {"number": 7, "state": "merged"}


def test_refresh_relays_a_refusal_and_is_for_github_only(run_dir: paths.RunDir, tmp_path) -> None:
    h = _Harness(run_dir)
    h.sink.resume_refused = True
    with pytest.raises(errors.ScrError) as e:
        h.session.refresh([], state="open")
    assert e.value.status == 502
    assert h.frames.payloads("refreshed") == []


# --- LayerRefresher ------------------------------------------------------------


class _Pr:
    """The PR as GitHub reports it, and what the refresher asked."""

    def __init__(self) -> None:
        self.now = github.PrNow(head_sha=HEAD, state="open")
        self.comments: list[Comment] = []
        self.followed: list[str] = []
        self.processing = False
        self.down = False

    def pr_now(self, ref: github.PRRef) -> github.PrNow:
        if self.down:
            raise git_ops.GhError("HTTP 503")
        assert (ref.slug, ref.number) == ("o/r", 7)
        return self.now

    def fetch_comments(self, _run_dir: paths.RunDir, _ref: github.PRRef, head_sha: str) -> list[Comment]:
        assert head_sha == HEAD
        return self.comments

    def follow(self, prefix: str, _session: object) -> str:
        self.followed.append(prefix)
        return "o-r-pr7-bbbbbbbb"

    def refresher(self, *, follows: bool = True) -> refresh.LayerRefresher:
        return refresh.LayerRefresher(
            follow=self.follow if follows else None,
            processing=lambda _prefix: self.processing,
            pr_now=self.pr_now,
            fetch_comments=self.fetch_comments,
        )


@pytest.fixture
def pr_run(run_dir: paths.RunDir) -> paths.RunDir:
    meta = {"number": 7, "url": "https://github.com/o/r/pull/7", "headRefOid": HEAD}
    run_dir.meta.write_text(json.dumps(meta), encoding="utf-8")
    return run_dir


def _refusal(op) -> errors.ScrError:
    with pytest.raises(errors.ScrError) as e:
        op()
    return e.value


def test_an_unmoved_head_refreshes_in_place(pr_run: paths.RunDir) -> None:
    h, pr = _Harness(pr_run), _Pr()
    pr.comments = [_ingested("gh-1")]
    result = pr.refresher().refresh("/pr/7", h.session)
    assert (result["moved"], result["comments"]["added"], pr.followed) == (False, 1, [])


def test_a_moved_head_is_followed_when_nothing_would_be_left_behind(pr_run: paths.RunDir) -> None:
    h, pr = _seeded(pr_run, _ingested("gh-1")), _Pr()
    pr.now = github.PrNow(head_sha=MOVED, state="open")
    result = pr.refresher().refresh("/pr/7", h.session)
    assert result == {"moved": True, "head_sha": MOVED, "run_id": "o-r-pr7-bbbbbbbb"}
    assert pr.followed == ["/pr/7"]
    # Nothing was asked of the old head's session.
    assert h.sink.calls == []


def test_a_moved_head_is_refused_while_the_reviewer_holds_comments(pr_run: paths.RunDir) -> None:
    h, pr = _Harness(pr_run), _Pr()
    h.session.upsert_comment(_note("draft"))
    h.session.upsert_comment(_note("sent", body="in the pending review"))
    h.session.send_comment("sent")
    pr.now = github.PrNow(head_sha=MOVED, state="open")
    e = _refusal(lambda: pr.refresher().refresh("/pr/7", h.session))
    assert e.status == 409
    assert "your 2 comment(s) on aaaaaaaa first" in str(e)
    assert [(b["id"], b["delivery"]) for b in e.body()["blocking"]] == [("draft", "draft"), ("sent", "delivered")]
    assert pr.followed == []


def test_a_moved_head_is_refused_mid_review_and_where_mounts_are_not_replaced(pr_run: paths.RunDir) -> None:
    h, pr = _Harness(pr_run), _Pr()
    pr.now = github.PrNow(head_sha=MOVED, state="open")
    pr.processing = True
    e = _refusal(lambda: pr.refresher().refresh("/pr/7", h.session))
    assert (e.status, "is still running" in str(e)) == (409, True)
    e = _refusal(lambda: pr.refresher(follows=False).refresh("", h.session))
    assert (e.status, "run `scr pr` again" in str(e)) == (409, True)
    assert pr.followed == []


def test_github_being_down_is_a_502_and_one_refresh_runs_at_a_time(pr_run: paths.RunDir) -> None:
    h, pr = _Harness(pr_run), _Pr()
    pr.down = True
    assert _refusal(lambda: pr.refresher().refresh("/pr/7", h.session)).status == 502

    pr.down = False
    entered, release = threading.Event(), threading.Event()

    def slow(_run_dir: paths.RunDir, _ref: github.PRRef, _head: str) -> list[Comment]:
        entered.set()
        release.wait(timeout=5)
        return []

    refresher = refresh.LayerRefresher(pr_now=pr.pr_now, fetch_comments=slow)
    first = threading.Thread(target=lambda: refresher.refresh("/pr/7", h.session))
    first.start()
    assert entered.wait(timeout=5)
    e = _refusal(lambda: refresher.refresh("/pr/7", h.session))
    assert (e.status, e.body().get("retry")) == (409, True)
    release.set()
    first.join(timeout=5)
    # The slot is free again.
    assert refresher.refresh("/pr/7", h.session)["moved"] is False


# --- the route -------------------------------------------------------------------


def _post(url: str) -> tuple[int, dict]:
    req = urllib.request.Request(url, data=b"", method="POST")
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


def test_the_refresh_route_answers_for_a_pr_and_refuses_a_local_review(pr_run: paths.RunDir, tmp_path) -> None:
    pr = _Pr()
    pr.comments = [_ingested("gh-1")]
    srv = ReviewServer(
        run_dir=pr_run,
        viewer_json={"version": "1", "files": [], "pr": {"number": 7}},
        counterpart="github",
        github=FakeSink(),
        argv=(),
        refresher=pr.refresher(follows=False),
        prefs_path=tmp_path / "prefs.json",
    )
    srv.start()
    try:
        code, body = _post(f"{srv.url()}/refresh")
        assert (code, body["moved"], body["comments"]["added"], body["state"]) == (200, False, 1, "open")
    finally:
        srv.stop()

    local = paths.RunDir(tmp_path / "local").create()
    srv = ReviewServer(
        run_dir=local,
        viewer_json={"version": "1", "files": []},
        counterpart="claude",
        argv=(),
        prefs_path=tmp_path / "prefs.json",
    )
    srv.start()
    try:
        assert _post(f"{srv.url()}/refresh")[0] == 409
    finally:
        srv.stop()


# --- what the refresher asks GitHub ----------------------------------------------


def test_fetch_pr_now_reads_the_head_and_state(monkeypatch) -> None:
    asked: list[tuple[str, ...]] = []

    def gh(*args: str) -> tuple[int, str, str]:
        asked.append(args)
        return 0, json.dumps({"headRefOid": MOVED, "state": "MERGED"}), ""

    monkeypatch.setattr(git_ops, "gh_capture", gh)
    assert github.fetch_pr_now(github.PRRef("o", "r", 7)) == github.PrNow(head_sha=MOVED, state="merged")
    assert asked == [("pr", "view", "7", "--repo", "o/r", "--json", "headRefOid,state")]
    monkeypatch.setattr(git_ops, "gh_capture", lambda *_a: (1, "", "HTTP 404"))
    with pytest.raises(git_ops.GhError, match="HTTP 404"):
        github.fetch_pr_now(github.PRRef("o", "r", 7))


def test_a_refresh_fetch_needs_the_thread_metadata(monkeypatch, run_dir: paths.RunDir) -> None:
    monkeypatch.setattr(git_ops, "gh_capture", lambda *_a: (0, "[]", ""))

    def no_metadata(_ref: github.PRRef) -> dict:
        raise git_ops.GhError("graphql down")

    monkeypatch.setattr(github_comments, "fetch_review_thread_metadata", no_metadata)
    ref = github.PRRef("o", "r", 7)
    # The first ingest degrades; a merge cannot match without node ids.
    assert github_comments.fetch_pr_review_comments(ref) == []
    with pytest.raises(git_ops.GhError, match="graphql down"):
        github_comments.fetch_placed_pr_comments(run_dir, ref, HEAD)
