"""Placing a comment by the text of its line (ADR 0012)."""

from __future__ import annotations

import pytest

from semantic_code_review.review import placing

OLD = """def load(path):
    data = read(path)
    if not data:
        return None
    return parse(data)


def save(path, value):
    if not value:
        return None
    write(path, value)
""".splitlines()


def _origin(line: int) -> placing.Origin:
    origin = placing.origin_of("run-old", OLD, line)
    assert origin is not None
    return origin


def test_an_origin_keeps_the_line_and_its_neighbours() -> None:
    origin = _origin(5)
    assert (origin.run_id, origin.line, origin.text) == ("run-old", 5, "    return parse(data)")
    assert origin.lines == OLD[1:8] and origin.index == 3
    # Clipped at the top of the file; no origin off its end.
    assert _origin(1).index == 0
    assert placing.origin_of("run-old", OLD, 99) is None and placing.origin_of("run-old", OLD, 0) is None


def test_a_line_that_occurs_once_moves_with_its_text() -> None:
    new = ["import os", "", *OLD[:4], "    log(data)", *OLD[4:]]
    assert placing.place(_origin(5), new) == 8
    # Reindented is the same line.
    assert placing.place(_origin(5), ["        return parse(data)"]) == 1


def test_a_repeated_line_places_by_the_lines_around_it() -> None:
    # `return None` occurs twice; its neighbours say which.
    new = ["# header", *OLD]
    assert placing.place(_origin(4), new) == 5
    assert placing.place(_origin(10), new) == 11
    # With the neighbours changed, neither is the one.
    rewritten = [line.replace("if not", "if   not really") for line in new]
    assert placing.place(_origin(4), rewritten) is None


@pytest.mark.parametrize(
    ("old", "line", "new", "expected"),
    [
        # A brace alone is unique here, but places only by its neighbours.
        (["f(a,", "  b", ")", "g()"], 3, ["f(a,", "  b", ")", "g()"], 3),
        (["f(a,", "  b", ")", "g()"], 3, ["h(", ")", "k()"], None),
        # A line that is gone, and a blank line, have no place.
        (["alpha_beta()", "x"], 1, ["x"], None),
        (["a", "", "b"], 2, ["a", "", "b"], None),
        # A trivial line with nothing around it.
        (["}"], 1, ["}"], None),
    ],
)
def test_lines_that_do_not_identify_themselves(old, line, new, expected) -> None:
    origin = placing.origin_of("r", old, line)
    assert origin is not None
    assert placing.place(origin, new) == expected
