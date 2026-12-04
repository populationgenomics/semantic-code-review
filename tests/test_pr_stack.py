"""`scr pr <repo> <n>` where `n` may be a GitHub stack number."""

from __future__ import annotations

import json
import pathlib

import pytest

from semantic_code_review import paths
from semantic_code_review.fetch import github_stack
from semantic_code_review.review import github as gh
from semantic_code_review.review import pr_flow, servers
from semantic_code_review.review.config import ReviewConfig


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


def _opts(tmp_path: pathlib.Path, number: int, cfg: ReviewConfig) -> pr_flow.PrFlowOptions:
    return pr_flow.PrFlowOptions(
        repo="o/r", number=number, runs_root=tmp_path, config_for=lambda _rd: cfg, stack_config=lambda: cfg
    )


@pytest.mark.parametrize("reused", [False, True])
def test_a_stack_number_opens_the_stack_page_with_no_layer(tmp_path, monkeypatch, no_picker, capsys, reused) -> None:
    cfg = ReviewConfig(runs_root=tmp_path, augment=False, open_browser=True)
    asked: dict = {}

    def ensure(record, argv, *, program):
        asked.update(record=record, argv=argv)
        return servers.StackServed(url="http://127.0.0.1:1", reused=reused)

    def refuse(*a, **kw):
        raise AssertionError("no layer is materialised for a stack number")

    opened: list[str] = []
    monkeypatch.setattr(pr_flow, "preflight_gh", lambda: None)
    monkeypatch.setattr(pr_flow, "fetch_stack", lambda _repo, _n: _stack((3, "merged"), (1, "open")))
    monkeypatch.setattr(pr_flow, "materialize_github_pr_run", refuse)
    monkeypatch.setattr(servers, "ensure_stack", ensure)
    monkeypatch.setattr(pr_flow.webbrowser, "open", opened.append)
    assert pr_flow.run_pr_flow(_opts(tmp_path, 9, cfg), argv=["pr", "o/r", "9"]) == 0
    assert asked["record"] == tmp_path / "stacks" / "o-r-stack9.server.json"
    assert asked["argv"][-2:] == [servers.SERVE_STACK_FLAG, "9"]
    # No run, so no run_id line.
    assert capsys.readouterr().out == "viewer: http://127.0.0.1:1/\n"
    # A server this call started opens its own tab.
    assert opened == (["http://127.0.0.1:1/"] if reused else [])


def test_a_stack_lookup_failure_is_an_error(tmp_path, monkeypatch, no_picker) -> None:
    def fail(repo, n):
        raise gh.GhError("HTTP 401")

    monkeypatch.setattr(pr_flow, "preflight_gh", lambda: None)
    monkeypatch.setattr(pr_flow, "fetch_stack", fail)
    assert pr_flow.run_pr_flow(_opts(tmp_path, 9, ReviewConfig(augment=False)), argv=[]) == 2


def test_the_stack_server_child_serves_with_no_layer(tmp_path, monkeypatch) -> None:
    cfg = ReviewConfig(runs_root=tmp_path, augment=False)
    served: list = []
    monkeypatch.setattr(pr_flow.stack_server, "serve_stack", lambda **kw: served.append(kw) or 0)
    assert pr_flow.serve_pr_stack(9, _opts(tmp_path, 9, cfg), argv=("x",)) == 0
    assert served[0]["stack_number"] == 9
    assert served[0]["repo"] == "o/r"
    assert served[0]["cfg"] is cfg
    assert "layer" not in served[0]


def test_a_layers_record_restarts_the_server_with_that_layer_open() -> None:
    argv = ["pr", "o/r", "9", "--runs-root", "/r", servers.SERVE_STACK_FLAG, "9"]
    assert servers.argv_serving(argv, "o-r-pr5-aa") == [
        "pr",
        "o/r",
        "9",
        "--runs-root",
        "/r",
        servers.SERVE_RUN_FLAG,
        "o-r-pr5-aa",
    ]
    with pytest.raises(ValueError, match="--serve-run or --serve-stack"):
        servers.argv_serving(["pr", "o/r"], "x")


# --- serving a stacked PR ------------------------------------------------------


def _stacked_run(tmp_path: pathlib.Path) -> paths.RunDir:
    run_dir = paths.RunDir(tmp_path / "o-r-pr5-aaaaaaaa").create()
    meta = {
        "number": 5,
        "url": "https://github.com/o/r/pull/5",
        "headRefOid": "a" * 40,
        "stack": {"number": 9, "position": 2, "layers": []},
    }
    run_dir.meta.write_text(json.dumps(meta), encoding="utf-8")
    return run_dir


@pytest.mark.parametrize("opened_on_running", [False, True])
def test_a_stacked_pr_is_served_on_its_stacks_server(tmp_path, monkeypatch, capsys, opened_on_running) -> None:
    run_dir = _stacked_run(tmp_path)
    cfg = ReviewConfig(runs_root=tmp_path, augment=False, open_browser=True)
    opts = _opts(tmp_path, 5, cfg)
    asked: dict = {}

    def ensure(rd, number, record, argv, *, program):
        asked.update(run_dir=rd, number=number, record=record, argv=argv)
        return servers.PrServed(url="http://127.0.0.1:1/pr/5", run_id=rd.slug, opened_on_running=opened_on_running)

    opened: list[str] = []
    monkeypatch.setattr(servers, "ensure_pr", ensure)
    monkeypatch.setattr(pr_flow.webbrowser, "open", opened.append)
    assert pr_flow._serve_pr(run_dir, 5, opts, cfg, argv=["pr", "o/r", "5"], foreground=False) == 0
    assert asked["record"] == tmp_path / "stacks" / "o-r-stack9.server.json"
    assert asked["argv"][-2:] == [servers.SERVE_RUN_FLAG, run_dir.slug]
    assert capsys.readouterr().out == f"viewer: http://127.0.0.1:1/pr/5\nrun_id: {run_dir.slug}\n"
    # A server started for the layer opens its own tab; for a layer a
    # running server was asked to open, the command opens it.
    assert opened == (["http://127.0.0.1:1/pr/5"] if opened_on_running else [])


def test_a_stacked_run_serves_its_stack(tmp_path, monkeypatch) -> None:
    run_dir = _stacked_run(tmp_path)
    served: list = []
    monkeypatch.setattr(pr_flow.stack_server, "serve_layer", lambda rd, _cf, *, argv: served.append((rd, argv)) or 0)
    assert pr_flow.serve_pr_run(run_dir, lambda _rd: ReviewConfig(augment=False), argv=()) == 0
    assert served == [(run_dir, ())]


def test_a_pr_outside_any_stack_is_served_on_a_server_of_its_own(tmp_path, monkeypatch, capsys) -> None:
    run_dir = paths.RunDir(tmp_path / "o-r-pr5-aaaaaaaa").create()
    meta = {"number": 5, "url": "https://github.com/o/r/pull/5", "headRefOid": "a" * 40}
    run_dir.meta.write_text(json.dumps(meta), encoding="utf-8")
    cfg = ReviewConfig(runs_root=tmp_path, augment=False, open_browser=False)
    asked: dict = {}

    def ensure(rd, number, record, argv, *, program):
        asked.update(record=record, argv=argv)
        # The server holds the PR at an earlier head and could not follow.
        return servers.PrServed(url="http://127.0.0.1:1/pr/5", run_id="o-r-pr5-00000000", opened_on_running=True)

    monkeypatch.setattr(servers, "ensure_pr", ensure)
    assert pr_flow._serve_pr(run_dir, 5, _opts(tmp_path, 5, cfg), cfg, argv=["pr", "o/r", "5"], foreground=False) == 0
    assert asked["record"] == tmp_path / "stacks" / "o-r-pr5.server.json"
    assert asked["argv"][-2:] == [servers.SERVE_RUN_FLAG, run_dir.slug]
    # The run id is the one the viewer shows.
    assert capsys.readouterr().out == "viewer: http://127.0.0.1:1/pr/5\nrun_id: o-r-pr5-00000000\n"


def test_an_unstacked_run_serves_a_server_of_its_pr(tmp_path, monkeypatch) -> None:
    run_dir = paths.RunDir(tmp_path / "o-r-pr5-aaaaaaaa").create()
    meta = {"number": 5, "url": "https://github.com/o/r/pull/5", "headRefOid": "a" * 40}
    run_dir.meta.write_text(json.dumps(meta), encoding="utf-8")
    served: list = []
    monkeypatch.setattr(pr_flow.stack_server, "serve_stack", lambda **kw: served.append(kw) or 0)
    assert pr_flow.serve_pr_run(run_dir, lambda _rd: ReviewConfig(augment=False), argv=()) == 0
    assert (served[0]["stack_number"], served[0]["repo"], served[0]["layer"]) == (None, "o/r", run_dir)
    assert pr_flow.serve_pr_run(paths.RunDir(tmp_path / "nope"), lambda _rd: ReviewConfig(), argv=()) == 2
