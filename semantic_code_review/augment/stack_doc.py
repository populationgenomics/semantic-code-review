"""The stack document (ADR 0010): one account of a GitHub stack.

One model call over every layer's title, description, diffstat and hunk
headers, plus the computed list of files more than one layer touches,
produces Arc / Layers / Revisions. The document is stored once per
stack, outside any run directory, and every layer run of the stack
reads it. It records the layers it was written over; any difference
from the stack as it stands makes it stale wholesale. The document's
shape and persistence are `stack_doc_schema`.
"""

from __future__ import annotations

import pathlib
from collections.abc import Sequence

from pydantic_ai import Agent
from pydantic_ai.models import Model
from pydantic_ai.output import ToolOutput

from ..cache.store import CacheStore
from ..fetch import github_stack
from ..format.parse import parse_raw_diff
from .agents import Client
from .pass_ import PassMeta, run_pass
from .prompts import STACK_GUIDANCE, STACK_ROLE
from .stack_doc_schema import (
    DOCUMENT_FORMAT,
    DocumentLayer,
    DocumentRevision,
    LayerSubmission,
    RevisionSubmission,
    StackDocument,
    StackSubmission,
    stack_key,
)

_STACK = PassMeta(name="stack-document", submit_tool="submit_stack_document")

#: A layer's description is cut here, as the overview cuts a PR body.
_BODY_LIMIT = 4000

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
                summary=entry.summary,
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
        format=DOCUMENT_FORMAT,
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
