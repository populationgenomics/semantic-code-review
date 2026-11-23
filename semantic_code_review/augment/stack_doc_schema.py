"""The stack document's shape and persistence (ADR 0010).

Pydantic only, so the review server can read and serve a document
without importing the pass (`stack_doc`) and pydantic-ai with it.
"""

from __future__ import annotations

import json
import os
import pathlib
from typing import Literal

from pydantic import BaseModel, Field, ValidationError

from .. import errors
from ..fetch import github_stack

Weight = Literal["core", "supporting", "mechanical"]
Relation = Literal["extends", "replaces"]


# ---------------------------------------------------------------------------
# What the model submits
# ---------------------------------------------------------------------------


class LayerSubmission(BaseModel):
    number: int = Field(description="The layer's PR number.")
    contribution: str = Field(description="What this layer adds or changes, in one to three sentences.")
    builds_on: list[int] = Field(
        default_factory=list, description="PR numbers of lower layers whose work this one directly uses or modifies."
    )
    weight: Weight
    weight_reason: str = Field(description="One sentence on why this weight.")


class RevisionSubmission(BaseModel):
    path: str = Field(description="A path from the computed multi-layer list.")
    relation: Relation
    note: str = Field(description="One sentence on what changes across the layers.")


class StackSubmission(BaseModel):
    arc: str = Field(description="What the stack builds end to end, as markdown.")
    layers: list[LayerSubmission]
    revisions: list[RevisionSubmission] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# The persisted document
# ---------------------------------------------------------------------------


class LayerKey(BaseModel):
    """One layer as the document was written over it."""

    number: int
    head_sha: str
    state: str


class DocumentLayer(BaseModel):
    """A layer of the stack and what the document says of it. The entry
    fields are None for a layer the model gave no entry.
    """

    number: int
    title: str
    state: str
    contribution: str | None = None
    builds_on: list[int] = Field(default_factory=list)
    weight: Weight | None = None
    weight_reason: str | None = None


class DocumentRevision(BaseModel):
    """A file more than one layer touches. `layers` is computed; the
    label fields are None for a file the model did not label.
    """

    path: str
    layers: list[int]
    relation: Relation | None = None
    note: str | None = None


class StackDocument(BaseModel):
    stack_number: int
    #: Bottom to top. The identity a stack must still match for this
    #: document to describe it.
    key: list[LayerKey]
    arc: str
    layers: list[DocumentLayer]
    revisions: list[DocumentRevision]
    #: What the model submitted that addresses nothing in the stack: an
    #: unknown layer, a `builds_on` that is not lower, a path no two
    #: layers touch. Dropped, and listed so the reader sees the count.
    dropped: list[str] = Field(default_factory=list)


class StackDocumentCorrupt(errors.ScrError):
    """The stack document file exists but is not a readable document."""


def stack_key(stack: github_stack.PrStack) -> list[LayerKey]:
    return [LayerKey(number=layer.number, head_sha=layer.head_sha, state=layer.state) for layer in stack.layers]


def document_path(runs_root: pathlib.Path, repo: str, stack_number: int) -> pathlib.Path:
    """Where the document for stack `stack_number` of `repo` lives.

    Under the runs root beside the layer runs, which share it; a
    directory without `server.json` is not taken for a run.
    """
    owner, name = repo.split("/", 1)
    return runs_root / "stacks" / f"{owner}-{name}-stack{stack_number}.json"


def load_document(path: pathlib.Path) -> StackDocument | None:
    """The document at `path`, or None when there is none.

    Raises:
        StackDocumentCorrupt: The file exists but does not parse.
    """
    if not path.exists():
        return None
    try:
        return StackDocument.model_validate_json(path.read_text(encoding="utf-8"))
    except (OSError, ValidationError) as e:
        raise StackDocumentCorrupt(f"{path} is not a readable stack document: {e}") from e


def save_document(path: pathlib.Path, doc: StackDocument) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(doc.model_dump(mode="json"), indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)


__all__ = [
    "DocumentLayer",
    "DocumentRevision",
    "LayerKey",
    "LayerSubmission",
    "Relation",
    "RevisionSubmission",
    "StackDocument",
    "StackDocumentCorrupt",
    "StackSubmission",
    "Weight",
    "document_path",
    "load_document",
    "save_document",
    "stack_key",
]
