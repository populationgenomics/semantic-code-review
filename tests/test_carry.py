"""The reviewer's comments cross a moved head (ADR 0012): the carry
into the new run's store, placing by hand, and what an unplaced comment
may not do.
"""

from __future__ import annotations

import json
from typing import Any

import pytest

from semantic_code_review import errors, paths
from semantic_code_review.review import carry, placing
from semantic_code_review.review.comments import Comment, CommentStore
from tests.test_review_session_github import _Harness, _ingested, _note

OLD = "def load(path):\n    data = read(path)\n    return parse(data)\n\n\ndef save(path):\n    write(path)\n"
# `load` moved down two lines; `save` was rewritten.
NEW = "import os\n\ndef load(path):\n    data = read(path)\n    return parse(data)\n\n\ndef store(p):\n    put(p)\n"
DIFF = "diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -1,1 +1,1 @@\n-x\n+y\n"


def _run(root: paths.Path, slug: str, text: str, *, diff: str = DIFF, name: str = "a.py") -> paths.RunDir:
    run_dir = paths.RunDir(root / slug).create()
    run_dir.head.mkdir()
    (run_dir.head / name).write_text(text, encoding="utf-8")
    run_dir.raw_diff.write_text(diff, encoding="utf-8")
    return run_dir


@pytest.fixture
def runs(tmp_path) -> tuple[paths.RunDir, paths.RunDir]:
    return _run(tmp_path, "o-r-pr7-aaaaaaaa", OLD), _run(tmp_path, "o-r-pr7-bbbbbbbb", NEW)


def _mine(cid: str, line: int, **extra: Any) -> Comment:
    return Comment(id=cid, file="a.py", side="new", line=line, body=f"about line {line}", **extra)


def _old_store(old: paths.RunDir, *seed: Comment) -> CommentStore:
    old.comments.write_text(json.dumps({"comments": [c.model_dump() for c in seed]}), encoding="utf-8")
    return CommentStore(old.comments)


def _by_id(run_dir: paths.RunDir) -> dict[str, Comment]:
    store = CommentStore(run_dir.comments)
    return {c.id: c for c in [*store.all(), *[c for c in store.reviewers() if c.withdrawn]]}


def test_a_draft_moves_with_its_line_and_one_whose_line_is_gone_waits(runs) -> None:
    old, new = runs
    store = _old_store(old, _mine("kept", 3), _mine("gone", 7), _mine("reply", 7, in_reply_to_id="gone"))

    assert carry.carry(store, old, new) == carry.Carried(placed=1, unplaced=1)

    got = _by_id(new)
    kept = got["kept"]
    assert (kept.line, kept.unplaced, kept.is_draft) == (5, False, True)
    # The mark that it was moved: where it was, and the code there.
    assert kept.origin is not None
    assert (kept.origin.run_id, kept.origin.line, kept.origin.text) == (old.slug, 3, "    return parse(data)")
    gone = got["gone"]
    assert (gone.unplaced, gone.line, gone.is_draft) == (True, 7, False)
    assert gone.origin is not None and gone.origin.text == "    write(path)"
    # A reply waits with its parent.
    assert got["reply"].unplaced is True
    # The old run keeps what it had.
    assert sorted(c.id for c in store.all()) == ["gone", "kept", "reply"]
    # Carrying again changes nothing.
    assert carry.carry(store, old, new) == carry.Carried(placed=0, unplaced=0)
    assert _by_id(new) == got


def test_a_renamed_file_is_followed(tmp_path) -> None:
    old = _run(tmp_path, "o-r-pr7-aaaaaaaa", OLD)
    rename = "diff --git a/a.py b/lib/b.py\nsimilarity index 90%\nrename from a.py\nrename to lib/b.py\n"
    new = paths.RunDir(tmp_path / "o-r-pr7-bbbbbbbb").create()
    (new.head / "lib").mkdir(parents=True)
    (new.head / "lib" / "b.py").write_text(NEW, encoding="utf-8")
    new.raw_diff.write_text(rename, encoding="utf-8")
    assert carry.carry(_old_store(old, _mine("kept", 3)), old, new) == carry.Carried(placed=1, unplaced=0)
    assert (_by_id(new)["kept"].file, _by_id(new)["kept"].line) == ("lib/b.py", 5)


def test_a_pending_comment_that_moves_is_deleted_and_sent_again(runs) -> None:
    old, new = runs
    pending = _mine("p1", 3, node_id="N_p1", thread_id="T_p1", delivery="delivered", deliveries=1)
    stuck = _mine("p2", 7, node_id="N_p2", delivery="delivered", deliveries=1)
    # GitHub listed the reviewer's pending comments to the new run's ingest.
    new.comments.write_text(
        json.dumps({"comments": [_ingested("gh-1", node_id="N_p1").model_dump()]}), encoding="utf-8"
    )

    assert carry.carry(_old_store(old, pending, stuck), old, new) == carry.Carried(placed=1, unplaced=1)

    got = _by_id(new)
    assert "gh-1" not in got
    moved = got["p1"]
    assert (moved.line, moved.node_id, moved.delivery, moved.deliveries) == (5, None, "sent", 0)
    (tombstone,) = [c for c in got.values() if c.withdrawn]
    assert (tombstone.node_id, tombstone.delivery, tombstone.batch_no) == ("N_p1", "sent", moved.batch_no)
    # One with no line stays in the pending review as it was.
    assert (got["p2"].unplaced, got["p2"].node_id, got["p2"].delivery) == (True, "N_p2", "delivered")


def test_a_reply_to_an_upstream_comment_goes_where_that_comment_is(runs) -> None:
    old, new = runs
    theirs = _ingested("gh-1", node_id="N_1")
    reply = _mine("r1", 3, in_reply_to_id="gh-1")
    orphan = _mine("r2", 3, in_reply_to_id="gh-2")
    store = _old_store(old, theirs, _ingested("gh-2", node_id="N_2"), reply, orphan)
    there = theirs.model_copy(update={"line": 40, "head_line": 41, "anchor_status": "shifted"})
    new.comments.write_text(json.dumps({"comments": [there.model_dump()]}), encoding="utf-8")

    assert carry.carry(store, old, new) == carry.Carried(placed=0, unplaced=0)

    got = _by_id(new)
    assert (got["r1"].in_reply_to_id, got["r1"].line, got["r1"].head_line, got["r1"].unplaced) == (
        "gh-1",
        40,
        41,
        False,
    )
    # Its thread is gone from GitHub: the reply waits, on its own.
    assert (got["r2"].unplaced, got["r2"].in_reply_to_id) == (True, None)


def test_withdrawn_tombstones_are_carried_so_their_deletions_are_delivered(runs) -> None:
    old, new = runs
    tombstone = _mine("t1", 3, node_id="N_t", withdrawn=True, delivery="sent", deliveries=1, batch_no=4)
    assert carry.carry(_old_store(old, tombstone), old, new) == carry.Carried(placed=0, unplaced=0)
    assert [c.id for c in CommentStore(new.comments).undelivered()] == ["t1"]


# --- placing by hand, and what an unplaced comment may not do ------------------


def _unplaced(cid: str = "u1", **extra: Any) -> Comment:
    origin = placing.Origin(run_id="o-r-pr7-aaaaaaaa", line=7, lines=["    write(path)"], index=0)
    return _mine(cid, 7, unplaced=True, origin=origin, **extra)


def _seeded(run_dir: paths.RunDir, *seed: Comment) -> _Harness:
    run_dir.comments.write_text(json.dumps({"comments": [c.model_dump() for c in seed]}), encoding="utf-8")
    return _Harness(run_dir)


def test_placing_by_hand_makes_an_ordinary_draft_and_takes_its_replies(run_dir: paths.RunDir) -> None:
    h = _seeded(run_dir, _unplaced(), _unplaced("u2", in_reply_to_id="u1"))
    result = h.session.place_comment("u1", {"file": "b.py", "side": "new", "line": 12})
    assert result == {"ok": True, "comment_ids": ["u1", "u2"]}
    for c in h.by_id().values():
        assert (c.file, c.line, c.unplaced, c.origin, c.is_draft) == ("b.py", 12, False, None, True)
    assert [p["id"] for p in h.frames.payloads("comment")] == ["u1", "u2"]
    # Nothing reached GitHub: they are drafts.
    assert h.sink.calls == []
    with pytest.raises(errors.ScrError) as e:
        h.session.place_comment("u1", {"file": "b.py", "side": "new", "line": 12})
    assert e.value.status == 409


def test_placing_a_pending_comment_by_hand_moves_it_on_github(run_dir: paths.RunDir) -> None:
    h = _seeded(run_dir, _unplaced(node_id="N_u1", delivery="delivered", deliveries=1))
    result = h.session.place_comment("u1", {"file": "a.py", "side": "new", "line": 2})
    assert result["pending_review"]["unsent"] == []
    placed = h.by_id()["u1"]
    assert (placed.line, placed.delivery, placed.deliveries) == (2, "delivered", 1)
    assert placed.node_id is not None and placed.node_id != "N_u1"
    # The deletion of what it was is complete: no tombstone is left.
    assert [c.id for c in h.session.store.reviewers()] == ["u1"]


@pytest.mark.parametrize(
    "payload",
    [
        {},
        {"file": "a.py", "side": "new"},
        {"file": "a.py", "side": "up", "line": 1},
        {"file": "a.py", "side": "new", "line": 0},
    ],
)
def test_a_malformed_place_is_refused(run_dir: paths.RunDir, payload: dict) -> None:
    h = _seeded(run_dir, _unplaced())
    with pytest.raises(errors.ScrError) as e:
        h.session.place_comment("u1", payload)
    assert e.value.status == 400


def test_an_unplaced_comment_is_never_sent_and_blocks_submit_by_name(run_dir: paths.RunDir) -> None:
    h = _seeded(run_dir, _unplaced())
    h.session.upsert_comment(_note("c1"))
    with pytest.raises(errors.ScrError) as e:
        h.session.send_comment("u1")
    assert (e.value.status, "place it first" in str(e.value)) == (409, True)
    assert h.session.send_all()["comment_ids"] == ["c1"]
    with pytest.raises(errors.ScrError) as e:
        h.session.submit({"event": "COMMENT"})
    assert e.value.status == 409
    assert e.value.body()["unplaced"] == ["u1"]
    assert "1 comment has no line at this head" in str(e.value)
    # Editing it in the palette keeps it unplaced, with its origin.
    edited = h.session.upsert_comment({"id": "u1", "body": "reworded"})
    assert (edited["unplaced"], edited["origin"]["line"]) == (True, 7)
    # Deleted, it no longer blocks.
    h.session.delete_comment("u1")
    assert h.session.submit({"event": "COMMENT"})["event"] == "COMMENT"


def test_editing_a_moved_comment_drops_its_mark(run_dir: paths.RunDir) -> None:
    moved = _unplaced().model_copy(update={"unplaced": False})
    h = _seeded(run_dir, moved)
    assert h.session.upsert_comment({"id": "u1", "body": "seen"})["origin"] is None
