"""The stack routes of a layer run's server (ADR 0010).

A PR run whose `meta.json` carries `stack` gets a `StackService`: read
the stack document beside the stack as it stands now, generate it, and
open a sibling layer's review. The document is shared by every layer
run of the stack (`stack_doc_schema.document_path`), so a document generated
from one layer's viewer is the one every other layer's viewer shows.
"""

from __future__ import annotations

import asyncio
import json
import logging
import pathlib
import sys
import threading
from collections.abc import Callable, Coroutine, Sequence
from typing import Any

from .. import errors, git_ops, paths
from ..augment import stack_doc_schema
from ..fetch import github_stack, materialize_github_pr_run
from . import servers

log = logging.getLogger(__name__)

#: Runs the stack pass over every layer of a stack, bottom to top.
StackGenerator = Callable[
    [github_stack.PrStack, Sequence[github_stack.LayerSource]], Coroutine[Any, Any, stack_doc_schema.StackDocument]
]


class StackError(errors.ScrError):
    """A stack route that cannot answer, with the status that says why."""

    def __init__(self, status: int, message: str, **extra: Any) -> None:
        super().__init__(message)
        self.status = status
        self._extra = extra

    def body(self) -> dict[str, Any]:
        return {"error": str(self), **self._extra}


class StackService:
    """The stack a layer run belongs to, and the operations over it.

    `generate` is None when the review has no LLM backend
    (`--no-augment`); reading and opening layers still work.
    """

    def __init__(
        self,
        *,
        repo: str,
        stack_number: int,
        runs_root: pathlib.Path,
        argv: Sequence[str],
        generate: StackGenerator | None,
    ) -> None:
        self.repo = repo
        self.stack_number = stack_number
        self._runs_root = runs_root
        self._argv = list(argv)
        self._generate = generate
        self._path = stack_doc_schema.document_path(runs_root, repo, stack_number)
        self._slot = threading.Lock()

    @classmethod
    def for_run(
        cls, run_dir: paths.RunDir, *, argv: Sequence[str], generate: StackGenerator | None
    ) -> StackService | None:
        """The service for `run_dir`, or None when its PR is in no stack.

        Raises:
            ValueError: `meta.json` does not name the PR's repo.
        """
        meta = json.loads(run_dir.meta.read_text(encoding="utf-8"))
        stack = meta.get("stack")
        if stack is None:
            return None
        url = str(meta["url"])
        parts = url.split("/")
        if len(parts) < 5 or parts[2] != "github.com":
            raise ValueError(f"meta.json url is not a GitHub PR URL: {url!r}")
        return cls(
            repo=f"{parts[3]}/{parts[4]}",
            stack_number=int(stack["number"]),
            runs_root=run_dir.path.parent,
            argv=argv,
            generate=generate,
        )

    def read(self) -> dict[str, Any]:
        """The stack as it stands on GitHub, and the document if there is
        one, with whether it was written over these layers.

        Raises:
            StackError: 502 when GitHub cannot be asked; 404 when the
                stack is gone.
            stack_doc_schema.StackDocumentCorrupt: The document file is torn.
        """
        stack = self._current()
        return self._payload(stack, stack_doc_schema.load_document(self._path))

    def generate(self) -> dict[str, Any]:
        """Generate the document over the stack as it stands, persist it,
        and answer as `read` does. A document already current for these
        layers is returned without a call.

        Raises:
            StackError: 409 with no LLM backend, or while another
                generation runs (`retry`); 502 when GitHub cannot be
                asked; 404 when the stack is gone.
        """
        if self._generate is None:
            raise StackError(409, "no LLM backend for this review (--no-augment)")
        if not self._slot.acquire(blocking=False):
            raise StackError(409, "the stack document is already being written", retry=True)
        try:
            stack = self._current()
            try:
                existing = stack_doc_schema.load_document(self._path)
            except stack_doc_schema.StackDocumentCorrupt:
                log.warning("stack document is unreadable — regenerating", exc_info=True)
                existing = None
            if existing is not None and existing.key == stack_doc_schema.stack_key(stack):
                return self._payload(stack, existing)
            try:
                sources = github_stack.fetch_layer_sources(self.repo, stack)
            except git_ops.GhError as e:
                raise StackError(502, f"could not fetch the stack's layers: {e}") from e
            doc = asyncio.run(self._generate(stack, sources))
            stack_doc_schema.save_document(self._path, doc)
            return self._payload(stack, doc)
        finally:
            self._slot.release()

    def open_layer(self, pr_number: int) -> dict[str, Any]:
        """Start (or reuse) the review server for layer `pr_number` and
        answer with its viewer URL.

        Raises:
            StackError: 404 when the PR is not in this stack; 502 when
                GitHub cannot be asked; 500 when its server did not start.
        """
        stack = self._current()
        if pr_number not in [layer.number for layer in stack.layers]:
            raise StackError(404, f"#{pr_number} is not in stack #{self.stack_number}")
        try:
            run_dir = materialize_github_pr_run(f"https://github.com/{self.repo}/pull/{pr_number}", self._runs_root)
        except git_ops.GhError as e:
            raise StackError(502, f"could not fetch #{pr_number}: {e}") from e
        url = servers.ensure_server(run_dir, servers.argv_serving(self._argv, run_dir.slug), program="scr pr")
        if url is None:
            raise StackError(500, f"the review server for #{pr_number} did not start; its log is {run_dir.server_log}")
        sys.stderr.flush()
        return {"pr": pr_number, "url": url, "run_id": run_dir.slug}

    def _current(self) -> github_stack.PrStack:
        try:
            stack = github_stack.fetch_stack(self.repo, self.stack_number)
        except git_ops.GhError as e:
            raise StackError(502, f"could not read stack #{self.stack_number}: {e}") from e
        if stack is None:
            raise StackError(404, f"stack #{self.stack_number} no longer exists in {self.repo}")
        return stack

    def _payload(self, stack: github_stack.PrStack, doc: stack_doc_schema.StackDocument | None) -> dict[str, Any]:
        return {
            "number": stack.number,
            "layers": [
                {"number": layer.number, "title": layer.title, "state": layer.state, "url": layer.url}
                for layer in stack.layers
            ],
            "document": None if doc is None else doc.model_dump(mode="json"),
            "stale": doc is not None and doc.key != stack_doc_schema.stack_key(stack),
            "can_generate": self._generate is not None,
        }


__all__ = ["StackError", "StackGenerator", "StackService"]
