"""Review servers as processes (ADR 0009): probing, stopping, spawning
and the reuse rule.

`scr review` and `scr pr` detach a server per run and record it in the
[[run-directory]]'s `server.json`; once servers are background processes
the CLI owns them. This module is what `detach_server` and the `scr runs`
subcommands share: whether a recorded server is running and which build
it is (`probe`), stopping one and waiting for its record to go (`stop`),
spawning one and waiting for its record to appear (`spawn`,
`await_server_info`), and `clear_for` — the reuse rule that decides
whether a recorded server is reused or replaced.

A recorded pid is signalled only once `/health` (or, for a server older
than the health route, `/data.json`) has answered at the recorded
address: a live pid that answers nothing is a reused pid or a wedged
server, and its record is dropped rather than a stranger killed.
"""

from __future__ import annotations

import contextlib
import dataclasses
import json
import os
import pathlib
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Iterable, Sequence
from typing import Any, TextIO

from .. import paths
from . import identity, stream

#: How long `stop` gives a SIGTERM'd server to remove `server.json`
#: before SIGKILL. `serve_review`'s finally runs promptly: the wait is
#: for a blocked `/wait` handler and the socket to close, not for work.
STOP_GRACE = 5.0

#: After SIGKILL, how long to wait for the pid to be gone before
#: removing the record ourselves.
_KILL_GRACE = 2.0

#: How long a health probe waits. Local, so short.
_PROBE_TIMEOUT = 2.0

#: How long `spawn` gives the detached server to bind and write
#: `server.json`. The server starts before augmentation, so this covers
#: interpreter start-up and the SDK import, not an LLM pass.
SERVER_START_TIMEOUT = 60.0

#: The hidden `scr review` / `scr pr` option that turns an invocation
#: into the detached server for an existing run. `detach_server` appends
#: it (with the resolved runs root) to its own argv to spawn the child.
SERVE_RUN_FLAG = "--serve-run"
#: The option that makes `scr pr` a stack's server with no layer open
#: (ADR 0010): `--serve-stack <stack number>`.
SERVE_STACK_FLAG = "--serve-stack"


@dataclasses.dataclass(frozen=True)
class Probe:
    """A recorded server, looked at now: the record, whether its pid is
    alive, and what the server at the recorded address said.

    `health` is `GET /health`'s payload; `{}` when the address answered
    `/data.json` but has no health route (a server older than the build
    identity); None when nothing answered.
    """

    info: stream.ServerInfo
    pid_alive: bool
    health: dict[str, Any] | None

    @property
    def running(self) -> bool:
        """The recorded process is alive and it is the server answering."""
        return self.pid_alive and self.health is not None

    def is_build(self, this: identity.BuildIdentity) -> bool:
        """Whether the record names `this` build. A record without one
        (an older scr) is never this build.
        """
        return self.info.build is not None and self.info.build == this.build


def pid_alive(pid: int) -> bool:
    """Whether a process with `pid` exists. A child of this process that
    has exited is reaped here, so it does not read as alive.
    """
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    try:
        reaped, _ = os.waitpid(pid, os.WNOHANG)
    except ChildProcessError:
        return True
    return reaped != pid


def probe_health(info: stream.ServerInfo, *, timeout: float = _PROBE_TIMEOUT) -> dict[str, Any] | None:
    """Ask the recorded address what it is. The `/health` payload; `{}`
    for a server that answers `/data.json` but not `/health`; None when
    nothing answers.
    """
    try:
        with urllib.request.urlopen(info.url + "/health", timeout=timeout) as r:
            payload = json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        if e.code != 404:
            return None
        return {} if stream.server_alive(info, timeout=timeout) else None
    except (urllib.error.URLError, OSError, ValueError):
        return None
    return payload if isinstance(payload, dict) else None


def probe(info: stream.ServerInfo) -> Probe:
    """Look at a recorded server now."""
    alive = pid_alive(info.pid)
    return Probe(info=info, pid_alive=alive, health=probe_health(info) if alive else None)


def stop(run_dir: paths.RunDir, info: stream.ServerInfo, *, grace: float = STOP_GRACE) -> bool:
    """Stop the server recorded for `run_dir` — see `stop_record`."""
    return stop_record(run_dir.server_json, info, grace=grace)


def stop_record(record: pathlib.Path, info: stream.ServerInfo, *, grace: float = STOP_GRACE) -> bool:
    """Stop the server `record` names: SIGTERM, wait up to `grace`
    seconds for it to remove the record, then SIGKILL and remove the
    record ourselves. A record whose pid is already gone is removed.

    Returns True when a process was stopped, False when none was running.
    """
    if not pid_alive(info.pid):
        record.unlink(missing_ok=True)
        return False
    try:
        os.kill(info.pid, signal.SIGTERM)
    except ProcessLookupError:
        record.unlink(missing_ok=True)
        return False
    if _wait_for(lambda: not record.exists(), timeout=grace):
        _wait_for(lambda: not pid_alive(info.pid), timeout=_KILL_GRACE)
        return True
    with contextlib.suppress(ProcessLookupError):
        os.kill(info.pid, signal.SIGKILL)
    _wait_for(lambda: not pid_alive(info.pid), timeout=_KILL_GRACE)
    record.unlink(missing_ok=True)
    return True


def clear_for(
    run_dir: paths.RunDir, *, this: identity.BuildIdentity, program: str, err: TextIO, reuse: bool = True
) -> stream.ServerInfo | None:
    """The reuse rule for the server holding `run_dir` — see `clear_record`."""
    return clear_record(run_dir.server_json, this=this, program=program, err=err, reuse=reuse, holds="this run")


def clear_record(
    record: pathlib.Path,
    *,
    this: identity.BuildIdentity,
    program: str,
    err: TextIO,
    reuse: bool = True,
    holds: str,
) -> stream.ServerInfo | None:
    """The reuse rule. Look at the server `record` names and either hand
    it back to be reused or clear the way for a new one.

    A record whose server is not running is removed. A running server
    of `this` build is reused (returned). A running server of another
    build — or one older than the build identity — is stopped: a
    server keeps serving the build it started from, so reusing it
    would serve stale code against a new CLI. With `reuse=False` a
    running server of this build is stopped too (`--foreground` takes
    the run over). One line on `err` says what happened, naming what the
    server held as `holds` ("this run", "stack #190"); None means the
    way is clear.
    """
    info = stream.read_record(record)
    if info is None:
        record.unlink(missing_ok=True)
        return None
    seen = probe(info)
    if not seen.running:
        record.unlink(missing_ok=True)
        why = "is gone" if not seen.pid_alive else f"answers nothing at {info.url}"
        err.write(f"{program}: removed a stale {record.name} (pid {info.pid} {why})\n")
        err.flush()
        return None
    if reuse and seen.is_build(this):
        return info
    if not reuse:
        why = f"pid {info.pid} held {holds}"
    else:
        why = f"pid {info.pid} was {describe_build(info)}, this is {this.version} at {this.package}"
    stop_record(record, info)
    err.write(f"{program}: stopped the server holding {holds}: {why}\n")
    err.flush()
    return None


def describe_build(info: stream.ServerInfo) -> str:
    """`<version> at <package>` for a record, or what an older record lacks."""
    if info.version is None or info.package is None:
        return "an scr without a build identity"
    return f"{info.version} at {info.package}"


def spawn(run_dir: paths.RunDir, argv: Sequence[str], *, cwd: str) -> subprocess.Popen:
    """Start a detached review server: this interpreter re-executing
    `argv` (`--serve-run` included) in `cwd`, in its own session, with
    its stdio in `server.log`. Does not wait for it: see
    `await_server_info`.
    """
    return spawn_logging_to(run_dir.server_log, argv, cwd=cwd)


def spawn_logging_to(log_path: pathlib.Path, argv: Sequence[str], *, cwd: str) -> subprocess.Popen:
    """`spawn`, with the child's stdio in `log_path`."""
    child_argv = [sys.executable, "-m", "semantic_code_review.cli", *argv]
    with log_path.open("ab") as log_file:
        return subprocess.Popen(
            child_argv,
            stdin=subprocess.DEVNULL,
            stdout=log_file,
            stderr=log_file,
            cwd=cwd,
            start_new_session=True,
        )


def await_server_info(
    run_dir: paths.RunDir, child: subprocess.Popen, *, timeout: float = SERVER_START_TIMEOUT
) -> stream.ServerInfo | None:
    """Poll for the child's `server.json`; None if the child exits first
    or the timeout passes.
    """
    return await_record(run_dir.server_json, child, timeout=timeout)


def await_record(
    record: pathlib.Path, child: subprocess.Popen, *, timeout: float = SERVER_START_TIMEOUT
) -> stream.ServerInfo | None:
    """Poll for the server record the child writes at `record`; None if
    the child exits first or the timeout passes.
    """
    deadline = time.time() + timeout
    while time.time() < deadline:
        info = stream.read_record(record)
        if info is not None:
            return info
        if child.poll() is not None:
            return None
        time.sleep(0.05)
    return None


# --- scr runs: every server, and bringing one back --------------------------


@dataclasses.dataclass(frozen=True)
class Recorded:
    """A `server.json` found under a runs root, with the run it names."""

    run_dir: paths.RunDir
    info: stream.ServerInfo


def recorded(roots: Iterable[pathlib.Path]) -> list[Recorded]:
    """Every readable `server.json` one level under each root — the
    per-repo runs roots `scr runs ps` walks — oldest start first. A
    record that does not parse is skipped: `ps` reports servers, and a
    torn file names none.
    """
    found: list[Recorded] = []
    for root in roots:
        if not root.is_dir():
            continue
        for run_path in sorted(p for p in root.iterdir() if p.is_dir()):
            run_dir = paths.RunDir(run_path)
            info = stream.read_server_info(run_dir)
            if info is not None:
                found.append(Recorded(run_dir=run_dir, info=info))
    return sorted(found, key=lambda r: r.info.started_at)


class CannotRestart(Exception):
    """The record does not say how to start the server again, or what it
    says no longer resolves.
    """


def restart_argv(run_dir: paths.RunDir, info: stream.ServerInfo) -> tuple[list[str], str]:
    """The `(argv, cwd)` `scr runs restart` re-executes for `run_dir`'s
    recorded server, checked: the record must carry them, the argv's
    `--serve-run` must name this run under this runs root, and the cwd
    must still exist (a server started from a since-deleted worktree
    cannot come back from there).

    Raises:
        CannotRestart: with the reason, for the CLI to print.
    """
    if info.argv is None or info.cwd is None:
        raise CannotRestart(f"the record for {run_dir.slug} predates restart support (no argv); start it again by hand")
    argv = list(info.argv)
    slug = _option_value(argv, SERVE_RUN_FLAG)
    root = _option_value(argv, "--runs-root")
    if slug != run_dir.slug or root is None:
        raise CannotRestart(f"the recorded argv does not serve {run_dir.slug}: {' '.join(argv)}")
    if pathlib.Path(root).resolve() != run_dir.path.parent.resolve():
        raise CannotRestart(f"the recorded argv serves {slug} under {root}, not {run_dir.path.parent}")
    if not run_dir.meta.exists():
        raise CannotRestart(f"{run_dir.path} is no longer a run directory")
    if not pathlib.Path(info.cwd).is_dir():
        raise CannotRestart(f"the server was started from {info.cwd}, which no longer exists")
    return argv, info.cwd


def ensure_server(run_dir: paths.RunDir, child_argv: Sequence[str], *, program: str) -> str | None:
    """The URL of a server for `run_dir` of this build: a live one reused,
    else one spawned detached from `child_argv` (`--serve-run` form) and
    awaited. None when the child exits before it is reachable; its log
    tail is on stderr.
    """
    existing = clear_for(run_dir, this=identity.this_build(), program=program, err=sys.stderr)
    if existing is not None:
        sys.stderr.write(f"{program}: a server already holds this run at {existing.url}\n")
        sys.stderr.flush()
        return existing.url
    child = spawn(run_dir, child_argv, cwd=os.getcwd())
    info = await_server_info(run_dir, child)
    if info is None:
        sys.stderr.write(f"{program}: the review server did not start; its log is {run_dir.server_log}:\n")
        sys.stderr.write(_tail(run_dir.server_log))
        sys.stderr.flush()
        return None
    return info.url


#: How long the invoking process waits for a running server to open a
#: PR or follow its head: it materialises the run (a git fetch) before
#: answering.
_OPEN_PR_TIMEOUT = 300.0


@dataclasses.dataclass(frozen=True)
class PrServed:
    """Where a PR is served, the run its mount holds — an earlier head's
    when the server could not follow the PR to its current one — and
    whether a running server was asked to open it (rather than already
    holding it, or a new server starting with it open).
    """

    url: str
    run_id: str
    opened_on_running: bool


def ensure_pr(
    run_dir: paths.RunDir, pr_number: int, record: pathlib.Path, child_argv: Sequence[str], *, program: str
) -> PrServed | None:
    """Serve PR `pr_number` at `run_dir`'s head on its server of this
    build (ADR 0010) — its stack's, or its own, found by `record`: the
    run's own record reused when that server already has it open; else
    the running server asked to open the PR, and to follow its head
    (ADR 0011) when it holds the PR at another; else a server spawned
    from `child_argv` (`--serve-run` form) with the run open, and
    awaited. A server of another build is stopped first. None when the
    PR could not be served; why is on stderr.
    """
    this = identity.this_build()
    existing = clear_for(run_dir, this=this, program=program, err=sys.stderr)
    if existing is not None:
        sys.stderr.write(f"{program}: a server already has #{pr_number} open at {existing.url}\n")
        sys.stderr.flush()
        return PrServed(url=existing.url, run_id=run_dir.slug, opened_on_running=False)
    running = clear_record(record, this=this, program=program, err=sys.stderr, holds=f"#{pr_number}")
    if running is not None:
        opened = _post(running.url + f"/open/{pr_number}")
        if isinstance(opened, str):
            sys.stderr.write(f"{program}: the server at {running.url} would not open #{pr_number}: {opened}\n")
            sys.stderr.flush()
            return None
        url, run_id = running.url + str(opened["path"]), str(opened["run_id"])
        sys.stderr.write(f"{program}: opened #{pr_number} on the server at {running.url}\n")
        if run_id != run_dir.slug:
            followed = _post(url + "/refresh")
            if isinstance(followed, str) or not followed.get("moved"):
                why = followed if isinstance(followed, str) else "its refresh found the head unmoved"
                sys.stderr.write(f"{program}: the viewer still shows {run_id}: {why}\n")
            else:
                run_id = str(followed["run_id"])
        sys.stderr.flush()
        return PrServed(url=url, run_id=run_id, opened_on_running=True)
    child = spawn(run_dir, child_argv, cwd=os.getcwd())
    info = await_server_info(run_dir, child)
    if info is None:
        sys.stderr.write(f"{program}: the review server did not start; its log is {run_dir.server_log}:\n")
        sys.stderr.write(_tail(run_dir.server_log))
        sys.stderr.flush()
        return None
    return PrServed(url=info.url, run_id=run_dir.slug, opened_on_running=False)


@dataclasses.dataclass(frozen=True)
class StackServed:
    """Where a stack's server answers, and whether it was already
    running (rather than started by this call).
    """

    url: str
    reused: bool


def ensure_stack(record: pathlib.Path, child_argv: Sequence[str], *, program: str) -> StackServed | None:
    """A stack's server of this build, found by `record`: a live one
    reused, else one spawned detached from `child_argv` (`--serve-stack`
    form) with no layer open, and awaited. A stack server of another
    build is stopped first. None when the child exits before it is
    reachable; its log tail is on stderr.
    """
    existing = clear_record(record, this=identity.this_build(), program=program, err=sys.stderr, holds="this stack")
    if existing is not None:
        sys.stderr.write(f"{program}: the stack's server is already running at {existing.url}\n")
        sys.stderr.flush()
        return StackServed(url=existing.url, reused=True)
    log_path = record.with_suffix(".log")
    record.parent.mkdir(parents=True, exist_ok=True)
    child = spawn_logging_to(log_path, child_argv, cwd=os.getcwd())
    info = await_record(record, child)
    if info is None:
        sys.stderr.write(f"{program}: the stack's server did not start; its log is {log_path}:\n")
        sys.stderr.write(_tail(log_path))
        sys.stderr.flush()
        return None
    return StackServed(url=info.url, reused=False)


def _post(url: str) -> dict[str, Any] | str:
    """`POST url` to a running server: its JSON answer, or — as a string
    — why there is none: the server's own refusal, or that it could not
    be reached.
    """
    req = urllib.request.Request(url, data=b"", method="POST")
    try:
        with urllib.request.urlopen(req, timeout=_OPEN_PR_TIMEOUT) as r:
            return dict(json.loads(r.read().decode("utf-8")))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace")
        try:
            return str(json.loads(body)["error"])
        except (ValueError, KeyError, TypeError):
            return f"HTTP {e.code} {body}"
    except (urllib.error.URLError, OSError, ValueError) as e:
        return f"could not reach it: {e}"


def _tail(path: pathlib.Path, lines: int = 20) -> str:
    try:
        return "".join(path.read_text(encoding="utf-8", errors="replace").splitlines(keepends=True)[-lines:])
    except OSError:
        return ""


def argv_serving(argv: Sequence[str], slug: str) -> list[str]:
    """A server's `argv` (`--serve-run` or `--serve-stack` form)
    retargeted at the run `slug` under the same runs root, in
    `--serve-run` form, every other option kept: what a stack's server
    records for each layer it mounts (ADR 0010). The positional PR
    number is left as it was: a `--serve-run` server reads its PR off
    the run's `meta.json`, not its arguments.

    Raises:
        ValueError: `argv` has neither flag.
    """
    out = list(argv)
    at = [i for i, arg in enumerate(out) if arg in (SERVE_RUN_FLAG, SERVE_STACK_FLAG) and i + 1 < len(out)]
    if not at:
        raise ValueError(f"not a {SERVE_RUN_FLAG} or {SERVE_STACK_FLAG} argv: {' '.join(out)}")
    out[at[-1] : at[-1] + 2] = [SERVE_RUN_FLAG, slug]
    return out


def _option_value(argv: Sequence[str], flag: str) -> str | None:
    """The value after the last `flag` in `argv` (`--flag value` form)."""
    value = None
    for i, arg in enumerate(argv):
        if arg == flag and i + 1 < len(argv):
            value = argv[i + 1]
    return value


def _wait_for(predicate: Callable[[], bool], *, timeout: float) -> bool:
    deadline = time.time() + timeout
    while True:
        if predicate():
            return True
        if time.time() >= deadline:
            return False
        time.sleep(0.05)


__all__ = [
    "SERVER_START_TIMEOUT",
    "SERVE_RUN_FLAG",
    "SERVE_STACK_FLAG",
    "STOP_GRACE",
    "CannotRestart",
    "PrServed",
    "Probe",
    "Recorded",
    "StackServed",
    "argv_serving",
    "await_record",
    "await_server_info",
    "clear_for",
    "clear_record",
    "describe_build",
    "ensure_pr",
    "ensure_server",
    "ensure_stack",
    "pid_alive",
    "probe",
    "probe_health",
    "recorded",
    "restart_argv",
    "spawn",
    "spawn_logging_to",
    "stop",
    "stop_record",
]
