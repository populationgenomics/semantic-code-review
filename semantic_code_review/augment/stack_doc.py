"""The stack document (ADR 0010): one account of a GitHub stack.

One model call over every layer's title, description, diffstat and hunk
headers, plus the computed list of files more than one layer touches,
produces Arc / Layers / Revisions. The document is stored once per
stack, outside any run directory, and every layer run of the stack
reads it. It records the layers it was written over; any difference
from the stack as it stands makes it stale wholesale.
"""

from __future__ import annotations

import json
import os
import pathlib
from collections.abc import Sequence
from typing import Literal

from pydantic import BaseModel, Field, ValidationError
from pydantic_ai import Agent
from pydantic_ai.models import Model
from pydantic_ai.output import ToolOutput

from .. import errors
from ..cache.store import CacheStore
from ..fetch import github_stack
from ..format.parse import parse_raw_diff
from .agents import Client
from .pass_ import PassMeta, run_pass
from .prompts import STACK_GUIDANCE, STACK_ROLE

_STACK = PassMeta(name="stack-document", submit_tool="submit_stack_document")

#: A layer's description is cut here, as the overview cuts a PR body.
_BODY_LIMIT = 4000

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


# ---------------------------------------------------------------------------
# The pass
# ---------------------------------------------------------------------------


def multi_layer_files(sources: Sequence[github_stack.LayerSource]) -> dict[str, list[int]]:
    """Each path more than one layer's diff touches, with those layers
    bottom to top. Paths in first-touched order.
    """
    touched: dict[str, list[int]] = {}
    for source in sources:
        for f in parse_raw_diff(source.raw_diff).files:
            touched.setdefault(f.path, []).append(source.layer.number)
    return {path: layers for path, layers in touched.items() if len(layers) > 1}


def format_stack_prompt(
    stack_number: int,
    sources: Sequence[github_stack.LayerSource],
    multi: dict[str, list[int]],
) -> str:
    """The user-message text for the stack pass."""
    parts = [f"# Stack #{stack_number}: {len(sources)} layers, bottom to top"]
    for position, source in enumerate(sources, start=1):
        layer = source.layer
        parts.append(f"\n## Layer {position}: #{layer.number} {layer.title} ({layer.state})")
        parts.append(f"branch: {layer.head_ref} -> {layer.base_ref}")
        body = source.body
        if body:
            if len(body) > _BODY_LIMIT:
                body = body[:_BODY_LIMIT] + "\n... [description truncated] ..."
            parts.append(f"description:\n{body}")
        files = parse_raw_diff(source.raw_diff).files
        parts.append("diffstat and hunk headers:")
        for f in files:
            adds = sum(ln.startswith("+") for h in f.hunks for ln in h.body.splitlines())
            dels = sum(ln.startswith("-") for h in f.hunks for ln in h.body.splitlines())
            parts.append(f"  {f.path}  +{adds} -{dels}")
            parts.extend(f"    {h.header}" for h in f.hunks)
    parts.append("\n# Files more than one layer touches (computed, not your inference)")
    if multi:
        parts.extend(f"  {path}: {', '.join(f'#{n}' for n in layers)}" for path, layers in multi.items())
    else:
        parts.append("  (none)")
    return "\n".join(parts) + "\n"


def build_document(
    submission: StackSubmission,
    *,
    stack: github_stack.PrStack,
    multi: dict[str, list[int]],
) -> StackDocument:
    """Fold a submission onto the stack it was asked about, dropping and
    listing whatever addresses nothing in it.
    """
    dropped: list[str] = []
    position = {layer.number: i for i, layer in enumerate(stack.layers)}
    entries: dict[int, LayerSubmission] = {}
    for entry in submission.layers:
        if entry.number not in position:
            dropped.append(f"layer entry for #{entry.number}, which is not in the stack")
        elif entry.number in entries:
            dropped.append(f"second layer entry for #{entry.number}")
        else:
            entries[entry.number] = entry

    layers: list[DocumentLayer] = []
    for layer in stack.layers:
        entry = entries.get(layer.number)
        if entry is None:
            layers.append(DocumentLayer(number=layer.number, title=layer.title, state=layer.state))
            continue
        builds_on = []
        for n in entry.builds_on:
            if n in position and position[n] < position[layer.number]:
                builds_on.append(n)
            else:
                dropped.append(f"#{layer.number} builds on #{n}, which is not a lower layer")
        layers.append(
            DocumentLayer(
                number=layer.number,
                title=layer.title,
                state=layer.state,
                contribution=entry.contribution,
                builds_on=builds_on,
                weight=entry.weight,
                weight_reason=entry.weight_reason,
            )
        )

    labels: dict[str, RevisionSubmission] = {}
    for revision in submission.revisions:
        if revision.path not in multi:
            dropped.append(f"revision for {revision.path}, which fewer than two layers touch")
        else:
            labels.setdefault(revision.path, revision)
    revisions = [
        DocumentRevision(
            path=path,
            layers=multi_layers,
            relation=labels[path].relation if path in labels else None,
            note=labels[path].note if path in labels else None,
        )
        for path, multi_layers in multi.items()
    ]
    return StackDocument(
        stack_number=stack.number,
        key=stack_key(stack),
        arc=submission.arc,
        layers=layers,
        revisions=revisions,
        dropped=dropped,
    )


def make_stack_agent(model: str | Model, system: str) -> Agent[None, StackSubmission]:
    """Agent for the stack pass. No repo tools: it reads the headers it
    is shown, across layers no single worktree holds.
    """
    return Agent(
        model=model,
        output_type=ToolOutput(StackSubmission, name=_STACK.submit_tool),
        instructions=system,
    )


async def generate_stack_document(
    client: Client,
    *,
    stack: github_stack.PrStack,
    sources: Sequence[github_stack.LayerSource],
    model: str,
    cache: CacheStore | None = None,
    trace_path: pathlib.Path | None = None,
) -> StackDocument:
    """Run the stack pass over `sources` (every layer of `stack`, bottom
    to top) and build the document. Does not persist it.

    The guidance rides the system prompt on SDK backends, where it is
    the cacheable prefix, and stdin on subprocess backends, whose argv
    carries only bounded strings (ADR 0007, Prompt carrier).
    """
    if [s.layer.number for s in sources] != [layer.number for layer in stack.layers]:
        raise ValueError("sources must be the stack's layers, bottom to top")
    multi = multi_layer_files(sources)
    user_text = format_stack_prompt(stack.number, sources, multi)
    if client.is_subprocess_backend:
        system_text = STACK_ROLE
        user_text = f"{STACK_GUIDANCE}\n\n{user_text}"
    else:
        system_text = f"{STACK_ROLE}\n\n{STACK_GUIDANCE}"
    payload = await run_pass(
        _STACK,
        client=client,
        agent=make_stack_agent(client.model, system_text),
        user_content=user_text,
        system=system_text,
        model=model,
        cache_inputs=(user_text,),
        cache=cache,
        trace_path=trace_path,
        cache_request={"system": system_text, "user": user_text},
    )
    assert payload is not None  # `_STACK.swallow_errors` is false
    return build_document(StackSubmission.model_validate(payload), stack=stack, multi=multi)
