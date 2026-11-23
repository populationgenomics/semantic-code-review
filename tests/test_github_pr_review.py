"""Unit tests for the GitHub PR-review helpers in `review/github.py`."""

from __future__ import annotations

import io
import json
import subprocess

import pytest

from semantic_code_review.review import github as gh
from semantic_code_review.review.comments import Comment

# ---------------------------------------------------------------------------
# side mapping
# ---------------------------------------------------------------------------


def test_map_side_old_to_left() -> None:
    assert gh.map_side("old") == "LEFT"


def test_map_side_new_to_right() -> None:
    assert gh.map_side("new") == "RIGHT"


def test_map_side_rejects_unknown() -> None:
    with pytest.raises(ValueError):
        gh.map_side("BOTH")


# ---------------------------------------------------------------------------
# comments_to_github
# ---------------------------------------------------------------------------


def _comment(**kw) -> Comment:
    base = {"id": "c1", "file": "a.py", "side": "new", "line": 10, "body": "hi"}
    base.update(kw)
    return Comment(**base)


def test_comments_to_github_maps_basic_fields() -> None:
    cs = [_comment(side="old", line=5, body="left side"), _comment(id="c2", side="new", line=12, body="right side")]
    posted = gh.comments_to_github(cs)
    assert [(p.path, p.line, p.side, p.body) for p in posted] == [
        ("a.py", 5, "LEFT", "left side"),
        ("a.py", 12, "RIGHT", "right side"),
    ]


def test_comments_to_github_drops_malformed_dict() -> None:
    # Dict with no body should be silently dropped, not raise.
    bad = {"file": "a.py", "side": "new", "line": 1, "body": ""}
    good = {"file": "a.py", "side": "new", "line": 2, "body": "ok"}
    out = gh.comments_to_github([bad, good])
    assert len(out) == 1
    assert out[0].body == "ok"


def test_comments_to_github_filters_ingested_comments() -> None:
    """Ingested github comments are already upstream — re-posting would
    duplicate them. They must drop out of the mapper."""
    cs = [
        _comment(id="gh-123", source="github", author="alice", body="upstream"),
        _comment(id="local-1", source="local", body="new local"),
    ]
    out = gh.comments_to_github(cs)
    assert [p.body for p in out] == ["new local"]


def test_comments_to_github_emits_reply_using_parent_node_id() -> None:
    """A local comment with in_reply_to_id pointing at an ingested
    parent becomes a reply payload that carries the *node id* (opaque
    string), not the integer databaseId — that's what GraphQL's
    addPullRequestReviewComment mutation wants."""
    cs = [
        _comment(
            id="gh-3331909762",
            source="github",
            body="upstream",
            node_id="PRRC_kw1234",
        ),
        _comment(
            id="local-1",
            source="local",
            body="reply text",
            in_reply_to_id="gh-3331909762",
        ),
    ]
    out = gh.comments_to_github(cs)
    # Ingested parent filtered out; only the local reply remains.
    assert len(out) == 1
    p = out[0]
    assert p.is_reply
    assert p.in_reply_to_node_id == "PRRC_kw1234"
    assert p.body == "reply text"
    # Reply payload doesn't carry anchor fields.
    assert p.path is None and p.line is None and p.side is None


def test_comments_to_github_skips_reply_whose_parent_has_no_node_id() -> None:
    """A local reply to a parent that doesn't carry a node_id (a local
    draft, or an old ingest from before the node_id field landed) gets
    dropped with a warning — there's nothing upstream to thread to in
    a single submission."""
    cs = [
        _comment(id="local-root", source="local", body="root"),
        _comment(
            id="local-reply",
            source="local",
            body="reply",
            in_reply_to_id="local-root",
        ),
    ]
    out = gh.comments_to_github(cs)
    assert len(out) == 1
    assert out[0].body == "root"
    assert out[0].is_reply is False


class _FakeProc:
    def __init__(self, stdout: str = "", stderr: str = "", returncode: int = 0) -> None:
        self.stdout = stdout
        self.stderr = stderr
        self.returncode = returncode


# ---------------------------------------------------------------------------
# list_review_requested_prs
# ---------------------------------------------------------------------------


def test_list_review_requested_prs_parses_json(monkeypatch) -> None:
    payload = [
        {
            "number": 42,
            "title": "Add subgrid",
            "author": {"login": "alice"},
            "headRefName": "feat/subgrid",
            "baseRefName": "main",
            "updatedAt": "2026-04-20T10:00:00Z",
            "url": "https://github.com/o/r/pull/42",
        }
    ]
    captured: dict = {}

    def fake_run(cmd, *, capture_output=False, text=False, check=False, **kw):
        captured["cmd"] = cmd
        return _FakeProc(stdout=json.dumps(payload))

    monkeypatch.setattr(subprocess, "run", fake_run)
    prs = gh.list_review_requested_prs("o/r")

    assert "is:open review-requested:@me" in captured["cmd"]
    assert len(prs) == 1
    assert prs[0].number == 42
    assert prs[0].author == "alice"
    assert prs[0].head_ref == "feat/subgrid"
    assert prs[0].base_ref == "main"


# ---------------------------------------------------------------------------
# fetch_stack
# ---------------------------------------------------------------------------


def _stack_pr(number: int, base: str, head: str, *, state: str = "open", merged_at: str | None = None) -> dict:
    return {
        "number": number,
        "title": f"PR {number}",
        "state": state,
        "merged_at": merged_at,
        "user": {"login": "alice"},
        "html_url": f"https://github.com/o/r/pull/{number}",
        "base": {"ref": base, "sha": "b" * 40},
        "head": {"ref": head, "sha": "h" * 40},
    }


def test_fetch_stack_keeps_the_layers_bottom_to_top(monkeypatch) -> None:
    payload = {
        "number": 9,
        "base": {"ref": "main"},
        "pull_requests": [
            _stack_pr(3, "main", "one", state="closed", merged_at="2026-11-01T00:00:00Z"),
            _stack_pr(1, "one", "two"),
            _stack_pr(5, "two", "three"),
        ],
    }
    captured: dict = {}

    def fake_run(cmd, *, capture_output=False, text=False, check=False, **kw):
        captured["cmd"] = cmd
        return _FakeProc(stdout=json.dumps(payload))

    monkeypatch.setattr(subprocess, "run", fake_run)
    stack = gh.fetch_stack("o/r", 9)

    assert captured["cmd"] == ["gh", "api", "repos/o/r/stacks/9"]
    assert stack is not None
    assert [pr.number for pr in stack.layers] == [3, 1, 5]
    assert stack.states == ["merged", "open", "open"]
    assert [pr.number for pr in stack.open_layers()] == [1, 5]
    assert (stack.layers[1].base_ref, stack.layers[1].head_ref, stack.layers[1].author) == ("one", "two", "alice")


def test_fetch_stack_returns_none_for_a_number_that_is_not_a_stack(monkeypatch) -> None:
    monkeypatch.setattr(
        subprocess, "run", lambda *_a, **_kw: _FakeProc(stderr="gh: Not Found (HTTP 404)\n", returncode=1)
    )
    assert gh.fetch_stack("o/r", 7) is None


def test_fetch_stack_raises_on_other_failures(monkeypatch) -> None:
    monkeypatch.setattr(
        subprocess, "run", lambda *_a, **_kw: _FakeProc(stderr="gh: Bad credentials (HTTP 401)\n", returncode=1)
    )
    with pytest.raises(gh.GhError, match="HTTP 401"):
        gh.fetch_stack("o/r", 7)


# ---------------------------------------------------------------------------
# pick_pr_interactive
# ---------------------------------------------------------------------------


def _prs() -> list[gh.OpenPR]:
    return [
        gh.OpenPR(number=42, title="A", author="alice", head_ref="x", base_ref="main", updated_at="", url=""),
        gh.OpenPR(number=45, title="B", author="bob", head_ref="y", base_ref="main", updated_at="", url=""),
        gh.OpenPR(number=50, title="C", author="carol", head_ref="z", base_ref="main", updated_at="", url=""),
    ]


def test_picker_selects_by_number() -> None:
    out = io.StringIO()
    in_ = io.StringIO("2\n")
    chosen = gh.pick_pr_interactive("Open PRs", _prs(), out=out, in_=in_)
    assert chosen == 45


def test_picker_prints_the_heading() -> None:
    out = io.StringIO()
    gh.pick_pr_interactive("Open PRs of stack #9", _prs(), out=out, in_=io.StringIO("1\n"))
    assert out.getvalue().startswith("Open PRs of stack #9:\n")


def test_picker_quit_returns_none() -> None:
    out = io.StringIO()
    in_ = io.StringIO("q\n")
    chosen = gh.pick_pr_interactive("Open PRs", _prs(), out=out, in_=in_)
    assert chosen is None


def test_picker_eof_returns_none() -> None:
    out = io.StringIO()
    in_ = io.StringIO("")
    chosen = gh.pick_pr_interactive("Open PRs", _prs(), out=out, in_=in_)
    assert chosen is None


def test_picker_out_of_range_returns_none() -> None:
    out = io.StringIO()
    in_ = io.StringIO("9\n")
    chosen = gh.pick_pr_interactive("Open PRs", _prs(), out=out, in_=in_)
    assert chosen is None
    assert "invalid selection" in out.getvalue()


def test_picker_garbage_returns_none() -> None:
    out = io.StringIO()
    in_ = io.StringIO("not-a-number\n")
    chosen = gh.pick_pr_interactive("Open PRs", _prs(), out=out, in_=in_)
    assert chosen is None


# ---------------------------------------------------------------------------
# --no-augment run-dir preparation
# ---------------------------------------------------------------------------


def test_no_augment_gives_a_fresh_run_dir_the_raw_diff(run_dir) -> None:
    from semantic_code_review.review.runner import ensure_augmented_diff

    run_dir.raw_diff.write_text("diff --git a/a.py b/a.py\n", encoding="utf-8")
    ensure_augmented_diff(run_dir)
    assert run_dir.augmented.read_text(encoding="utf-8") == "diff --git a/a.py b/a.py\n"


def test_no_augment_keeps_an_augmented_diff_it_finds(run_dir) -> None:
    """Run dirs are keyed by head SHA, so re-running --no-augment (what a
    failed post tells the reviewer to do) reopens a dir a paid-for pass
    may already have annotated. Overwriting it would drop the annotations
    and desync the text form from augmented.scr.json."""
    from semantic_code_review.review.runner import ensure_augmented_diff

    run_dir.raw_diff.write_text("diff --git a/a.py b/a.py\n", encoding="utf-8")
    annotated = "#scr:overview\ndiff --git a/a.py b/a.py\n# intent: paid for once\n"
    run_dir.augmented.write_text(annotated, encoding="utf-8")

    ensure_augmented_diff(run_dir)
    assert run_dir.augmented.read_text(encoding="utf-8") == annotated


def test_both_entry_paths_prepare_the_run_dir_the_same_way(run_dir, monkeypatch) -> None:
    """The two --no-augment branches were once copy-paste mirrors of each
    other, which is how they came to differ. Both route through the one
    `serve_run`, so the PR path prepares the run dir the way the local
    one does."""
    import json

    from semantic_code_review.review import pr_flow, runner
    from semantic_code_review.review.config import ReviewConfig

    run_dir.meta.write_text(json.dumps({"url": "https://github.com/o/r/pull/7", "headRefOid": "abc"}), encoding="utf-8")
    run_dir.raw_diff.write_text("diff --git a/a.py b/a.py\n", encoding="utf-8")
    served: list[object] = []
    monkeypatch.setattr(runner, "serve_review", lambda rd, *_a, **kw: served.append((rd, kw["counterpart"])))

    assert pr_flow.serve_pr_run(run_dir, ReviewConfig(augment=False, open_browser=False), argv=()) == 0

    assert served == [(run_dir, "github")]
    assert run_dir.augmented.read_text(encoding="utf-8") == "diff --git a/a.py b/a.py\n"
