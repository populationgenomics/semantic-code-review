"""fetch.github_stack: stack lookup, a PR's stack, and its meta.json entry."""

from __future__ import annotations

import json
import subprocess
from unittest.mock import patch

import pytest

from semantic_code_review import git_ops
from semantic_code_review.fetch import github_stack, resolve_github_pr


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


_STACK = {
    "number": 9,
    "base": {"ref": "main"},
    "pull_requests": [
        _stack_pr(3, "main", "one", state="closed", merged_at="2026-11-01T00:00:00Z"),
        _stack_pr(1, "one", "two"),
        _stack_pr(5, "two", "three"),
    ],
}


class _FakeGh:
    """Answers `gh` by argv; records each call."""

    def __init__(self, answers: dict[tuple[str, ...], tuple[int, str, str]]) -> None:
        self.answers = answers
        self.calls: list[tuple[str, ...]] = []

    def __call__(self, cmd, **_kw) -> subprocess.CompletedProcess:
        args = tuple(cmd[1:])
        self.calls.append(args)
        rc, stdout, stderr = self.answers[args]
        return subprocess.CompletedProcess(args=cmd, returncode=rc, stdout=stdout, stderr=stderr)


def _ok(payload: object) -> tuple[int, str, str]:
    return 0, json.dumps(payload), ""


def test_fetch_stack_keeps_the_layers_bottom_to_top() -> None:
    fake = _FakeGh({("api", "repos/o/r/stacks/9"): _ok(_STACK)})
    with patch("semantic_code_review.git_ops.subprocess.run", side_effect=fake):
        stack = github_stack.fetch_stack("o/r", 9)
    assert stack is not None
    assert [layer.number for layer in stack.layers] == [3, 1, 5]
    assert [layer.state for layer in stack.layers] == ["merged", "open", "open"]
    assert [layer.number for layer in stack.open_layers()] == [1, 5]
    one = stack.layers[1]
    assert (one.base_ref, one.head_ref, one.author, one.title) == ("one", "two", "alice", "PR 1")


def test_fetch_stack_returns_none_for_a_number_that_is_not_a_stack() -> None:
    fake = _FakeGh({("api", "repos/o/r/stacks/7"): (1, "", "gh: Not Found (HTTP 404)\n")})
    with patch("semantic_code_review.git_ops.subprocess.run", side_effect=fake):
        assert github_stack.fetch_stack("o/r", 7) is None


def test_fetch_stack_raises_on_other_failures() -> None:
    fake = _FakeGh({("api", "repos/o/r/stacks/7"): (1, "", "gh: Bad credentials (HTTP 401)\n")})
    with patch("semantic_code_review.git_ops.subprocess.run", side_effect=fake):
        with pytest.raises(git_ops.GhError, match="HTTP 401"):
            github_stack.fetch_stack("o/r", 7)


def test_fetch_stack_of_pr_returns_none_for_an_unstacked_pr() -> None:
    fake = _FakeGh({("api", "repos/o/r/stacks?pull_request=4"): _ok([])})
    with patch("semantic_code_review.git_ops.subprocess.run", side_effect=fake):
        assert github_stack.fetch_stack_of_pr("o/r", 4) is None


def test_fetch_stack_of_pr_fetches_the_whole_stack() -> None:
    fake = _FakeGh(
        {
            ("api", "repos/o/r/stacks?pull_request=1"): _ok([{"number": 9, "pull_requests": [{"number": 1}]}]),
            ("api", "repos/o/r/stacks/9"): _ok(_STACK),
        }
    )
    with patch("semantic_code_review.git_ops.subprocess.run", side_effect=fake):
        stack = github_stack.fetch_stack_of_pr("o/r", 1)
    assert stack is not None
    assert [layer.title for layer in stack.layers] == ["PR 3", "PR 1", "PR 5"]


def test_fetch_stack_of_pr_refuses_a_pr_in_two_stacks() -> None:
    fake = _FakeGh({("api", "repos/o/r/stacks?pull_request=1"): _ok([{"number": 9}, {"number": 10}])})
    with patch("semantic_code_review.git_ops.subprocess.run", side_effect=fake):
        with pytest.raises(git_ops.GhError, match="in 2 stacks"):
            github_stack.fetch_stack_of_pr("o/r", 1)


def _parsed_stack() -> github_stack.PrStack:
    fake = _FakeGh({("api", "repos/o/r/stacks/9"): _ok(_STACK)})
    with patch("semantic_code_review.git_ops.subprocess.run", side_effect=fake):
        stack = github_stack.fetch_stack("o/r", 9)
    assert stack is not None
    return stack


def test_stack_meta_places_the_pr_from_the_bottom() -> None:
    assert github_stack.stack_meta(_parsed_stack(), 5) == {
        "number": 9,
        "position": 3,
        "layers": [
            {"number": 3, "title": "PR 3", "state": "merged"},
            {"number": 1, "title": "PR 1", "state": "open"},
            {"number": 5, "title": "PR 5", "state": "open"},
        ],
    }


def test_stack_meta_refuses_a_pr_outside_the_stack() -> None:
    with pytest.raises(ValueError, match="not in stack #9"):
        github_stack.stack_meta(_parsed_stack(), 42)


def _pr_view(number: int) -> dict:
    return {"number": number, "title": "t", "baseRefOid": "b" * 40, "headRefOid": "abcdef12" + "0" * 32, "files": []}


def _resolve_answers(number: int, stacks: list) -> dict:
    view = ("pr", "view", str(number), "--repo", "o/r", "--json")
    return {
        "view": (view, _ok(_pr_view(number))),
        "diff": (("pr", "diff", str(number), "--repo", "o/r"), (0, "", "")),
        "stacks": (("api", f"repos/o/r/stacks?pull_request={number}"), _ok(stacks)),
    }


class _PrefixGh(_FakeGh):
    """`gh pr view`'s trailing field list is matched by prefix."""

    def __call__(self, cmd, **_kw) -> subprocess.CompletedProcess:
        args = tuple(cmd[1:])
        self.calls.append(args)
        for key, (rc, stdout, stderr) in self.answers.items():
            if args[: len(key)] == key:
                return subprocess.CompletedProcess(args=cmd, returncode=rc, stdout=stdout, stderr=stderr)
        raise AssertionError(f"unexpected gh call: {args}")


def test_resolve_records_a_stacked_prs_place_in_its_stack() -> None:
    answers = dict(_resolve_answers(1, [{"number": 9}]).values())
    answers[("api", "repos/o/r/stacks/9")] = _ok(_STACK)
    with patch("semantic_code_review.git_ops.subprocess.run", side_effect=_PrefixGh(answers)):
        resolved = resolve_github_pr("https://github.com/o/r/pull/1")
    assert resolved.spec.meta["stack"]["position"] == 2
    assert resolved.spec.meta["stack"]["number"] == 9


def test_resolve_leaves_an_unstacked_pr_without_a_stack_entry() -> None:
    answers = dict(_resolve_answers(4, []).values())
    with patch("semantic_code_review.git_ops.subprocess.run", side_effect=_PrefixGh(answers)):
        resolved = resolve_github_pr("https://github.com/o/r/pull/4")
    assert "stack" not in resolved.spec.meta


def test_fetch_layer_sources_reads_every_layer_in_stack_order() -> None:
    answers = {("api", "repos/o/r/stacks/9"): _ok(_STACK)}
    for n in (3, 1, 5):
        answers[("pr", "view", str(n), "--repo", "o/r", "--json", "body", "--jq", ".body")] = (0, f"body {n}\n", "")
        answers[("pr", "diff", str(n), "--repo", "o/r")] = (0, f"diff {n}", "")
    with patch("semantic_code_review.git_ops.subprocess.run", side_effect=_FakeGh(answers)):
        stack = github_stack.fetch_stack("o/r", 9)
        assert stack is not None
        sources = github_stack.fetch_layer_sources("o/r", stack)
    assert [(s.layer.number, s.body, s.raw_diff) for s in sources] == [
        (3, "body 3", "diff 3"),
        (1, "body 1", "diff 1"),
        (5, "body 5", "diff 5"),
    ]
    assert stack.layers[0].head_sha == "h" * 40
