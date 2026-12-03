"""The `scr pr` command: resolve a PR, materialise its run, detach the
review server.

Preflights ``gh``, resolves the PR number (picker or explicit),
materialises the [[run-directory]] and hands it to `runner.detach_server`, which spawns the server as a
detached child and prints the viewer's URL and the run id (ADR 0009).
The child — `scr pr … --serve-run <slug>` — serves with GitHub as the
[[counterpart]]: Sends go into the reviewer's [[pending-review]] and
Submit publishes it, all from the browser. Nothing comes back to this
process: it has returned by then.

A PR in a GitHub stack is served by its stack's server instead
(`stack_server`, ADR 0010): one process for every layer opened, reached
through `servers.ensure_stack_layer`. A stack's own number opens that
server at the stack page with no layer open (`servers.ensure_stack`).

The flow uses plain ``sys.stderr`` / ``sys.stdout`` for I/O so it's
testable without a Typer dependency. ``cli/pr.py`` is the CLI wrapper
that builds a :class:`PrFlowOptions` from command-line args and calls
:func:`run_pr_flow`, or `serve_pr_run` for the child.
"""

from __future__ import annotations

import json
import logging
import pathlib
import sys
import webbrowser
from collections.abc import Callable, Sequence
from dataclasses import dataclass

from .. import paths
from ..fetch import GhFetchError, materialize_github_pr_run, preflight_gh
from ..fetch.github_stack import fetch_stack
from . import pending_review, runner, servers, stack_server
from . import stack as stack_routes
from .config import ReviewConfig
from .github import GhError, list_review_requested_prs, pick_pr_interactive

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class PrFlowOptions:
    """All inputs the PR flow needs: which PR, where its run goes, and
    how to settle the settings every review session shares.
    """

    repo: str
    #: A PR number or a GitHub stack number; None to pick from the PRs
    #: requesting the user's review.
    number: int | None
    runs_root: pathlib.Path
    #: The review settings for the materialised run. A function of the
    #: run because the repo's committed config is read from its base
    #: worktree, which exists only once the run is materialised.
    config_for: Callable[[paths.RunDir], ReviewConfig]
    #: The settings of a stack's server started with no layer open: no
    #: run exists to read a committed config from.
    stack_config: Callable[[], ReviewConfig]


def run_pr_flow(opts: PrFlowOptions, *, argv: Sequence[str], foreground: bool = False) -> int:
    """Resolve the PR, materialise its run, serve it — detached, or with
    `foreground` in this process until the session ends. Returns the
    exit code.

    `argv` is this invocation's own arguments (`sys.argv[1:]`), which the
    child re-executes with `--serve-run` appended; it reads the PR off
    the run's `meta.json`, so a number the picker chose need not be in it.

    Exit codes:
      0 — the server is reachable; stdout ends `viewer: <url>`, `run_id: <slug>`
          (with `foreground`, begins with them, and the session has ended).
          A stack number has no run: stdout is the `viewer:` line alone.
      1 — graceful user-abort: no PR picked.
      2 — error condition: missing ``gh``, fetch failed, or the server
          did not start (its log is printed) or would not open the layer.
    """
    try:
        preflight_gh()
    except GhFetchError as e:
        _err(f"scr pr: {e}")
        return 2

    number = opts.number
    if number is None:
        code, number = _resolve_pr_number(opts.repo)
        if number is None:
            return code or 1
    else:
        try:
            stack = fetch_stack(opts.repo, number)
        except GhError as e:
            _err(f"scr pr: {e}")
            return 2
        if stack is not None:
            return _serve_stack(stack.number, opts, argv=argv, foreground=foreground)

    pr_url = f"https://github.com/{opts.repo}/pull/{number}"
    try:
        run_dir = materialize_github_pr_run(pr_url, opts.runs_root)
    except GhFetchError as e:
        _err(f"scr pr: {e}")
        return 2

    meta = json.loads(run_dir.meta.read_text(encoding="utf-8"))
    if not meta.get("headRefOid"):
        _err("scr pr: meta.json is missing headRefOid; can't anchor review")
        return 2
    # Settled here, in the invoking process, even though a detached server
    # settles its own: a bad committed config then fails this command
    # rather than a child whose log the user has to read.
    cfg = opts.config_for(run_dir)
    if meta.get("stack") is not None:
        return _serve_layer(run_dir, int(meta["number"]), opts, cfg, argv=argv, foreground=foreground)
    if foreground:
        return runner.serve_foreground(
            run_dir,
            cfg,
            argv=argv,
            program="scr pr",
            github=pending_review.for_run(run_dir),
        )
    return runner.detach_server(run_dir, cfg, argv=argv, program="scr pr")


def _serve_layer(
    run_dir: paths.RunDir,
    number: int,
    opts: PrFlowOptions,
    cfg: ReviewConfig,
    *,
    argv: Sequence[str],
    foreground: bool,
) -> int:
    """Serve a stacked PR on its stack's server (ADR 0010)."""
    stack_number = stack_routes.stack_number_of_run(run_dir)
    assert stack_number is not None  # the caller checked meta.json's stack
    if foreground:
        return stack_server.serve_stack_foreground(
            repo=opts.repo, stack_number=stack_number, cfg=cfg, config_for=opts.config_for, argv=argv, layer=run_dir
        )
    record = stack_routes.server_record_path(opts.runs_root, opts.repo, stack_number)
    served = servers.ensure_stack_layer(
        run_dir, number, record, runner.serve_argv(argv, cfg, run_dir), program="scr pr"
    )
    if served is None:
        return 2
    if served.opened_on_running and cfg.open_browser:
        try:
            webbrowser.open(served.url)
        except Exception as e:  # noqa: BLE001
            log.warning("could not open browser: %s", e)
    runner.print_run_id(run_dir, served.url)
    return 0


def _serve_stack(stack_number: int, opts: PrFlowOptions, *, argv: Sequence[str], foreground: bool) -> int:
    """Serve a stack at its own page, with no layer open (ADR 0010)."""
    cfg = opts.stack_config()
    if foreground:
        return stack_server.serve_stack_foreground(
            repo=opts.repo, stack_number=stack_number, cfg=cfg, config_for=opts.config_for, argv=argv
        )
    record = stack_routes.server_record_path(opts.runs_root, opts.repo, stack_number)
    served = servers.ensure_stack(record, stack_server.stack_argv(argv, cfg, stack_number), program="scr pr")
    if served is None:
        return 2
    url = served.url + "/"
    # A server this call started opens the browser itself.
    if served.reused and cfg.open_browser:
        try:
            webbrowser.open(url)
        except Exception as e:  # noqa: BLE001
            log.warning("could not open browser: %s", e)
    stack_server.print_stack_url(url)
    return 0


def serve_pr_stack(stack_number: int, opts: PrFlowOptions, *, argv: Sequence[str]) -> int:
    """The detached server for a stack with no layer open: what `scr pr
    --serve-stack` runs. `argv` is this process's own arguments.
    """
    return stack_server.serve_stack(
        repo=opts.repo,
        stack_number=stack_number,
        runs_root=opts.runs_root,
        cfg=opts.stack_config(),
        config_for=opts.config_for,
        argv=argv,
    )


def serve_pr_run(
    run_dir: paths.RunDir, config_for: Callable[[paths.RunDir], ReviewConfig], *, argv: Sequence[str]
) -> int:
    """The detached server for a PR run: what `scr pr --serve-run` runs.
    GitHub is the counterpart; the pending review is read off the run's
    `meta.json`. `argv` is this process's own arguments, recorded for
    `scr runs restart`. A stacked PR's run starts its stack's server
    (`stack_server.serve_stack`), which reads each layer's settings with
    `config_for`.
    """
    if not run_dir.meta.exists():
        _err(f"scr pr: {run_dir.path} is not a run directory")
        return 2
    if stack_routes.stack_number_of_run(run_dir) is not None:
        return stack_server.serve_layer(run_dir, config_for, argv=argv)
    try:
        sink = pending_review.for_run(run_dir)
    except ValueError as e:
        _err(f"scr pr: {e}")
        return 2
    return runner.serve_run(run_dir, config_for(run_dir), argv=argv, github=sink)


def _resolve_pr_number(repo: str) -> tuple[int | None, int | None]:
    """Pick a PR number when the caller didn't supply one.

    Returns ``(exit_code, number)``: on success ``(None, picked)``; on
    a graceful early exit ``(code, None)`` so the caller can return
    the code.
    """
    try:
        prs = list_review_requested_prs(repo)
    except GhError as e:
        _err(f"scr pr: {e}")
        return 1, None
    if not prs:
        _err(
            f"scr pr: no open PRs in {repo} are requesting your review. "
            "Pass an explicit PR number, or open the list on github.com."
        )
        return 1, None
    if len(prs) == 1:
        _err(f"scr pr: reviewing {repo}#{prs[0].number} — {prs[0].title}")
        return None, prs[0].number
    picked = pick_pr_interactive(f"Open PRs awaiting your review in {repo}", prs)
    if picked is None:
        _err("scr pr: no PR selected")
        return 1, None
    return None, picked


def _err(msg: str) -> None:
    """Write ``msg`` to stderr, appending a newline if missing, then flush."""
    if not msg.endswith("\n"):
        msg = msg + "\n"
    sys.stderr.write(msg)
    sys.stderr.flush()


__all__ = ["PrFlowOptions", "run_pr_flow", "serve_pr_run", "serve_pr_stack"]
