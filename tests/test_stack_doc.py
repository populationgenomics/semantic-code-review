"""augment.stack_doc: the stack document's prompt, validation, persistence and pass (ADR 0010)."""

from __future__ import annotations

import asyncio
import json

import pytest
from pydantic_ai.models.test import TestModel

from semantic_code_review.augment import stack_doc, stack_doc_schema
from semantic_code_review.augment.agents import Client
from semantic_code_review.augment.prompts import STACK_GUIDANCE
from semantic_code_review.fetch import github_stack


def _diff(*paths: str) -> str:
    out = []
    for p in paths:
        out.append(f"diff --git a/{p} b/{p}\n--- a/{p}\n+++ b/{p}\n@@ -1,1 +1,2 @@ def f():\n x\n+y\n")
    return "".join(out)


def _layer(number: int, state: str = "open") -> github_stack.StackLayer:
    return github_stack.StackLayer(
        number=number,
        title=f"layer {number}",
        author="a",
        head_ref=f"h{number}",
        base_ref="b",
        state=state,
        url="",
        head_sha=f"{number:040d}",
    )


@pytest.fixture
def stack() -> github_stack.PrStack:
    return github_stack.PrStack(number=9, layers=[_layer(3, "merged"), _layer(1), _layer(5)])


@pytest.fixture
def sources(stack: github_stack.PrStack) -> list[github_stack.LayerSource]:
    diffs = {3: _diff("a.py", "b.py"), 1: _diff("a.py"), 5: _diff("c.py", "a.py", "b.py")}
    return [github_stack.LayerSource(layer=layer, body="why", raw_diff=diffs[layer.number]) for layer in stack.layers]


def test_multi_layer_files_lists_each_shared_path_with_its_layers(sources) -> None:
    assert stack_doc.multi_layer_files(sources) == {"a.py": [3, 1, 5], "b.py": [3, 5]}


def test_the_prompt_lists_layers_bottom_to_top_with_their_headers(stack, sources) -> None:
    prompt = stack_doc.format_stack_prompt(9, sources, stack_doc.multi_layer_files(sources))
    assert prompt.index("## Layer 1: #3 layer 3 (merged)") < prompt.index("## Layer 3: #5 layer 5 (open)")
    assert "  c.py  +1 -0\n    @@ -1,1 +1,2 @@ def f():" in prompt
    assert "  a.py: #3, #1, #5" in prompt


def test_a_long_description_is_truncated(stack, sources) -> None:
    sources[0] = github_stack.LayerSource(layer=sources[0].layer, body="x" * 5000, raw_diff=sources[0].raw_diff)
    prompt = stack_doc.format_stack_prompt(9, sources, {})
    assert "[description truncated]" in prompt
    assert "x" * 4001 not in prompt


def _submission(**overrides) -> stack_doc_schema.StackSubmission:
    base = {
        "arc": "builds a judge",
        "layers": [
            {
                "number": 3,
                "summary": "schema in a line",
                "contribution": "schema",
                "weight": "core",
                "weight_reason": "r",
            },
            {
                "number": 1,
                "summary": "loader in a line",
                "contribution": "loader",
                "builds_on": [3],
                "weight": "supporting",
                "weight_reason": "r",
            },
            {
                "number": 5,
                "summary": "judge in a line",
                "contribution": "judge",
                "builds_on": [1, 3],
                "weight": "core",
                "weight_reason": "r",
            },
        ],
        "revisions": [{"path": "a.py", "relation": "replaces", "note": "n"}],
    }
    base.update(overrides)
    return stack_doc_schema.StackSubmission.model_validate(base)


def test_build_document_keeps_stack_order_and_labels_computed_revisions(stack, sources) -> None:
    doc = stack_doc.build_document(_submission(), stack=stack, multi=stack_doc.multi_layer_files(sources))
    assert [layer.number for layer in doc.layers] == [3, 1, 5]
    assert doc.layers[2].builds_on == [1, 3]
    assert doc.layers[0].summary == "schema in a line"
    assert [(r.path, r.layers, r.relation) for r in doc.revisions] == [
        ("a.py", [3, 1, 5], "replaces"),
        ("b.py", [3, 5], None),
    ]
    assert [k.head_sha for k in doc.key] == [f"{n:040d}" for n in (3, 1, 5)]
    assert doc.dropped == []


def test_build_document_drops_and_lists_what_addresses_nothing(stack, sources) -> None:
    submission = _submission(
        layers=[
            {
                "number": 3,
                "summary": "s in a line",
                "contribution": "s",
                "builds_on": [5],
                "weight": "core",
                "weight_reason": "r",
            },
            {"number": 42, "summary": "? in a line", "contribution": "?", "weight": "core", "weight_reason": "r"},
        ],
        revisions=[{"path": "c.py", "relation": "extends", "note": "n"}],
    )
    doc = stack_doc.build_document(submission, stack=stack, multi=stack_doc.multi_layer_files(sources))
    assert doc.layers[0].builds_on == []
    assert doc.layers[1].contribution is None  # #1 got no entry; it is still listed
    assert len(doc.dropped) == 3
    assert any("#42" in d for d in doc.dropped)
    assert any("c.py" in d for d in doc.dropped)


def test_the_document_round_trips_and_a_torn_file_is_loud(tmp_path, stack, sources) -> None:
    path = stack_doc_schema.document_path(tmp_path, "o/r", 9)
    assert path == tmp_path / "stacks" / "o-r-stack9.json"
    assert stack_doc_schema.load_document(path) is None
    doc = stack_doc.build_document(_submission(), stack=stack, multi={})
    stack_doc_schema.save_document(path, doc)
    assert stack_doc_schema.load_document(path) == doc
    path.write_text("{", encoding="utf-8")
    with pytest.raises(stack_doc_schema.StackDocumentCorrupt):
        stack_doc_schema.load_document(path)


def test_a_document_of_another_format_reads_as_none(tmp_path, stack) -> None:
    path = stack_doc_schema.document_path(tmp_path, "o/r", 9)
    old = stack_doc.build_document(_submission(), stack=stack, multi={}).model_dump(mode="json")
    del old["format"]
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps(old), encoding="utf-8")
    assert stack_doc_schema.load_document(path) is None


@pytest.mark.parametrize("subprocess_backend", [False, True])
def test_generate_runs_one_pass_and_carries_guidance_per_backend(stack, sources, subprocess_backend) -> None:
    args = _submission().model_dump()
    model = TestModel(custom_output_args=args)
    client = Client(model=model, is_subprocess_backend=subprocess_backend)
    doc = asyncio.run(stack_doc.generate_stack_document(client, stack=stack, sources=sources, model="m"))
    assert doc.arc == "builds a judge"
    assert [layer.weight for layer in doc.layers] == ["core", "supporting", "core"]


def test_generate_refuses_sources_that_are_not_the_stack(stack, sources) -> None:
    client = Client(model=TestModel())
    with pytest.raises(ValueError, match="bottom to top"):
        asyncio.run(stack_doc.generate_stack_document(client, stack=stack, sources=list(reversed(sources)), model="m"))


def test_guidance_names_every_submitted_field() -> None:
    for field in ("`arc`", "`layers`", "`builds_on`", "`weight`", "`weight_reason`", "`revisions`", "`relation`"):
        assert field in STACK_GUIDANCE
