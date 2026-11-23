"""The stack section of the overview prompt, from a stacked PR's `meta["stack"]`."""

from __future__ import annotations

from semantic_code_review.augment.overview import format_overview_prompt
from semantic_code_review.augment.schemas import AnnotatedDiff, AnnotatedFile, AnnotatedHunk, ParsedHunk, PRInfo


def _diff() -> AnnotatedDiff:
    hunk = AnnotatedHunk(
        parsed=ParsedHunk(header="@@ -1 +1 @@", body="+a\n-b\n", old_start=1, old_count=1, new_start=1, new_count=1)
    )
    return AnnotatedDiff(
        pr=PRInfo(pr_url="", base_sha="a", head_sha="b"),
        files=[AnnotatedFile(path="a.py", diff_git_line="diff --git a/a.py b/a.py", hunks=[hunk])],
    )


_STACK = {
    "number": 9,
    "position": 2,
    "layers": [
        {"number": 3, "title": "schema", "state": "merged"},
        {"number": 1, "title": "loader", "state": "open"},
        {"number": 5, "title": "judge", "state": "open"},
    ],
}


def test_a_stacked_pr_is_placed_in_its_stack_before_the_diffstat() -> None:
    prompt = format_overview_prompt(_diff(), {"title": "loader", "number": 1, "stack": _STACK})
    assert "This PR is layer 2 of 3 in GitHub stack #9." in prompt
    assert "  1. #3 schema (merged)\n  2. #1 loader (open)  <- this PR\n  3. #5 judge (open)\n" in prompt
    assert prompt.index("# Stack") < prompt.index("# Diffstat")


def test_an_unstacked_pr_has_no_stack_section() -> None:
    assert "# Stack" not in format_overview_prompt(_diff(), {"title": "T", "number": 1})
