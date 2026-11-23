"""review.stack: the stack routes of a layer run's server (ADR 0010)."""

from __future__ import annotations

import json
import pathlib

import pytest

from semantic_code_review import paths
from semantic_code_review.augment import stack_doc_schema
from semantic_code_review.fetch import github_stack
from semantic_code_review.review import servers
from semantic_code_review.review import stack as stack_routes
from semantic_code_review.review.comments import CommentStore
from semantic_code_review.review.session import ReviewSession, ReviewSessionError


def _layer(number: int, sha: str = "a") -> github_stack.StackLayer:
    return github_stack.StackLayer(
        number=number,
        title=f"layer {number}",
        author="x",
        head_ref=f"h{number}",
        base_ref="b",
        state="open",
        url=f"https://github.com/o/r/pull/{number}",
        head_sha=sha * 40,
    )


class _GitHub:
    """Stands in for the stack as GitHub reports it."""

    def __init__(self, monkeypatch, stack: github_stack.PrStack | None) -> None:
        self.stack = stack
        self.source_fetches = 0
        monkeypatch.setattr(github_stack, "fetch_stack", lambda _repo, _n: self.stack)

        def sources(_repo, stack):
            self.source_fetches += 1
            return [github_stack.LayerSource(layer=layer, body="", raw_diff="") for layer in stack.layers]

        monkeypatch.setattr(github_stack, "fetch_layer_sources", sources)


def _doc(stack: github_stack.PrStack) -> stack_doc_schema.StackDocument:
    return stack_doc_schema.StackDocument(
        stack_number=stack.number,
        key=stack_doc_schema.stack_key(stack),
        arc="the arc",
        layers=[stack_doc_schema.DocumentLayer(number=x.number, title=x.title, state=x.state) for x in stack.layers],
        revisions=[],
    )


class _Generator:
    def __init__(self) -> None:
        self.calls = 0

    async def __call__(self, stack, sources):
        self.calls += 1
        return _doc(stack)


_ARGV = ["pr", "o/r", "190", "--no-open", "--runs-root", "/runs", servers.SERVE_RUN_FLAG, "o-r-pr1-aaaaaaaa"]


def _service(tmp_path: pathlib.Path, generate=None) -> stack_routes.StackService:
    return stack_routes.StackService(repo="o/r", stack_number=9, runs_root=tmp_path, argv=_ARGV, generate=generate)


@pytest.fixture
def stack() -> github_stack.PrStack:
    return github_stack.PrStack(number=9, layers=[_layer(1), _layer(2)])


def test_read_without_a_document(tmp_path, monkeypatch, stack) -> None:
    _GitHub(monkeypatch, stack)
    payload = _service(tmp_path).read()
    assert payload["number"] == 9
    assert [x["number"] for x in payload["layers"]] == [1, 2]
    assert payload["document"] is None
    assert payload["stale"] is False
    assert payload["can_generate"] is False


def test_generate_writes_once_and_reuses_a_current_document(tmp_path, monkeypatch, stack) -> None:
    gh = _GitHub(monkeypatch, stack)
    gen = _Generator()
    service = _service(tmp_path, gen)
    first = service.generate()
    assert first["document"]["arc"] == "the arc"
    assert (tmp_path / "stacks" / "o-r-stack9.json").exists()
    service.generate()
    assert (gen.calls, gh.source_fetches) == (1, 1)


def test_a_moved_layer_makes_the_document_stale_and_generate_rewrites_it(tmp_path, monkeypatch, stack) -> None:
    gh = _GitHub(monkeypatch, stack)
    gen = _Generator()
    service = _service(tmp_path, gen)
    service.generate()
    gh.stack = github_stack.PrStack(number=9, layers=[_layer(1), _layer(2, sha="b")])
    assert service.read()["stale"] is True
    assert service.generate()["stale"] is False
    assert gen.calls == 2


def test_generate_without_a_backend_is_refused(tmp_path, monkeypatch, stack) -> None:
    _GitHub(monkeypatch, stack)
    with pytest.raises(stack_routes.StackError) as e:
        _service(tmp_path).generate()
    assert e.value.status == 409


def test_a_vanished_stack_is_a_404(tmp_path, monkeypatch) -> None:
    _GitHub(monkeypatch, None)
    with pytest.raises(stack_routes.StackError) as e:
        _service(tmp_path).read()
    assert e.value.status == 404


def test_open_layer_starts_the_sibling_from_this_servers_argv(tmp_path, monkeypatch, stack) -> None:
    _GitHub(monkeypatch, stack)
    sibling = paths.RunDir(tmp_path / "o-r-pr2-aaaaaaaa")
    started: dict = {}
    monkeypatch.setattr(stack_routes, "materialize_github_pr_run", lambda _url, _root: sibling)

    def ensure(run_dir, argv, *, program):
        started["run_dir"], started["argv"] = run_dir, argv
        return "http://127.0.0.1:9999"

    monkeypatch.setattr(servers, "ensure_server", ensure)
    assert _service(tmp_path).open_layer(2) == {"pr": 2, "url": "http://127.0.0.1:9999", "run_id": sibling.slug}
    assert started["argv"] == [*_ARGV[:-1], sibling.slug]


def test_open_layer_refuses_a_pr_outside_the_stack(tmp_path, monkeypatch, stack) -> None:
    _GitHub(monkeypatch, stack)
    with pytest.raises(stack_routes.StackError) as e:
        _service(tmp_path).open_layer(42)
    assert e.value.status == 404


def _run_dir(tmp_path: pathlib.Path, meta: dict) -> paths.RunDir:
    run_dir = paths.RunDir(tmp_path / "o-r-pr1-aaaaaaaa").create()
    run_dir.meta.write_text(json.dumps(meta), encoding="utf-8")
    return run_dir


def test_for_run_builds_a_service_only_for_a_stacked_pr(tmp_path) -> None:
    url = "https://github.com/o/r/pull/1"
    unstacked = _run_dir(tmp_path, {"url": url})
    assert stack_routes.StackService.for_run(unstacked, argv=_ARGV, generate=None) is None
    stacked = _run_dir(tmp_path, {"url": url, "stack": {"number": 9, "position": 1, "layers": []}})
    service = stack_routes.StackService.for_run(stacked, argv=_ARGV, generate=None)
    assert service is not None
    assert (service.repo, service.stack_number) == ("o/r", 9)


def test_argv_serving_retargets_the_last_serve_run() -> None:
    argv = ["pr", "o/r", "1", servers.SERVE_RUN_FLAG, "old", servers.SERVE_RUN_FLAG, "older"]
    assert servers.argv_serving(argv, "new") == [*argv[:-1], "new"]
    with pytest.raises(ValueError, match="--serve-run"):
        servers.argv_serving(["pr", "o/r", "1"], "new")


def _session(tmp_path: pathlib.Path, stack: stack_routes.StackService | None) -> tuple[ReviewSession, list]:
    frames: list = []
    run_dir = paths.RunDir(tmp_path / "run").create()
    session = ReviewSession(
        run_dir=run_dir,
        viewer_json={"version": "1", "files": []},
        store=CommentStore(run_dir.comments),
        publish=lambda kind, payload, **_kw: frames.append((kind, payload)),
        counterpart="claude",
        stack=stack,
    )
    return session, frames


def test_the_session_flags_a_stack_and_fans_a_generated_document_out(tmp_path, monkeypatch, stack) -> None:
    _GitHub(monkeypatch, stack)
    session, frames = _session(tmp_path, _service(tmp_path, _Generator()))
    assert session.data_json()["stack"] is True
    payload = session.stack_generate()
    assert frames == [("stack", payload)]


def test_the_session_without_a_stack_answers_404(tmp_path) -> None:
    session, _ = _session(tmp_path, None)
    assert session.data_json()["stack"] is False
    with pytest.raises(ReviewSessionError) as e:
        session.stack_read()
    assert e.value.status == 404


def test_the_session_refuses_a_non_numeric_layer(tmp_path, monkeypatch, stack) -> None:
    _GitHub(monkeypatch, stack)
    session, _ = _session(tmp_path, _service(tmp_path))
    with pytest.raises(ReviewSessionError) as e:
        session.stack_open("abc")
    assert e.value.status == 400
