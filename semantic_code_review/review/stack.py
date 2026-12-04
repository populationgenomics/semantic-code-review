"""The stack routes of a stack's server (ADR 0010).

A stack's server serves every layer the reviewer opens, each a session
mounted at `/pr/<n>`. `StackService` is what its root routes call: read
the stack document beside the stack as it stands now, generate it, list
the layers with how far each has been reviewed, and open a layer — which
materialises its run and hands it to the server to mount
(`LayerHost.open_run`). The server starts a generation when it starts
(`start_generation`), so the document is there, or on its way, for the
first page.

The document is `stack_doc_schema.document_path`, outside any run
directory, so every layer reads the same one.
"""

from __future__ import annotations

import asyncio
import json
import logging
import pathlib
import threading
from collections.abc import Callable, Coroutine, Sequence
from typing import Any, Literal, Protocol

from .. import errors, git_ops, paths
from ..augment import stack_doc_schema
from ..fetch import github_stack, materialize_github_pr_run

log = logging.getLogger(__name__)

#: Runs the stack pass over every layer of a stack, bottom to top.
StackGenerator = Callable[
    [github_stack.PrStack, Sequence[github_stack.LayerSource]], Coroutine[Any, Any, stack_doc_schema.StackDocument]
]

#: How far a layer has been reviewed: an augmented run at its current
#: head (`reviewed`), augmenting on this server now (`processing`),
#: mounted without augmentation (`open`), an augmented run only at a head
#: it has since moved from (`reviewed-earlier`), or none of these.
LayerStatus = Literal["reviewed", "processing", "open", "reviewed-earlier", "not-opened"]


class LayerHost(Protocol):
    """What the server process provides the stack routes: mounting a
    layer's run and saying what it holds.
    """

    def open_run(self, run_dir: paths.RunDir) -> str:
        """Mount `run_dir`'s session (if not mounted) and start its
        augmentation; return its mount prefix.
        """
        ...

    def replace_run(self, run_dir: paths.RunDir) -> str:
        """Mount `run_dir`'s session in place of the one its layer is
        mounted as, start its augmentation, and send the old session's
        tabs to it; return the mount prefix.
        """
        ...

    def mounted(self, pr_number: int) -> str | None:
        """The mount prefix of layer `pr_number`, if it is mounted."""
        ...

    def processing(self, pr_number: int) -> bool:
        """Whether layer `pr_number` is augmenting on this server now."""
        ...


class StackError(errors.ScrError):
    """A stack route that cannot answer, with the status that says why."""

    def __init__(self, status: int, message: str, **extra: Any) -> None:
        super().__init__(message)
        self.status = status
        self._extra = extra

    def body(self) -> dict[str, Any]:
        return {"error": str(self), **self._extra}


def mount_prefix(pr_number: int) -> str:
    """Where a stack's server mounts layer `pr_number`."""
    return f"/pr/{pr_number}"


def server_record_path(runs_root: pathlib.Path, repo: str, stack_number: int) -> pathlib.Path:
    """The stack server's record, beside the stack document."""
    doc = stack_doc_schema.document_path(runs_root, repo, stack_number)
    return doc.with_name(doc.stem + ".server.json")


def repo_of_run(run_dir: paths.RunDir) -> str:
    """`owner/name` of a PR run, from its `meta.json` URL.

    Raises:
        ValueError: `meta.json` does not name a GitHub PR.
    """
    url = str(json.loads(run_dir.meta.read_text(encoding="utf-8"))["url"])
    parts = url.split("/")
    if len(parts) < 5 or parts[2] != "github.com":
        raise ValueError(f"meta.json url is not a GitHub PR URL: {url!r}")
    return f"{parts[3]}/{parts[4]}"


def stack_number_of_run(run_dir: paths.RunDir) -> int | None:
    """The stack a PR run's `meta.json` places it in, or None."""
    stack = json.loads(run_dir.meta.read_text(encoding="utf-8")).get("stack")
    return None if stack is None else int(stack["number"])


class StackService:
    """The stack a server serves, and the operations over it.

    `generate` is None when the review has no LLM backend
    (`--no-augment`); reading and opening layers still work.
    """

    def __init__(
        self,
        *,
        repo: str,
        stack_number: int,
        runs_root: pathlib.Path,
        host: LayerHost,
        generate: StackGenerator | None,
    ) -> None:
        self.repo = repo
        self.stack_number = stack_number
        self._runs_root = runs_root
        self._host = host
        self._generate = generate
        self._path = stack_doc_schema.document_path(runs_root, repo, stack_number)
        self._slot = threading.Lock()
        # Whether a generation holds `_slot`, and why the last one failed.
        self._generating = False
        self._error: str | None = None
        # Opening materialises a run; one at a time, so two presses on the
        # same layer mount it once.
        self._opening = threading.Lock()

    def read(self) -> dict[str, Any]:
        """The stack as it stands on GitHub, each layer's review status,
        and the document if there is one, with whether it was written
        over these layers.

        Raises:
            StackError: 502 when GitHub cannot be asked; 404 when the
                stack is gone.
            stack_doc_schema.StackDocumentCorrupt: The document file is torn.
        """
        stack = self._current()
        return self._payload(stack, stack_doc_schema.load_document(self._path))

    def refresh(self, done: Callable[[], None]) -> dict[str, Any]:
        """Re-read the stack and, when its document is missing or was
        written over other layers, start writing it (`start_generation`,
        with `done`). No layer is re-reviewed. Answers as `read` does,
        plus `changed`: whether the document no longer matches the
        stack.

        Raises:
            StackError: 409 while a generation runs (`retry`); 502 when
                GitHub cannot be asked; 404 when the stack is gone.
        """
        stack = self._current()
        try:
            doc = stack_doc_schema.load_document(self._path)
        except stack_doc_schema.StackDocumentCorrupt:
            log.warning("stack document is unreadable — it will be rewritten", exc_info=True)
            doc = None
        changed = doc is None or doc.key != stack_doc_schema.stack_key(stack)
        if changed and self._generate is not None:
            self.start_generation(done)
        return {**self._payload(stack, doc), "changed": changed}

    def start_generation(self, done: Callable[[], None]) -> None:
        """Write the document over the stack as it stands, on a thread,
        and call `done` when that ends either way. A document already
        current for these layers is kept without a call. The slot is taken before this returns, so a
        page loaded at once reads `generating`. A failure is logged and
        kept for `read` to report.

        Raises:
            StackError: 409 with no LLM backend, or while another
                generation runs (`retry`).
        """
        self._take_slot()

        def run() -> None:
            try:
                self._generate_and_release()
            except Exception:
                log.exception("the stack document could not be written")
            done()

        threading.Thread(target=run, name="stack-document", daemon=True).start()

    def _take_slot(self) -> None:
        if self._generate is None:
            raise StackError(409, "no LLM backend for this review (--no-augment)")
        if not self._slot.acquire(blocking=False):
            raise StackError(409, "the stack document is already being written", retry=True)
        self._generating = True
        self._error = None

    def _generate_and_release(self) -> dict[str, Any]:
        """Write the document, holding the slot `_take_slot` took.

        Raises:
            StackError: 502 when GitHub cannot be asked; 404 when the
                stack is gone.
        """
        assert self._generate is not None
        try:
            stack = self._current()
            try:
                existing = stack_doc_schema.load_document(self._path)
            except stack_doc_schema.StackDocumentCorrupt:
                log.warning("stack document is unreadable — regenerating", exc_info=True)
                existing = None
            if existing is None or existing.key != stack_doc_schema.stack_key(stack):
                try:
                    sources = github_stack.fetch_layer_sources(self.repo, stack)
                except git_ops.GhError as e:
                    raise StackError(502, f"could not fetch the stack's layers: {e}") from e
                existing = asyncio.run(self._generate(stack, sources))
                stack_doc_schema.save_document(self._path, existing)
            self._generating = False
            return self._payload(stack, existing)
        except Exception as e:
            self._error = str(e)
            raise
        finally:
            self._generating = False
            self._slot.release()

    def open_layer(self, pr_number: int) -> dict[str, Any]:
        """Mount layer `pr_number` on this server — materialising its run
        and starting its augmentation if it is not mounted — and answer
        with its mount path.

        Raises:
            StackError: 404 when the PR is not in this stack; 502 when
                GitHub cannot be asked.
        """
        with self._opening:
            prefix = self._host.mounted(pr_number)
            if prefix is None:
                stack = self._current()
                if pr_number not in [layer.number for layer in stack.layers]:
                    raise StackError(404, f"#{pr_number} is not in stack #{self.stack_number}")
                try:
                    run_dir = materialize_github_pr_run(
                        f"https://github.com/{self.repo}/pull/{pr_number}", self._runs_root
                    )
                except git_ops.GhError as e:
                    raise StackError(502, f"could not fetch #{pr_number}: {e}") from e
                prefix = self._host.open_run(run_dir)
        return {"pr": pr_number, "path": prefix}

    def reopen_layer(self, pr_number: int) -> str:
        """Mount layer `pr_number`'s run at its current head in place of
        the session it is mounted as (a refresh that found the head
        moved, ADR 0011); return the new run's id.

        Raises:
            StackError: 409 when the layer is not mounted; 502 when
                GitHub cannot be asked.
        """
        with self._opening:
            if self._host.mounted(pr_number) is None:
                raise StackError(409, f"#{pr_number} is not open on this server")
            try:
                run_dir = materialize_github_pr_run(f"https://github.com/{self.repo}/pull/{pr_number}", self._runs_root)
            except git_ops.GhError as e:
                raise StackError(502, f"could not fetch #{pr_number}: {e}") from e
            self._host.replace_run(run_dir)
        return run_dir.slug

    def _current(self) -> github_stack.PrStack:
        try:
            stack = github_stack.fetch_stack(self.repo, self.stack_number)
        except git_ops.GhError as e:
            raise StackError(502, f"could not read stack #{self.stack_number}: {e}") from e
        if stack is None:
            raise StackError(404, f"stack #{self.stack_number} no longer exists in {self.repo}")
        return stack

    def _status(self, layer: github_stack.StackLayer) -> LayerStatus:
        if self._host.processing(layer.number):
            return "processing"
        on_disk = _reviewed_on_disk(self._runs_root, self.repo, layer)
        if on_disk == "current":
            return "reviewed"
        if self._host.mounted(layer.number) is not None:
            return "open"
        return "not-opened" if on_disk is None else "reviewed-earlier"

    def _payload(self, stack: github_stack.PrStack, doc: stack_doc_schema.StackDocument | None) -> dict[str, Any]:
        summaries = {} if doc is None else {entry.number: entry.summary for entry in doc.layers}
        return {
            "number": stack.number,
            "repo": self.repo,
            "layers": [
                {
                    "number": layer.number,
                    "title": layer.title,
                    "state": layer.state,
                    "url": layer.url,
                    "summary": summaries.get(layer.number),
                    "status": self._status(layer),
                    "path": mount_prefix(layer.number),
                }
                for layer in stack.layers
            ],
            "document": None if doc is None else doc.model_dump(mode="json"),
            "stale": doc is not None and doc.key != stack_doc_schema.stack_key(stack),
            "can_generate": self._generate is not None,
            "generating": self._generating,
            "error": self._error,
        }


def _reviewed_on_disk(
    runs_root: pathlib.Path, repo: str, layer: github_stack.StackLayer
) -> Literal["current", "earlier"] | None:
    """Whether a run of `layer` has its augmentation sidecar: at the
    layer's current head, only at another head, or not at all. Run
    directories are `<owner>-<name>-pr<n>-<hash>`.
    """
    owner, name = repo.split("/", 1)
    found: Literal["earlier"] | None = None
    for path in runs_root.glob(f"{owner}-{name}-pr{layer.number}-*"):
        run_dir = paths.RunDir(path)
        if not run_dir.sidecar.exists():
            continue
        try:
            meta = json.loads(run_dir.meta.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            log.warning("unreadable meta.json in %s", path, exc_info=True)
            continue
        if meta.get("headRefOid") == layer.head_sha:
            return "current"
        found = "earlier"
    return found


__all__ = [
    "LayerHost",
    "LayerStatus",
    "StackError",
    "StackGenerator",
    "StackService",
    "mount_prefix",
    "repo_of_run",
    "server_record_path",
    "stack_number_of_run",
]
