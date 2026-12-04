"""A GitHub stack's review server (ADR 0010): one process, a session per
layer opened.

`scr pr` on a stacked PR or a stack number starts this (or reaches a
running one) instead of a single-run server. It serves the stack page
and the stack routes at its root, starts the stack document's generation
when it starts, mounts each layer the reviewer opens at `/pr/<n>`, and
augments that layer on a thread of its own. Its record is `stack.server_record_path`; each
mounted layer's run directory also gets a `server.json` naming the
layer's mount, so `--wait`, `scr comment` and `scr runs` reach a layer
as they reach any run. Every record is removed when the server stops.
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

from .. import paths
from ..augment import stack_doc_schema
from ..augment.prompts import PROMPT_VERSION
from ..cache.store import CacheStore
from ..fetch import github_stack
from ..viewer.build_json import build_pending_viewer_json
from . import identity, pending_review, refresh, runner, servers
from . import stack as stack_routes
from .config import ReviewConfig
from .server import ReviewServer
from .session import ReviewSession, ServerTasks

log = logging.getLogger(__name__)

#: The review settings for a layer's run, read from its base worktree.
ConfigFor = Callable[[paths.RunDir], ReviewConfig]


class StackServer:
    """The server process for one stack: the `ReviewServer` with its
    stack routes, and the layers mounted on it.

    Server-wide settings (port, idle timeout, backend, augmentation on
    or off) come from `cfg`; each layer's review settings from
    `config_for` on that layer's run.
    """

    def __init__(
        self,
        *,
        repo: str,
        stack_number: int,
        runs_root: pathlib.Path,
        cfg: ReviewConfig,
        config_for: ConfigFor,
        argv: Sequence[str],
    ) -> None:
        self._cfg = cfg
        self._config_for = config_for
        self._argv = list(argv)
        self._lock = threading.Lock()
        self._processing: set[int] = set()
        self._records: list[pathlib.Path] = []
        self.record = stack_routes.server_record_path(runs_root, repo, stack_number)
        self.service = stack_routes.StackService(
            repo=repo,
            stack_number=stack_number,
            runs_root=runs_root,
            host=self,
            generate=_stack_generator(cfg, _trace_path(runs_root, repo, stack_number)) if cfg.augment else None,
        )
        self.srv = ReviewServer(
            counterpart="github",
            argv=self._argv,
            port=cfg.port,
            debug=cfg.debug,
            stack=self.service,
            refresher=refresh.LayerRefresher(follow=self._follow, processing=self._prefix_processing),
        )

    # --- stack_routes.LayerHost ------------------------------------------

    def mounted(self, pr_number: int) -> str | None:
        prefix = stack_routes.mount_prefix(pr_number)
        return prefix if self.srv.mounted(prefix) is not None else None

    def processing(self, pr_number: int) -> bool:
        with self._lock:
            return pr_number in self._processing

    def replace_run(self, run_dir: paths.RunDir) -> str:
        """Mount `run_dir` where its layer is mounted now, in place of
        that session; the old session's tabs are sent to it once it is
        up. A layer mounted as `run_dir` already is left as it is.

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
            return prefix
        old = self.srv.unmount(prefix)
        try:
            self.open_run(run_dir)
        except Exception:
            self.srv.restore(old)
            raise
        old_record = old.session.run_dir.server_json
        with self._lock:
            self._records = [r for r in self._records if r != old_record]
        old_record.unlink(missing_ok=True)
        self.srv.retire(old, run_id=run_dir.slug)
        self.srv.publish_all("stack-status", {"pr": int(meta["number"])})
        return prefix

    def _follow(self, _prefix: str, session: ReviewSession) -> str:
        meta = json.loads(session.run_dir.meta.read_text(encoding="utf-8"))
        return self.service.reopen_layer(int(meta["number"]))

    def _prefix_processing(self, prefix: str) -> bool:
        with self._lock:
            return any(stack_routes.mount_prefix(n) == prefix for n in self._processing)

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
        if not self._cfg.augment:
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
    stack_number: int,
    runs_root: pathlib.Path,
    cfg: ReviewConfig,
    config_for: ConfigFor,
    argv: Sequence[str],
    layer: paths.RunDir | None = None,
    on_ready: Callable[[str], None] | None = None,
) -> int:
    """Serve stack `stack_number` of `repo` until the tabs of every page
    have been gone for the idle period: what `scr pr --serve-stack` runs,
    and `scr pr --serve-run` for a stacked PR. With `layer`, that layer's
    run is open from the start and is where the browser lands; without,
    the stack page.

    `cfg` gives the server-wide settings. `argv` is the serving process's
    own arguments; each layer's record holds it retargeted at that layer
    (`servers.argv_serving`), so `scr runs restart <layer run>` brings
    the server back with that layer open. `on_ready` runs with the
    landing URL once the server answers.
    """
    signal.signal(signal.SIGTERM, runner.exit_on_sigterm)
    server = StackServer(
        repo=repo,
        stack_number=stack_number,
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
        sys.stderr.write(f"scr pr: stack #{stack_number} listening on {srv.url()}\n")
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
    """`serve_stack` for the stack `run_dir` is a layer of, with that
    layer open.

    Raises:
        ValueError: `run_dir` is not a layer of a stack.
    """
    stack_number = stack_routes.stack_number_of_run(run_dir)
    if stack_number is None:
        raise ValueError(f"{run_dir.slug} is not in a GitHub stack")
    return serve_stack(
        repo=stack_routes.repo_of_run(run_dir),
        stack_number=stack_number,
        runs_root=run_dir.path.parent,
        cfg=config_for(run_dir),
        config_for=config_for,
        argv=argv,
        layer=run_dir,
    )


def serve_stack_foreground(
    *,
    repo: str,
    stack_number: int,
    cfg: ReviewConfig,
    config_for: ConfigFor,
    argv: Sequence[str],
    layer: paths.RunDir | None = None,
) -> int:
    """`scr pr --foreground` on a stacked PR or a stack number: serve the
    stack in this process, stopping any server already holding it,
    whatever its build. Stdout begins with the `viewer:` line, and the
    `run_id:` line when a layer is open.
    """
    runs_root = cfg.runs_root
    record = stack_routes.server_record_path(runs_root, repo, stack_number)
    this = identity.this_build()
    servers.clear_record(record, this=this, program="scr pr", err=sys.stderr, reuse=False, holds="this stack")
    args = [a for a in argv if a != runner.FOREGROUND_FLAG]
    if layer is not None:
        servers.clear_for(layer, this=this, program="scr pr", err=sys.stderr, reuse=False)
        record_argv = runner.serve_argv(args, cfg, layer)
        on_ready: Callable[[str], None] = functools.partial(runner.print_run_id, layer)
    else:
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
    "serve_layer",
    "serve_stack",
    "serve_stack_foreground",
    "stack_argv",
]
