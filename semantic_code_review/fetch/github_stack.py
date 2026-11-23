"""GitHub stacked PRs: a chain of PRs, each based on the head of the one
below it, so each diffs against its parent layer (https://gh.io/stacks).

`scr pr` resolves a stack number to one of its layers, and records a
stacked PR's place in its stack on the run's `meta.json` (`stack_meta`)
so the augment passes can read the layer in context. Stacks are a REST
surface only (`repos/{repo}/stacks`); stack and PR numbers share no
values.
"""

from __future__ import annotations

import concurrent.futures
import json
from dataclasses import dataclass
from typing import Any

from .. import git_ops


@dataclass(frozen=True)
class StackLayer:
    """One PR of a stack."""

    number: int
    title: str
    author: str
    head_ref: str
    base_ref: str
    #: `open`, `closed`, or `merged`.
    state: str
    url: str
    head_sha: str


@dataclass(frozen=True)
class PrStack:
    number: int
    #: Bottom (based on the trunk) to top.
    layers: list[StackLayer]

    def open_layers(self) -> list[StackLayer]:
        return [layer for layer in self.layers if layer.state == "open"]


def fetch_stack(repo: str, number: int) -> PrStack | None:
    """The stack `number` in `repo`, or None if GitHub has no such stack.

    Raises:
        git_ops.GhError: The lookup failed other than with a 404.
    """
    rc, stdout, stderr = git_ops.gh_capture("api", f"repos/{repo}/stacks/{number}")
    if rc != 0:
        if "(HTTP 404)" in stderr:
            return None
        raise git_ops.GhError(f"`gh api repos/{repo}/stacks/{number}` failed: {stderr.strip() or stdout.strip()}")
    raw = json.loads(stdout)
    return PrStack(number=int(raw["number"]), layers=[_layer_from_json(item) for item in raw["pull_requests"]])


def fetch_stack_of_pr(repo: str, pr_number: int) -> PrStack | None:
    """The stack holding PR `pr_number`, or None if it is in no stack.

    Raises:
        git_ops.GhError: Either lookup failed, or GitHub reports the PR
            in more than one stack.
    """
    endpoint = f"repos/{repo}/stacks?pull_request={pr_number}"
    rc, stdout, stderr = git_ops.gh_capture("api", endpoint)
    if rc != 0:
        raise git_ops.GhError(f"`gh api {endpoint}` failed: {stderr.strip() or stdout.strip()}")
    # This listing carries each PR's number and state but not its title,
    # so the stack is fetched again in full.
    found = json.loads(stdout)
    if not found:
        return None
    if len(found) > 1:
        raise git_ops.GhError(f"{repo}#{pr_number} is in {len(found)} stacks: {[s['number'] for s in found]}")
    number = int(found[0]["number"])
    stack = fetch_stack(repo, number)
    if stack is None:
        raise git_ops.GhError(f"stack #{number} of {repo}#{pr_number} vanished between two lookups")
    return stack


def stack_meta(stack: PrStack, pr_number: int) -> dict[str, Any]:
    """The `stack` entry of a stacked PR's `meta.json`.

    `position` is 1-based from the bottom; `layers` run bottom to top.
    """
    numbers = [layer.number for layer in stack.layers]
    if pr_number not in numbers:
        raise ValueError(f"PR #{pr_number} is not in stack #{stack.number} ({numbers})")
    return {
        "number": stack.number,
        "position": numbers.index(pr_number) + 1,
        "layers": [{"number": layer.number, "title": layer.title, "state": layer.state} for layer in stack.layers],
    }


def _layer_from_json(item: dict[str, Any]) -> StackLayer:
    user = item.get("user") or {}
    # REST reports a merged PR as `closed` with `merged_at` set.
    state = "merged" if item.get("merged_at") else str(item["state"])
    return StackLayer(
        number=int(item["number"]),
        title=str(item["title"]),
        author=str(user.get("login") or ""),
        head_ref=str(item["head"]["ref"]),
        base_ref=str(item["base"]["ref"]),
        state=state,
        url=str(item["html_url"]),
        head_sha=str(item["head"]["sha"]),
    )


@dataclass(frozen=True)
class LayerSource:
    """What the stack document reads of one layer: its description and
    its diff against the layer below.
    """

    layer: StackLayer
    body: str
    raw_diff: str


#: Concurrent `gh` calls when fetching every layer of a stack.
_FETCH_WORKERS = 8


def fetch_layer_sources(repo: str, stack: PrStack) -> list[LayerSource]:
    """Every layer's body and diff, bottom to top.

    Raises:
        git_ops.GhError: Any layer's fetch failed.
    """
    with concurrent.futures.ThreadPoolExecutor(max_workers=_FETCH_WORKERS) as pool:
        return list(pool.map(lambda layer: _layer_source(repo, layer), stack.layers))


def _layer_source(repo: str, layer: StackLayer) -> LayerSource:
    body = git_ops.gh("pr", "view", str(layer.number), "--repo", repo, "--json", "body", "--jq", ".body")
    raw_diff = git_ops.gh("pr", "diff", str(layer.number), "--repo", repo)
    return LayerSource(layer=layer, body=body.strip(), raw_diff=raw_diff)


__all__ = [
    "LayerSource",
    "PrStack",
    "StackLayer",
    "fetch_layer_sources",
    "fetch_stack",
    "fetch_stack_of_pr",
    "stack_meta",
]
