"""A stack's server (ADR 0010): the stack routes, the layer mounts, and
the records a mounted layer gets.
"""

from __future__ import annotations

import json
import pathlib
import queue
import threading
import types
import urllib.error
import urllib.request

import pytest

from semantic_code_review import paths
from semantic_code_review.augment import stack_doc_schema
from semantic_code_review.fetch import github_stack
from semantic_code_review.review import carry, servers, stack_server, stream
from semantic_code_review.review import stack as stack_routes
from semantic_code_review.review.config import ReviewConfig
from semantic_code_review.review.server import ReviewServer
from semantic_code_review.review.session import ReviewSession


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
        format=stack_doc_schema.DOCUMENT_FORMAT,
        stack_number=stack.number,
        key=stack_doc_schema.stack_key(stack),
        arc="the arc",
        layers=[
            stack_doc_schema.DocumentLayer(number=x.number, title=x.title, state=x.state, summary=f"does {x.number}")
            for x in stack.layers
        ],
        revisions=[],
    )


class _Generator:
    def __init__(self) -> None:
        self.calls = 0

    async def __call__(self, stack, sources):
        self.calls += 1
        return _doc(stack)


class _Host:
    """A server's layers, as the stack routes see them."""

    def __init__(self) -> None:
        self.mounts: set[int] = set()
        self.augmenting: set[int] = set()

    def mounted(self, pr_number: int) -> str | None:
        return stack_routes.mount_prefix(pr_number) if pr_number in self.mounts else None

    def processing(self, pr_number: int) -> bool:
        return pr_number in self.augmenting


def _service(tmp_path: pathlib.Path, generate=None, host: _Host | None = None) -> stack_routes.StackService:
    return stack_routes.StackService(
        repo="o/r", stack_number=9, runs_root=tmp_path, host=host or _Host(), generate=generate
    )


def _written(service: stack_routes.StackService) -> dict:
    """Write the document as the server does at start, and read it back."""
    ended = threading.Event()
    service.start_generation(ended.set)
    assert ended.wait(timeout=5)
    return service.read()


def _refreshed(service: stack_routes.StackService) -> dict:
    """Refresh, and wait out the generation it started, if any."""
    ended = threading.Event()
    payload = service.refresh(ended.set)
    if payload["changed"] and payload["can_generate"]:
        assert ended.wait(timeout=5)
    return payload


@pytest.fixture
def stack() -> github_stack.PrStack:
    return github_stack.PrStack(number=9, layers=[_layer(1), _layer(2)])


def _run_dir(root: pathlib.Path, number: int, meta: dict | None = None, *, slug: str | None = None) -> paths.RunDir:
    run_dir = paths.RunDir(root / (slug or f"o-r-pr{number}-aaaaaaaa")).create()
    full = {"number": number, "url": f"https://github.com/o/r/pull/{number}", "headRefOid": "a" * 40, **(meta or {})}
    run_dir.meta.write_text(json.dumps(full), encoding="utf-8")
    return run_dir


# --- StackService ------------------------------------------------------------


def test_read_without_a_document(tmp_path, monkeypatch, stack) -> None:
    _GitHub(monkeypatch, stack)
    payload = _service(tmp_path).read()
    assert payload["number"] == 9
    assert [(x["number"], x["summary"], x["status"], x["path"]) for x in payload["layers"]] == [
        (1, None, "not-opened", "/pr/1"),
        (2, None, "not-opened", "/pr/2"),
    ]
    assert payload["document"] is None
    assert payload["stale"] is False
    assert payload["can_generate"] is False


def test_generate_writes_once_and_reuses_a_current_document(tmp_path, monkeypatch, stack) -> None:
    gh = _GitHub(monkeypatch, stack)
    gen = _Generator()
    service = _service(tmp_path, gen)
    first = _written(service)
    assert first["document"]["arc"] == "the arc"
    assert [x["summary"] for x in first["layers"]] == ["does 1", "does 2"]
    assert (tmp_path / "stacks" / "o-r-stack9.json").exists()
    _written(service)
    assert (gen.calls, gh.source_fetches) == (1, 1)


def test_a_moved_layer_makes_the_document_stale_and_generate_rewrites_it(tmp_path, monkeypatch, stack) -> None:
    gh = _GitHub(monkeypatch, stack)
    gen = _Generator()
    service = _service(tmp_path, gen)
    _written(service)
    gh.stack = github_stack.PrStack(number=9, layers=[_layer(1), _layer(2, sha="b")])
    assert service.read()["stale"] is True
    assert _written(service)["stale"] is False
    assert gen.calls == 2


def test_generate_without_a_backend_is_refused(tmp_path, monkeypatch, stack) -> None:
    _GitHub(monkeypatch, stack)
    with pytest.raises(stack_routes.StackError) as e:
        _service(tmp_path).start_generation(lambda: None)
    assert e.value.status == 409


def test_refresh_rewrites_the_document_only_when_the_stack_moved(tmp_path, monkeypatch, stack) -> None:
    gh = _GitHub(monkeypatch, stack)
    gen = _Generator()
    service = _service(tmp_path, gen)
    # Missing: the first refresh writes it.
    first = _refreshed(service)
    assert (first["changed"], first["document"], gen.calls) == (True, None, 1)
    # Current: GitHub is asked, nothing is written.
    again = _refreshed(service)
    assert (again["changed"], again["stale"], again["document"]["arc"], gen.calls) == (False, False, "the arc", 1)
    gh.stack = github_stack.PrStack(number=9, layers=[_layer(1), _layer(2, sha="b")])
    moved = _refreshed(service)
    assert (moved["changed"], moved["stale"], gen.calls) == (True, True, 2)
    assert service.read()["stale"] is False


def test_refresh_without_a_backend_reports_the_change_and_writes_nothing(tmp_path, monkeypatch, stack) -> None:
    _GitHub(monkeypatch, stack)
    payload = _service(tmp_path).refresh(lambda: None)
    assert (payload["changed"], payload["can_generate"], payload["generating"]) == (True, False, False)


def test_a_vanished_stack_is_a_404(tmp_path, monkeypatch) -> None:
    _GitHub(monkeypatch, None)
    with pytest.raises(stack_routes.StackError) as e:
        _service(tmp_path).read()
    assert e.value.status == 404


def test_a_layers_status_reads_the_server_then_the_runs_on_disk(tmp_path, monkeypatch) -> None:
    _GitHub(monkeypatch, github_stack.PrStack(number=9, layers=[_layer(n) for n in (1, 2, 3, 4, 5)]))
    host = _Host()
    host.augmenting.add(1)
    host.mounts.update({1, 3})
    reviewed = _run_dir(tmp_path, 2)
    reviewed.sidecar.write_text("{}", encoding="utf-8")
    # A run of #4 at an older head is not a review of #4 as it stands.
    old = _run_dir(tmp_path, 4, {"headRefOid": "0" * 40})
    old.sidecar.write_text("{}", encoding="utf-8")
    statuses = [x["status"] for x in _service(tmp_path, host=host).read()["layers"]]
    assert statuses == ["processing", "reviewed", "open", "reviewed-earlier", "not-opened"]


def test_require_layer_refuses_a_pr_outside_the_stack(tmp_path, monkeypatch, stack) -> None:
    _GitHub(monkeypatch, stack)
    service = _service(tmp_path)
    service.require_layer(2)
    with pytest.raises(stack_routes.StackError) as e:
        service.require_layer(42)
    assert e.value.status == 404


def test_a_runs_repo_and_stack_come_from_its_meta(tmp_path) -> None:
    unstacked = _run_dir(tmp_path, 1)
    assert stack_routes.repo_of_run(unstacked) == "o/r"
    assert stack_routes.stack_number_of_run(unstacked) is None
    stacked = _run_dir(tmp_path, 2, {"stack": {"number": 9, "position": 2, "layers": []}})
    assert stack_routes.stack_number_of_run(stacked) == 9
    assert stack_routes.server_record_path(tmp_path, "o/r", 9) == tmp_path / "stacks" / "o-r-stack9.server.json"
    assert stack_routes.pr_server_record_path(tmp_path, "o/r", 5) == tmp_path / "stacks" / "o-r-pr5.server.json"


def test_argv_serving_retargets_the_last_serve_run() -> None:
    argv = ["pr", "o/r", "1", servers.SERVE_RUN_FLAG, "old", servers.SERVE_RUN_FLAG, "older"]
    assert servers.argv_serving(argv, "new") == [*argv[:-1], "new"]
    with pytest.raises(ValueError, match="--serve-run"):
        servers.argv_serving(["pr", "o/r", "1"], "new")


# --- the server's mounts and root routes ---------------------------------------


def _get(url: str) -> tuple[int, dict]:
    try:
        with urllib.request.urlopen(url, timeout=5) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


def _post(url: str) -> tuple[int, dict]:
    req = urllib.request.Request(url, data=b"", method="POST")
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


@pytest.fixture
def stack_srv(tmp_path, monkeypatch, stack):
    _GitHub(monkeypatch, stack)
    host = _Host()
    srv = ReviewServer(
        counterpart="claude",
        argv=(),
        stack=_service(tmp_path, _Generator(), host),
        opener=lambda n: {"pr": n, "path": f"/pr/{n}", "run_id": "x"},
        prefs_path=tmp_path / "prefs.json",
    )
    for n in (1, 2):
        run_dir = _run_dir(tmp_path / "runs", n)
        srv.mount(f"/pr/{n}", run_dir=run_dir, viewer_json={"version": "1", "files": [], "n": n})
        host.mounts.add(n)
    srv.start()
    yield srv
    srv.stop()


def test_a_mount_routes_to_its_own_session(stack_srv) -> None:
    for n in (1, 2):
        code, data = _get(f"{stack_srv.url()}/pr/{n}/data.json")
        assert code == 200
        assert (data["n"], data["stack"]) == (n, True)
    code, body = _get(f"{stack_srv.url()}/pr/7/data.json")
    assert code == 404
    assert "#7 is not open" in body["error"]


def test_a_mounts_page_names_its_endpoint_and_the_root_is_the_stack_page(stack_srv) -> None:
    with urllib.request.urlopen(f"{stack_srv.url()}/pr/2/", timeout=5) as r:
        page = r.read().decode()
    assert '<meta name="scr-session-endpoint" content="/pr/2">' in page
    assert 'name="scr-page"' not in page
    with urllib.request.urlopen(f"{stack_srv.url()}/", timeout=5) as r:
        root = r.read().decode()
    assert '<meta name="scr-page" content="stack">' in root
    assert '<meta name="scr-session-endpoint" content="">' in root


def test_the_stack_page_has_the_readers_preferences(stack_srv) -> None:
    req = urllib.request.Request(
        f"{stack_srv.url()}/prefs",
        data=json.dumps({"scr-stack-rail-open": True}).encode(),
        method="PATCH",
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=5) as r:
        assert r.status == 200
    assert _get(f"{stack_srv.url()}/prefs") == (200, {"scr-stack-rail-open": True})
    # The same store a layer's page reads.
    assert _get(f"{stack_srv.url()}/pr/1/prefs") == (200, {"scr-stack-rail-open": True})


def test_the_stack_page_is_a_viewer_and_hears_stack_wide_events(stack_srv) -> None:
    channel = stack_srv.ctx.stack_channel
    q: queue.Queue = queue.Queue()
    channel.subscribers.append(q)
    _, health = _get(f"{stack_srv.url()}/health")
    assert health["viewers"] == 1
    stack_srv.publish_all("stack-status", {})
    assert q.get(timeout=5).event_type == "stack-status"
    assert channel.buffer == []


def test_a_generation_started_by_the_server_shows_until_it_ends(tmp_path, monkeypatch, stack) -> None:
    _GitHub(monkeypatch, stack)
    release = threading.Event()
    ended = threading.Event()

    async def slow(stack, sources):
        release.wait(timeout=5)
        return _doc(stack)

    service = _service(tmp_path, slow)
    service.start_generation(ended.set)
    assert service.read()["generating"] is True
    with pytest.raises(stack_routes.StackError, match="already being written"):
        service.refresh(lambda: None)
    release.set()
    assert ended.wait(timeout=5)
    payload = service.read()
    assert (payload["generating"], payload["error"], payload["document"]["arc"]) == (False, None, "the arc")


def test_a_failed_generation_is_reported_and_a_retry_clears_it(tmp_path, monkeypatch, stack) -> None:
    _GitHub(monkeypatch, stack)
    ended = threading.Event()
    calls = 0

    async def flaky(stack, sources):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError("backend down")
        return _doc(stack)

    service = _service(tmp_path, flaky)
    service.start_generation(ended.set)
    assert ended.wait(timeout=5)
    payload = service.read()
    assert (payload["generating"], payload["error"], payload["document"]) == (False, "backend down", None)
    assert _written(service)["error"] is None


def test_health_under_a_mount_is_that_layers(stack_srv) -> None:
    code, body = _get(f"{stack_srv.url()}/pr/2/health")
    assert code == 200
    assert body["url"] == stack_srv.url() + "/pr/2"
    assert body["run_id"] == "o-r-pr2-aaaaaaaa"
    code, root = _get(f"{stack_srv.url()}/health")
    assert (root["run_id"], sorted(root["mounts"])) == (None, ["/pr/1", "/pr/2"])


def test_the_refresh_route_tells_every_layer_when_the_document_is_written(stack_srv) -> None:
    queues = {}
    for n in (1, 2):
        channel = stack_srv.ctx.mounts[f"/pr/{n}"].channel
        queues[n] = queue.Queue()
        channel.subscribers.append(queues[n])
    code, payload = _post(f"{stack_srv.url()}/stack/refresh")
    assert (code, payload["changed"]) == (200, True)
    for n in (1, 2):
        ev = queues[n].get(timeout=5)
        assert (ev.event_type, ev.id) == ("stack-status", None)
        # Not replayed: a tab that loads later fetches the stack fresh.
        assert stack_srv.ctx.mounts[f"/pr/{n}"].channel.buffer == []
    assert _get(f"{stack_srv.url()}/stack")[1]["document"]["arc"] == "the arc"
    assert _post(f"{stack_srv.url()}/stack/refresh")[1]["changed"] is False
    # Refresh is the one way to ask for the document.
    assert _post(f"{stack_srv.url()}/stack")[0] == 404


def test_the_open_route_refuses_a_non_numeric_layer(stack_srv) -> None:
    code, body = _post(f"{stack_srv.url()}/open/abc")
    assert code == 400
    assert "not a PR number" in body["error"]
    assert _post(f"{stack_srv.url()}/open/7") == (200, {"pr": 7, "path": "/pr/7", "run_id": "x"})


def test_a_single_run_server_has_no_stack_routes(tmp_path) -> None:
    run_dir = _run_dir(tmp_path, 1)
    srv = ReviewServer(
        run_dir=run_dir,
        viewer_json={"version": "1", "files": []},
        counterpart="claude",
        argv=(),
        prefs_path=tmp_path / "prefs.json",
    )
    srv.start()
    try:
        assert _get(f"{srv.url()}/stack")[0] == 404
        assert _post(f"{srv.url()}/open/1")[0] == 404
        assert _get(f"{srv.url()}/data.json")[1]["stack"] is False
    finally:
        srv.stop()


# --- StackServer: mounting a layer ---------------------------------------------


def test_open_run_mounts_records_and_retargets_restart(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(ReviewSession, "resume_pending_review", lambda _self: None)
    runs = tmp_path / "runs"
    run_dir = _run_dir(runs, 2)
    run_dir.raw_diff.write_text("", encoding="utf-8")
    cfg = ReviewConfig(runs_root=runs, augment=False, open_browser=False)
    argv = ["pr", "o/r", "190", "--runs-root", str(runs), servers.SERVE_RUN_FLAG, "o-r-pr1-aaaaaaaa"]
    server = stack_server.StackServer(
        repo="o/r", stack_number=9, runs_root=runs, cfg=cfg, config_for=lambda _rd: cfg, argv=argv
    )
    server.srv.start()
    try:
        assert server.open_run(run_dir) == "/pr/2"
        assert server.open_run(run_dir) == "/pr/2"
        record = stream.read_server_info(run_dir)
        assert record is not None
        assert record.url == server.srv.url() + "/pr/2"
        assert record.argv is not None and record.argv[-1] == run_dir.slug
        assert servers.restart_argv(run_dir, record)[0][-1] == run_dir.slug
        assert server.mounted(2) == "/pr/2" and server.mounted(1) is None
    finally:
        server.srv.stop()
        server.remove_records()
    assert not run_dir.server_json.exists()


def test_replace_run_swaps_the_mount_and_sends_the_old_tabs_on(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(ReviewSession, "resume_pending_review", lambda _self: None)
    runs = tmp_path / "runs"
    old = _run_dir(runs, 2)
    new = _run_dir(runs, 2, {"headRefOid": "b" * 40}, slug="o-r-pr2-bbbbbbbb")
    for run_dir in (old, new):
        run_dir.raw_diff.write_text("", encoding="utf-8")
    cfg = ReviewConfig(runs_root=runs, augment=False, open_browser=False)
    argv = ["pr", "o/r", "9", "--runs-root", str(runs), servers.SERVE_STACK_FLAG, "9"]
    server = stack_server.StackServer(
        repo="o/r", stack_number=9, runs_root=runs, cfg=cfg, config_for=lambda _rd: cfg, argv=argv
    )
    with pytest.raises(ValueError, match="not mounted"):
        server.replace_run(new)
    server.srv.start()
    try:
        server.open_run(old)
        old_mount = server.srv.ctx.mounts["/pr/2"]
        q: queue.Queue = queue.Queue()
        old_mount.channel.subscribers.append(q)
        assert server.replace_run(new) == carry.Carried(placed=0, unplaced=0)
        assert server.srv.mounted("/pr/2").run_dir.slug == new.slug
        ev = q.get(timeout=5)
        assert (ev.event_type, ev.payload, ev.id) == ("moved", {"run_id": new.slug}, None)
        # The old run is no longer served; the new one is recorded at the mount.
        assert not old.server_json.exists()
        assert stream.read_server_info(new).url == server.srv.url() + "/pr/2"
        assert _get(f"{server.srv.url()}/pr/2/health")[1]["run_id"] == new.slug
        # Replacing a run with itself is nothing.
        assert server.replace_run(new) == carry.Carried(placed=0, unplaced=0)
    finally:
        server.srv.stop()
        server.remove_records()
    assert not new.server_json.exists()


# --- StackServer: opening a PR, and a PR outside any stack -----------------------


def _pr_server(runs: pathlib.Path, **subject) -> stack_server.StackServer:
    cfg = ReviewConfig(runs_root=runs, augment=False, open_browser=False)
    return stack_server.StackServer(
        repo="o/r",
        runs_root=runs,
        cfg=cfg,
        config_for=lambda _rd: cfg,
        argv=["pr", "o/r", "5", servers.SERVE_RUN_FLAG, "x"],
        **subject,
    )


def test_a_server_is_a_stacks_or_one_prs(tmp_path) -> None:
    for subject in ({"stack_number": None}, {"stack_number": 9, "pr_number": 5}):
        with pytest.raises(ValueError, match="a stack's or one PR's"):
            _pr_server(tmp_path, **subject)


def test_a_pr_outside_any_stack_has_a_server_of_its_own(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(ReviewSession, "resume_pending_review", lambda _self: None)
    runs = tmp_path / "runs"
    run_dir = _run_dir(runs, 5)
    run_dir.raw_diff.write_text("", encoding="utf-8")
    fetched: list[str] = []

    def materialize(url, _root):
        fetched.append(url)
        return run_dir

    monkeypatch.setattr(stack_server, "materialize_github_pr_run", materialize)
    server = _pr_server(runs, stack_number=None, pr_number=5)
    assert server.record == runs / "stacks" / "o-r-pr5.server.json"
    assert (server.service, server.describe()) == (None, "#5")
    server.srv.start()
    url = server.srv.url()
    try:
        # Opened once; a second ask answers with what is mounted.
        opened = {"pr": 5, "path": "/pr/5", "run_id": run_dir.slug}
        assert _post(f"{url}/open/5") == (200, opened)
        assert _post(f"{url}/open/5") == (200, opened)
        assert fetched == ["https://github.com/o/r/pull/5"]
        code, body = _post(f"{url}/open/6")
        assert (code, body["error"]) == (404, "this server reviews #5, not #6")
        # No stack: no rail, no stack routes, and the root is the PR's page.
        assert _get(f"{url}/pr/5/data.json")[1]["stack"] is False
        assert _get(f"{url}/stack")[0] == 404
        with urllib.request.urlopen(f"{url}/", timeout=5) as r:
            assert r.url == f"{url}/pr/5/"
            assert '<meta name="scr-session-endpoint" content="/pr/5">' in r.read().decode()
        assert stream.read_server_info(run_dir).url == f"{url}/pr/5"
    finally:
        server.srv.stop()
        server.remove_records()


def test_opening_a_stacks_layer_checks_it_is_one(tmp_path, monkeypatch, stack) -> None:
    _GitHub(monkeypatch, stack)
    monkeypatch.setattr(ReviewSession, "resume_pending_review", lambda _self: None)
    runs = tmp_path / "runs"
    run_dir = _run_dir(runs, 2)
    run_dir.raw_diff.write_text("", encoding="utf-8")
    monkeypatch.setattr(stack_server, "materialize_github_pr_run", lambda _url, _root: run_dir)
    server = _pr_server(runs, stack_number=9)
    assert server.describe() == "stack #9"
    server.srv.start()
    try:
        with pytest.raises(stack_routes.StackError) as e:
            server.open_pr(42)
        assert e.value.status == 404
        assert server.open_pr(2) == {"pr": 2, "path": "/pr/2", "run_id": run_dir.slug}
    finally:
        server.srv.stop()
        server.remove_records()


def test_a_moved_head_is_followed_onto_the_same_mount(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(ReviewSession, "resume_pending_review", lambda _self: None)
    runs = tmp_path / "runs"
    old = _run_dir(runs, 5)
    new = _run_dir(runs, 5, {"headRefOid": "b" * 40}, slug="o-r-pr5-bbbbbbbb")
    for run_dir in (old, new):
        run_dir.raw_diff.write_text("", encoding="utf-8")
    monkeypatch.setattr(stack_server, "materialize_github_pr_run", lambda _url, _root: new)
    server = _pr_server(runs, stack_number=None, pr_number=5)
    server.srv.start()
    try:
        server.open_run(old)
        session = server.srv.mounted("/pr/5")
        for run_dir, text in ((old, "keep_this_line()\ndrop_this_line()\n"), (new, "# moved\nkeep_this_line()\n")):
            run_dir.head.mkdir()
            (run_dir.head / "a.py").write_text(text, encoding="utf-8")
        for cid, line in (("kept", 1), ("lost", 2)):
            session.upsert_comment({"id": cid, "file": "a.py", "side": "new", "line": line, "body": cid})
        assert server._follow("/pr/5", session) == {"run_id": new.slug, "placed": 1, "unplaced": 1}
        # The reviewer's comments went with the head (ADR 0012).
        carried = {c.id: (c.line, c.unplaced) for c in server.srv.mounted("/pr/5").store.all()}
        assert carried == {"kept": (2, False), "lost": (2, True)}
        assert server.srv.mounted("/pr/5").run_dir.slug == new.slug
    finally:
        server.srv.stop()
        server.remove_records()


# --- servers.ensure_pr: reaching the PR's server ---------------------------------


def _info(url: str) -> stream.ServerInfo:
    return stream.ServerInfo(url=url, port=1, pid=1, started_at=0.0)


@pytest.fixture
def reach(tmp_path, monkeypatch):
    """`ensure_pr` with the records and processes stubbed: set `held`
    (the run's record), `running` (the server's) and `answers` (what the
    running server says to each POST, by URL suffix); read `spawned`
    and `asked`.
    """

    r = types.SimpleNamespace(held=None, running=None, spawned=[], asked=[], answers={})

    def post(url: str):
        r.asked.append(url)
        return next(answer for suffix, answer in r.answers.items() if url.endswith(suffix))

    monkeypatch.setattr(servers, "clear_for", lambda _rd, **_kw: r.held)
    monkeypatch.setattr(servers, "clear_record", lambda _rec, **_kw: r.running)
    monkeypatch.setattr(servers, "_post", post)
    monkeypatch.setattr(servers, "spawn", lambda _rd, argv, **_kw: r.spawned.append(argv))
    monkeypatch.setattr(servers, "await_server_info", lambda _rd, _child: _info("http://new/pr/5"))
    r.run_dir = _run_dir(tmp_path, 5)
    r.record = tmp_path / "stacks" / "o-r-stack9.server.json"
    return r


def _ensure(r) -> servers.PrServed | None:
    return servers.ensure_pr(r.run_dir, 5, r.record, ["pr", "argv"], program="scr pr")


def _served(url: str, r, *, run_id: str | None = None, opened: bool = False) -> servers.PrServed:
    return servers.PrServed(url=url, run_id=run_id or r.run_dir.slug, opened_on_running=opened)


def test_a_run_the_server_holds_is_reused(reach) -> None:
    reach.held = _info("http://old/pr/5")
    assert _ensure(reach) == _served("http://old/pr/5", reach)
    assert (reach.asked, reach.spawned) == ([], [])


def test_a_running_server_is_asked_to_open_the_pr(reach) -> None:
    reach.running = _info("http://stack")
    reach.answers = {"/open/5": {"pr": 5, "path": "/pr/5", "run_id": reach.run_dir.slug}}
    assert _ensure(reach) == _served("http://stack/pr/5", reach, opened=True)
    assert (reach.asked, reach.spawned) == (["http://stack/open/5"], [])


def test_a_running_server_holding_an_earlier_head_is_asked_to_follow(reach, capsys) -> None:
    reach.running = _info("http://stack")
    reach.answers = {
        "/open/5": {"pr": 5, "path": "/pr/5", "run_id": "o-r-pr5-00000000"},
        "/refresh": {"moved": True, "head_sha": "a" * 40, "run_id": reach.run_dir.slug},
    }
    assert _ensure(reach) == _served("http://stack/pr/5", reach, opened=True)
    assert reach.asked == ["http://stack/open/5", "http://stack/pr/5/refresh"]
    # Refused (the reviewer's comments are on the earlier head): that head stays, and the command says so.
    reach.answers["/refresh"] = "#5 has moved to aaaaaaaa; send and submit, or discard, your 1 comment(s) first"
    assert _ensure(reach) == _served("http://stack/pr/5", reach, run_id="o-r-pr5-00000000", opened=True)
    assert "the viewer still shows o-r-pr5-00000000: #5 has moved" in capsys.readouterr().err


def test_a_server_that_will_not_open_the_pr_is_an_error(reach, capsys) -> None:
    reach.running = _info("http://stack")
    reach.answers = {"/open/5": "#5 is not in stack #9"}
    assert _ensure(reach) is None
    assert "would not open #5: #5 is not in stack #9" in capsys.readouterr().err


def test_with_no_server_one_is_started_with_the_run(reach) -> None:
    assert _ensure(reach) == _served("http://new/pr/5", reach)
    assert reach.spawned == [["pr", "argv"]]


def test_a_stack_served_with_no_layer_lands_on_its_page_and_leaves_no_record(tmp_path, monkeypatch, stack) -> None:
    _GitHub(monkeypatch, stack)
    cfg = ReviewConfig(runs_root=tmp_path, augment=False, open_browser=False, timeout=0)
    record = stack_routes.server_record_path(tmp_path, "o/r", 9)
    seen: dict = {}

    def on_ready(url: str) -> None:
        seen["url"] = url
        seen["recorded"] = stream.read_record(record).url
        with urllib.request.urlopen(url, timeout=5) as r:
            seen["page"] = r.read().decode()
        seen["stack"] = _get(url + "stack")

    code = stack_server.serve_stack(
        repo="o/r",
        stack_number=9,
        runs_root=tmp_path,
        cfg=cfg,
        config_for=lambda _rd: cfg,
        argv=stack_server.stack_argv(["pr", "o/r", "9"], cfg, 9),
        on_ready=on_ready,
    )
    assert code == 0
    assert seen["url"] == seen["recorded"] + "/"
    assert 'content="stack"' in seen["page"]
    status, payload = seen["stack"]
    assert (status, payload["repo"], payload["generating"]) == (200, "o/r", False)
    assert not record.exists()
