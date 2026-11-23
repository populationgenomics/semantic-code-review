"""`scr pr <repo> <n>` where `n` may be a GitHub stack number."""

from __future__ import annotations

import pytest

from semantic_code_review.fetch import github_stack
from semantic_code_review.review import github as gh
from semantic_code_review.review import pr_flow


def _stack(*layers: tuple[int, str]) -> github_stack.PrStack:
    return github_stack.PrStack(
        number=9,
        layers=[
            github_stack.StackLayer(
                number=n,
                title=f"PR {n}",
                author="a",
                head_ref="h",
                base_ref="b",
                state=state,
                url="",
                head_sha="0" * 40,
            )
            for n, state in layers
        ],
    )


@pytest.fixture
def no_picker(monkeypatch) -> None:
    def refuse(*a, **kw):
        raise AssertionError("picker should not run")

    monkeypatch.setattr(pr_flow, "pick_pr_interactive", refuse)


def test_a_number_that_is_not_a_stack_is_a_pr(monkeypatch, no_picker) -> None:
    monkeypatch.setattr(pr_flow, "fetch_stack", lambda _repo, _n: None)
    assert pr_flow._resolve_stack_layer("o/r", 7) == (None, 7)


def test_a_stack_with_one_open_pr_reviews_it(monkeypatch, no_picker, capsys) -> None:
    monkeypatch.setattr(pr_flow, "fetch_stack", lambda _repo, _n: _stack((3, "merged"), (5, "open")))
    assert pr_flow._resolve_stack_layer("o/r", 9) == (None, 5)
    assert "o/r#5" in capsys.readouterr().err


def test_a_stack_with_no_open_prs_is_an_error(monkeypatch, no_picker, capsys) -> None:
    monkeypatch.setattr(pr_flow, "fetch_stack", lambda _repo, _n: _stack((3, "merged"), (5, "closed")))
    assert pr_flow._resolve_stack_layer("o/r", 9) == (2, None)
    assert "no open PRs" in capsys.readouterr().err


def test_a_stack_offers_its_open_prs_bottom_to_top(monkeypatch) -> None:
    monkeypatch.setattr(pr_flow, "fetch_stack", lambda _repo, _n: _stack((3, "merged"), (1, "open"), (5, "open")))
    offered: dict = {}

    def pick(heading, prs):
        offered["heading"], offered["numbers"] = heading, [pr.number for pr in prs]
        return 5

    monkeypatch.setattr(pr_flow, "pick_pr_interactive", pick)
    assert pr_flow._resolve_stack_layer("o/r", 9) == (None, 5)
    assert offered == {"heading": "Open PRs of stack #9 in o/r, bottom to top", "numbers": [1, 5]}


def test_declining_the_stack_picker_says_how_to_name_a_pr(monkeypatch, capsys) -> None:
    monkeypatch.setattr(pr_flow, "fetch_stack", lambda _repo, _n: _stack((1, "open"), (5, "open")))
    monkeypatch.setattr(pr_flow, "pick_pr_interactive", lambda _heading, _prs: None)
    assert pr_flow._resolve_stack_layer("o/r", 9) == (1, None)
    assert "stack #9's PR numbers" in capsys.readouterr().err


def test_a_stack_lookup_failure_is_an_error(monkeypatch, no_picker) -> None:
    def fail(repo, n):
        raise gh.GhError("HTTP 401")

    monkeypatch.setattr(pr_flow, "fetch_stack", fail)
    assert pr_flow._resolve_stack_layer("o/r", 9) == (2, None)
