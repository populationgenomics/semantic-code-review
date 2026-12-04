"""A PR's review server (ADR 0010): one process, a session per PR
opened, each mounted at `/pr/<n>`.

`scr pr` starts this, or reaches a running one. For a stack it serves
the stack page and the stack routes at its root, starts the stack
document's generation when it starts, and mounts each layer the
reviewer opens. For a PR outside any stack it is the same server with
one mount and no stack: its root redirects to that PR. Either way a
mounted PR is augmented on a thread of its own, and a refresh that
finds its head moved replaces the mount with a run at the new head (ADR
0011).

The server's record is `stack.server_record_path` or
`stack.pr_server_record_path`; each mounted run's directory also gets a
`server.json` naming its mount, so `--wait`, `scr comment` and `scr
runs` reach it as they reach any run. Every record is removed when the
server stops.
"""

from __future__ import annotations

import asyncio
import dataclasses
import functools
import json
import logging
import pathlib
import signal
import sys
import threading
import webbrowser
from collections.abc import Callable, Sequence

from .. import git_ops, paths
from ..augment import stack_doc_schema
from ..augment.prompts import PROMPT_VERSION
from ..cache.store import CacheStore
from ..fetch import github_stack, materialize_github_pr_run
from ..viewer.build_json import build_pending_viewer_json
from . import carry, identity, pending_review, refresh, runner, servers
from . import stack as stack_routes
from .config import ReviewConfig
from .server import ReviewServer
from .session import ReviewSession, ServerTasks

log = logging.getLogger(__name__)

#: The review settings for a layer's run, read from its base worktree.
ConfigFor = Callable[[paths.RunDir], ReviewConfig]


class StackServer:
    """The server process for one stack, or for one PR outside any
    stack: the `ReviewServer`, the stack routes when there is a stack,
    and the PRs mounted on it.

    Server-wide settings (port, idle timeout, backend, augmentation on
    or off) come from `cfg`; each PR's review settings from
    `config_for` on that PR's run.
    """

    def __init__(
        self,
        *,
        repo: str,
        stack_number: int | None,
        runs_root: pathlib.Path,
        cfg: ReviewConfig,
        config_for: ConfigFor,
        argv: Sequence[str],
        pr_number: int | None = None,
    ) -> None:
        """`stack_number` for a stack's server; `pr_number` for the
        server of a PR outside any stack.

        Raises:
            ValueError: not exactly one of the two is given.
        """
        if (stack_number is None) == (pr_number is None):
            raise ValueError("a server is a stack's or one PR's")
        self._repo = repo
        self._runs_root = runs_root
        self._pr_number = pr_number
        self._cfg = cfg
        self._config_for = config_for
        self._argv = list(argv)
        self._lock = threading.Lock()
        # Opening materialises a run; one at a time, so two requests for
        # the same PR mount it once.
        self._opening = threading.Lock()
        self._processing: set[int] = set()
        self._records: list[pathlib.Path] = []
        self.service: stack_routes.StackService | None = None
        if stack_number is not None:
            self.record = stack_routes.server_record_path(runs_root, repo, stack_number)
            self.service = stack_routes.StackService(
                repo=repo,
                stack_number=stack_number,
                runs_root=runs_root,
                host=self,
                generate=_stack_generator(cfg, _trace_path(runs_root, repo, stack_number)) if cfg.augment else None,
            )
        else:
            assert pr_number is not None
            self.record = stack_routes.pr_server_record_path(runs_root, repo, pr_number)
        self.srv = ReviewServer(
            counterpart="github",
            argv=self._argv,
            port=cfg.port,
            debug=cfg.debug,
            stack=self.service,
            refresher=refresh.LayerRefresher(follow=self._follow, processing=self._prefix_processing),
            opener=self.open_pr,
        )

    def describe(self) -> str:
        """The server's subject, for a log line."""
        if self.service is not None:
            return f"stack #{self.service.stack_number}"
        return f"#{self._pr_number}"

    # --- opening a PR -------------------------------------------------------

    def open_pr(self, pr_number: int) -> dict[str, object]:
        """`POST /open/<n>`: mount PR `pr_number` — materialising its run
        at its current head and starting its augmentation — unless it is
        mounted, and answer with its mount `path` and the `run_id` the
        mount holds. A PR mounted at an earlier head stays there:
        refresh is what follows a head (ADR 0011).

        Raises:
            StackError: 404 when the PR is not this server's (not a
                layer of its stack, or not its one PR); 502 when GitHub
                cannot be asked.
        """
        prefix = stack_routes.mount_prefix(pr_number)
        with self._opening:
            session = self.srv.mounted(prefix)
            if session is None:
                if self.service is not None:
                    self.service.require_layer(pr_number)
                elif pr_number != self._pr_number:
                    raise stack_routes.StackError(404, f"this server reviews #{self._pr_number}, not #{pr_number}")
                self.open_run(self._materialize(pr_number))
                session = self.srv.mounted(prefix)
                assert session is not None
        return {"pr": pr_number, "path": prefix, "run_id": session.run_dir.slug}

    def _materialize(self, pr_number: int) -> paths.RunDir:
        try:
            return materialize_github_pr_run(f"https://github.com/{self._repo}/pull/{pr_number}", self._runs_root)
        except git_ops.GhError as e:
            raise stack_routes.StackError(502, f"could not fetch #{pr_number}: {e}") from e

    def _follow(self, _prefix: str, session: ReviewSession) -> dict[str, object]:
        """`refresh.Follow`: the mounted PR's run at its current head, in
        place of `session`.
        """
        meta = json.loads(session.run_dir.meta.read_text(encoding="utf-8"))
        with self._opening:
            run_dir = self._materialize(int(meta["number"]))
            carried = self.replace_run(run_dir)
        return {"run_id": run_dir.slug, "placed": carried.placed, "unplaced": carried.unplaced}

    def _prefix_processing(self, prefix: str) -> bool:
        with self._lock:
            return any(stack_routes.mount_prefix(n) == prefix for n in self._processing)

    # --- stack_routes.LayerHost ------------------------------------------

    def mounted(self, pr_number: int) -> str | None:
        prefix = stack_routes.mount_prefix(pr_number)
        return prefix if self.srv.mounted(prefix) is not None else None

    def processing(self, pr_number: int) -> bool:
        with self._lock:
            return pr_number in self._processing

    def replace_run(self, run_dir: paths.RunDir) -> carry.Carried:
        """Mount `run_dir` where its PR is mounted now, in place of that
        session, with the reviewer's comments carried to it (ADR 0012);
        the old session's tabs are sent to it once it is up. A PR
        mounted as `run_dir` already is left as it is. Returns what the
        carry placed and left unplaced.

        Raises:
            ValueError: `run_dir` is not a PR run, or its layer is not
                mounted.
        """
        meta = json.loads(run_dir.meta.read_text(encoding="utf-8"))
        prefix = stack_routes.mount_prefix(int(meta["number"]))
        held = self.srv.mounted(prefix)
        if held is None:
            raise ValueError(f"#{meta['number']} is not mounted")
        if held.run_dir.slug == run_dir.slug:
            return carry.Carried(placed=0, unplaced=0)
        # Before the mount: the new session resumes the pending review
        # against a store that already holds what the reviewer wrote.
        carried = carry.carry(held.store, held.run_dir, run_dir)
        old = self.srv.unmount(prefix)
        try:
            self.open_run(run_dir)
        except Exception:
            self.srv.restore(old)
            raise
        session = self.srv.mounted(prefix)
        assert session is not None
        session.deliver_carried()
        old_record = old.session.run_dir.server_json
        with self._lock:
            self._records = [r for r in self._records if r != old_record]
        old_record.unlink(missing_ok=True)
        self.srv.retire(old, run_id=run_dir.slug)
        self.srv.publish_all("stack-status", {"pr": int(meta["number"])})
        return carried

    def open_run(self, run_dir: paths.RunDir) -> str:
        """Mount `run_dir`'s session, record it, and start its
        augmentation; return the mount prefix. A layer already mounted
        is returned as it is. A server of another process holding the
        run is stopped first.

        Raises:
            ValueError: `run_dir` is not a PR run.
        """
        meta = json.loads(run_dir.meta.read_text(encoding="utf-8"))
        prefix = stack_routes.mount_prefix(int(meta["number"]))
        if self.srv.mounted(prefix) is not None:
            return prefix
        servers.clear_for(run_dir, this=identity.this_build(), program="scr pr", err=sys.stderr, reuse=False)
        cfg = self._config_for(run_dir)
        tasks = runner.build_server_tasks(run_dir, cfg)
        if tasks.augment is None:
            runner.ensure_augmented_diff(run_dir)
            viewer_json = runner.load_viewer_json(run_dir)
        else:
            viewer_json = build_pending_viewer_json(run_dir, skip_globs=cfg.skip_globs)
        session = self.srv.mount(
            prefix,
            run_dir=run_dir,
            viewer_json=viewer_json,
            github=pending_review.for_run(run_dir),
            explainer=tasks.explainer is not None,
        )
        session.resume_pending_review()
        if cfg.debug and tasks.bind_debug_sink is not None:
            tasks.bind_debug_sink(lambda record: self.srv.publish_all("debug-log", record))
        info = self.srv.info
        runner.write_record(
            run_dir.server_json,
            dataclasses.replace(
                info, url=info.url + prefix, argv=tuple(servers.argv_serving(self._argv, run_dir.slug))
            ),
        )
        with self._lock:
            self._records.append(run_dir.server_json)
        if tasks.augment is not None:
            number = int(meta["number"])
            with self._lock:
                self._processing.add(number)
            threading.Thread(
                target=self._augment,
                args=(number, prefix, run_dir, tasks),
                name=f"augment-pr{number}",
                daemon=True,
            ).start()
        return prefix

    # --- lifecycle --------------------------------------------------------

    def _augment(self, number: int, prefix: str, run_dir: paths.RunDir, tasks: ServerTasks) -> None:
        """Augment one layer while its mount is live, then hand the
        session the augmented diff — `serve_review`'s sequence, per layer.
        """
        assert tasks.augment is not None
        publish = functools.partial(self.srv.publish, prefix=prefix)
        try:
            asyncio.run(tasks.augment(run_dir, publish))
        except Exception as e:
            log.exception("augmentation of #%d failed; its page stays on the pending view", number)
            sys.stderr.write(f"scr pr: augment of #{number} failed: {e}\n")
        finally:
            with self._lock:
                self._processing.discard(number)
        session = self.srv.mounted(prefix)
        if session is not None and run_dir.augmented.exists():
            session.attach(tasks, runner.load_viewer_json(run_dir))
            publish("done", {"reason": "augment-complete"})
        self.srv.publish_all("stack-status", {"pr": number})

    def start_guide(self) -> None:
        """Start generating the stack document if it is missing or stale;
        every page is told when the generation ends. Nothing to do
        without an LLM backend.
        """
        if not self._cfg.augment or self.service is None:
            return
        self.service.start_generation(lambda: self.srv.publish_all("stack-status", {}))

    def remove_records(self) -> None:
        """Remove the stack record and every layer's `server.json`."""
        with self._lock:
            records = [self.record, *self._records]
            self._records.clear()
        for record in records:
            record.unlink(missing_ok=True)


def serve_stack(
    *,
    repo: str,
    stack_number: int | None,
    runs_root: pathlib.Path,
    cfg: ReviewConfig,
    config_for: ConfigFor,
    argv: Sequence[str],
    layer: paths.RunDir | None = None,
    on_ready: Callable[[str], None] | None = None,
) -> int:
    """Serve stack `stack_number` of `repo` — or, with None, the one PR
    `layer` is a run of — until the tabs of every page have been gone
    for the idle period: what `scr pr --serve-stack` and `scr pr
    --serve-run` run. With `layer`, that run is open from the start and
    is where the browser lands; without, the stack page.

    `cfg` gives the server-wide settings. `argv` is the serving process's
    own arguments; each mounted run's record holds it retargeted at that
    run (`servers.argv_serving`), so `scr runs restart <run>` brings the
    server back with it open. `on_ready` runs with the landing URL once
    the server answers.

    Raises:
        ValueError: neither a stack nor a run to serve.
    """
    pr_number = None
    if stack_number is None:
        if layer is None:
            raise ValueError("a server with no stack serves a PR's run")
        pr_number = int(json.loads(layer.meta.read_text(encoding="utf-8"))["number"])
    signal.signal(signal.SIGTERM, runner.exit_on_sigterm)
    server = StackServer(
        repo=repo,
        stack_number=stack_number,
        pr_number=pr_number,
        runs_root=runs_root,
        cfg=cfg,
        config_for=config_for,
        argv=argv,
    )
    srv = server.srv
    srv.start()
    try:
        server.record.parent.mkdir(parents=True, exist_ok=True)
        runner.write_record(server.record, srv.info)
        server.start_guide()
        url = srv.url() + (server.open_run(layer) if layer is not None else "/")
        sys.stderr.write(f"scr pr: {server.describe()} listening on {srv.url()}\n")
        sys.stderr.flush()
        if on_ready is not None:
            on_ready(url)
        if cfg.open_browser:
            try:
                webbrowser.open(url)
            except Exception as e:  # noqa: BLE001
                log.warning("could not open browser: %s", e)
        if not srv.wait_until_done(timeout=cfg.timeout):
            sys.stderr.write(
                f"scr pr: idle timeout — {cfg.timeout}s with no request and no open viewer; shutting down.\n"
            )
            sys.stderr.flush()
    finally:
        srv.stop()
        server.remove_records()
    return 0


def serve_layer(run_dir: paths.RunDir, config_for: ConfigFor, *, argv: Sequence[str]) -> int:
    """`serve_stack` with `run_dir` open: on its stack's server when it
    is a layer of one, else on a server of that PR alone.
    """
    return serve_stack(
        repo=stack_routes.repo_of_run(run_dir),
        stack_number=stack_routes.stack_number_of_run(run_dir),
        runs_root=run_dir.path.parent,
        cfg=config_for(run_dir),
        config_for=config_for,
        argv=argv,
        layer=run_dir,
    )


def record_for(
    runs_root: pathlib.Path, repo: str, stack_number: int | None, layer: paths.RunDir | None
) -> pathlib.Path:
    """The record of the server that serves `stack_number`, or — with
    None — the PR `layer` is a run of.

    Raises:
        ValueError: neither a stack nor a run.
    """
    if stack_number is not None:
        return stack_routes.server_record_path(runs_root, repo, stack_number)
    if layer is None:
        raise ValueError("a server with no stack serves a PR's run")
    number = int(json.loads(layer.meta.read_text(encoding="utf-8"))["number"])
    return stack_routes.pr_server_record_path(runs_root, repo, number)


def serve_stack_foreground(
    *,
    repo: str,
    stack_number: int | None,
    cfg: ReviewConfig,
    config_for: ConfigFor,
    argv: Sequence[str],
    layer: paths.RunDir | None = None,
) -> int:
    """`scr pr --foreground`: serve the stack, or the one PR `layer` is
    a run of, in this process, stopping any server already holding it,
    whatever its build. Stdout begins with the `viewer:` line, and the
    `run_id:` line when a run is open.
    """
    runs_root = cfg.runs_root
    record = record_for(runs_root, repo, stack_number, layer)
    this = identity.this_build()
    holds = "this stack" if stack_number is not None else "this PR"
    servers.clear_record(record, this=this, program="scr pr", err=sys.stderr, reuse=False, holds=holds)
    args = [a for a in argv if a != runner.FOREGROUND_FLAG]
    if layer is not None:
        servers.clear_for(layer, this=this, program="scr pr", err=sys.stderr, reuse=False)
        record_argv = runner.serve_argv(args, cfg, layer)
        on_ready: Callable[[str], None] = functools.partial(runner.print_run_id, layer)
    else:
        assert stack_number is not None  # record_for refused otherwise
        record_argv = stack_argv(args, cfg, stack_number)
        on_ready = print_stack_url
    try:
        return serve_stack(
            repo=repo,
            stack_number=stack_number,
            runs_root=runs_root,
            cfg=cfg,
            config_for=config_for,
            argv=record_argv,
            layer=layer,
            on_ready=on_ready,
        )
    except KeyboardInterrupt:
        sys.stderr.write("scr pr: interrupted; the server has stopped\n")
        sys.stderr.flush()
        return 0


def stack_argv(argv: Sequence[str], cfg: ReviewConfig, stack_number: int) -> list[str]:
    """The arguments that make an invocation's `argv` a stack's server
    with no layer open: `--runs-root <resolved> --serve-stack <n>`
    appended.
    """
    return [*argv, "--runs-root", str(cfg.runs_root), servers.SERVE_STACK_FLAG, str(stack_number)]


def print_stack_url(url: str) -> None:
    """The stdout line a caller reads for a stack opened at its own page:
    there is no run, so no `run_id:` follows.
    """
    sys.stdout.write(f"viewer: {url}\n")
    sys.stdout.flush()


def _trace_path(runs_root: pathlib.Path, repo: str, stack_number: int) -> pathlib.Path:
    """The stack pass's trace, beside the document."""
    return stack_doc_schema.document_path(runs_root, repo, stack_number).with_suffix(".trace.json")


def _stack_generator(cfg: ReviewConfig, trace_path: pathlib.Path) -> stack_routes.StackGenerator:
    client = cfg.client
    if client is None:
        raise ValueError("an augmenting review has no LLM backend")
    cache = None if cfg.no_cache else CacheStore(root=cfg.cache_dir, prompt_version=PROMPT_VERSION)

    async def generate(
        stack: github_stack.PrStack, sources: Sequence[github_stack.LayerSource]
    ) -> stack_doc_schema.StackDocument:
        # Lazy: keeps pydantic-ai off the `--no-augment` path.
        from ..augment import stack_doc as pass_

        return await pass_.generate_stack_document(
            client, stack=stack, sources=sources, model=cfg.model, cache=cache, trace_path=trace_path
        )

    return generate


__all__ = [
    "StackServer",
    "print_stack_url",
    "record_for",
    "serve_layer",
    "serve_stack",
    "serve_stack_foreground",
    "stack_argv",
]
