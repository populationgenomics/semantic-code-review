// A stack's pages (ADR 0010): the rail every page carries, the stack
// page's document, a layer's own slice of it, and moving between pages
// of the one server.

import { describe, test, expect, beforeEach, vi } from "vitest";
import { Prefs } from "../../semantic_code_review/viewer/assets/prefs";
import { Stack } from "../../semantic_code_review/viewer/assets/stack";

function layer(number: number, title: string, state: string, status: StackLayerStatus, summary: string | null): StackLayer {
  return { number, title, state, url: "", summary, status, path: `/pr/${number}` };
}

function payload(overrides: Partial<StackPayload> = {}): StackPayload {
  return {
    number: 9,
    repo: "o/r",
    layers: [
      layer(1, "schema", "merged", "reviewed", "Defines the case schema"),
      layer(2, "loader", "open", "processing", "Loads cases from disk"),
      layer(3, "judge", "open", "not-opened", null),
      layer(4, "cli", "open", "reviewed-earlier", "Wraps it in a command"),
    ],
    document: {
      stack_number: 9,
      arc: "Builds a **judge**.",
      layers: [
        { number: 1, title: "schema", state: "merged", summary: "Defines the case schema", contribution: "The schema.", builds_on: [], weight: "core", weight_reason: "everything reads it" },
        { number: 2, title: "loader", state: "open", summary: "Loads cases from disk", contribution: "Loads it.", builds_on: [1], weight: "mechanical", weight_reason: "plumbing" },
        { number: 3, title: "judge", state: "open", summary: null, contribution: null, builds_on: [], weight: null, weight_reason: null },
        { number: 4, title: "cli", state: "open", summary: "Wraps it in a command", contribution: "The CLI.", builds_on: [2], weight: "supporting", weight_reason: "thin" },
      ],
      revisions: [
        { path: "a.py", layers: [1, 2, 4], relation: "replaces", note: "rewritten" },
        { path: "b.py", layers: [1, 3], relation: "extends", note: null },
      ],
      dropped: ["layer entry for #42"],
    },
    stale: false,
    can_generate: true,
    generating: false,
    error: null,
    ...overrides,
  };
}

function respond(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** Answer `GET /stack` (and `/prefs`) with `body`; record every call. */
function serve(body: StackPayload, post?: (url: string) => Response): string[] {
  const calls: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (url === "/prefs") return respond({});
    calls.push(`${method} ${url}`);
    return method === "POST" && post ? post(url) : respond(body);
  }) as typeof fetch);
  return calls;
}

/** The rail's `selector` elements in stack order, bottom layer first:
 *  the rail draws the top of the stack first. */
function railOf<T extends Element = HTMLElement>(selector: string): T[] {
  return [...rail().querySelectorAll<T>(selector)].reverse();
}

let changes = 0;
let navigated: string[] = [];

async function start(pr: number | null): Promise<void> {
  Stack.init(pr, { onChange: () => { changes += 1; }, navigate: (path) => navigated.push(path) });
  Stack.mountRail(document.querySelector(".layout")!);
  await Stack.load();
}

beforeEach(async () => {
  vi.restoreAllMocks();
  changes = 0;
  navigated = [];
  sessionStorage.clear();
  document.body.innerHTML = '<div class="layout"><aside id="group-sidebar"></aside><main id="app"></main></div>';
  serve(payload());
  await Prefs.load("");
});

function rail(): HTMLElement {
  return document.querySelector(".stack-rail") as HTMLElement;
}

function beads(): string[] {
  return railOf(".stack-bead").map((b) => b.className.replace("stack-bead ", ""));
}

describe("the rail", () => {
  test("is the layout's first cell, with its divider, closed by default", async () => {
    await start(2);
    const layout = document.querySelector(".layout")!;
    expect(layout.firstElementChild).toBe(rail());
    expect(rail().nextElementSibling?.classList.contains("layout-divider-rail")).toBe(true);
    expect(rail().classList.contains("open")).toBe(false);
    expect(rail().querySelector(".stack-rail-summary")).toBeNull();
  });

  test("a bead's fill is the review status, its shape the PR's state, its size the weight", async () => {
    await start(2);
    expect(beads()).toEqual([
      "stack-bead-solid stack-bead-square stack-bead-w-core",
      "stack-bead-ring stack-bead-round stack-bead-w-mechanical",
      "stack-bead-hollow stack-bead-round stack-bead-w-none",
      "stack-bead-half stack-bead-round stack-bead-w-supporting",
    ]);
  });

  test("every bead's name says in words what it encodes", async () => {
    await start(2);
    const names = railOf(".stack-rail-pick").map((b) => b.getAttribute("aria-label"));
    expect(names[0]).toBe("1. #1 schema\nreviewed · merged · core weight\nDefines the case schema");
    expect(names[1]).toBe("2. #2 loader\nthis PR, processing · mechanical weight\nLoads cases from disk");
    expect(names[2]).toBe("3. #3 judge\nnot opened");
    expect(names[3]).toContain("reviewed at an earlier head");
  });

  test("draws the top of the stack first, so the stack grows upward", async () => {
    await start(2);
    const drawn = [...rail().querySelectorAll(".stack-rail-pick")].map((b) => b.getAttribute("aria-label")?.split("\n")[0]);
    expect(drawn.map((label) => label?.slice(0, 2))).toEqual(["4.", "3.", "2.", "1."]);
  });

  test("hovering a bead shows the layer's row of the stack page, and leaving hides it", async () => {
    await start(2);
    const picks = railOf(".stack-rail-pick");
    picks[0].dispatchEvent(new MouseEvent("mouseenter"));
    const card = document.querySelector(".stack-card") as HTMLElement;
    expect(card.parentElement).toBe(document.body);
    expect(card.querySelector(".stack-layer-head")?.textContent).toBe("1.#1schema");
    // The marks close the block, on a line of their own, so the title does not wrap around them.
    expect(card.querySelector(".stack-layer")?.lastElementChild?.className).toBe("stack-layer-marks");
    expect(card.querySelector(".stack-layer-marks")?.textContent).toBe("✓ reviewedmerged● core");
    expect(card.querySelector(".stack-layer-body")?.textContent?.trim()).toBe("The schema.");
    picks[0].dispatchEvent(new MouseEvent("mouseleave"));
    expect(document.querySelector(".stack-card")).toBeNull();
    // A layer the guide has no entry for still has its row; focus shows it too.
    picks[2].dispatchEvent(new FocusEvent("focus"));
    expect(document.querySelector(".stack-card .stack-layer-head")?.textContent).toBe("3.#3judge");
    expect(document.querySelector(".stack-card .stack-layer-marks")?.textContent).toBe("○ not opened");
    expect(document.querySelectorAll(".stack-card")).toHaveLength(1);
  });

  test("marks the current layer's row, and the stack icon's on the stack page", async () => {
    await start(2);
    const items = railOf(".stack-rail-item");
    expect(items.map((li) => li.classList.contains("stack-rail-current"))).toEqual([false, true, false, false]);
    expect(items[1].querySelector(".stack-rail-pick")?.getAttribute("aria-current")).toBe("page");
    expect(rail().querySelector(".stack-rail-home")?.getAttribute("aria-current")).toBeNull();
    document.querySelector(".stack-rail")?.remove();
    await start(null);
    expect(rail().querySelector(".stack-rail-home")?.getAttribute("aria-current")).toBe("page");
    expect(rail().querySelector('.stack-rail-pick[aria-current="page"]')).toBeNull();
  });

  test("expanded, each row is the PR number and its one line, the title before a guide", async () => {
    await start(2);
    (rail().querySelector(".stack-rail-toggle") as HTMLButtonElement).click();
    expect(rail().classList.contains("open")).toBe(true);
    expect(Prefs.get("scr-stack-rail-open")).toBe(true);
    const rows = railOf(".stack-rail-pick").map(
      (b) => `${b.querySelector(".stack-layer-number")?.textContent} ${b.querySelector(".stack-rail-summary")?.textContent}`,
    );
    expect(rows).toEqual(["#1 Defines the case schema", "#2 Loads cases from disk", "#3 judge", "#4 Wraps it in a command"]);
    expect(rail().querySelector(".stack-rail-label")?.textContent).toBe("Stack #9");
  });

  test("the s key toggles it, but not from a text field", async () => {
    await start(2);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true }));
    expect(rail().classList.contains("open")).toBe(true);
    const input = document.createElement("textarea");
    document.body.appendChild(input);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true }));
    expect(rail().classList.contains("open")).toBe(true);
  });

  test("a bead opens its layer on the server and moves the tab; the icon goes to the stack page", async () => {
    const calls = serve(payload(), () => respond({ pr: 3, path: "/pr/3" }));
    await start(2);
    railOf<HTMLButtonElement>(".stack-rail-pick")[2].click();
    await vi.waitFor(() => expect(navigated).toEqual(["/pr/3/"]));
    expect(calls).toEqual(["GET /stack", "POST /open/3"]);
    (rail().querySelector(".stack-rail-home") as HTMLButtonElement).click();
    expect(navigated).toEqual(["/pr/3/", "/"]);
  });

  test("the current layer's bead opens nothing", async () => {
    const calls = serve(payload());
    await start(2);
    railOf<HTMLButtonElement>(".stack-rail-pick")[1].click();
    expect(calls).toEqual(["GET /stack"]);
    expect(navigated).toEqual([]);
  });

  test("a failed open stays put and says why on the bead and in its card", async () => {
    serve(payload(), () => respond({ error: "could not fetch #3" }, 502));
    await start(2);
    await Stack.openLayer(3);
    expect(navigated).toEqual([]);
    const pick = railOf(".stack-rail-pick")[2];
    expect(pick.getAttribute("aria-label")).toContain("could not fetch #3");
    pick.dispatchEvent(new MouseEvent("mouseenter"));
    expect(document.querySelector(".stack-card .explainer-error")?.textContent).toBe("could not fetch #3");
  });

  test("the next page draws from the stack this one read, before it asks", async () => {
    await start(2);
    document.querySelector(".stack-rail")?.remove();
    vi.spyOn(globalThis, "fetch").mockImplementation((() => new Promise(() => {})) as typeof fetch);
    Stack.init(3, { onChange: () => {}, navigate: () => {} });
    Stack.mountRail(document.querySelector(".layout")!);
    expect(rail().querySelectorAll(".stack-bead")).toHaveLength(4);
    expect(rail().querySelector('[aria-current="page"]')?.getAttribute("aria-label")).toContain("#3 judge");
  });

  test.each([
    [{ generating: true }, true, "", "Writing the stack guide…"],
    [{ error: "backend down" }, false, "!", "The stack guide failed: backend down"],
    [{ document: null }, false, "!", "No stack guide yet."],
    [{ document: null, can_generate: false }, false, "", ""],
    [{ stale: true }, false, "!", "The stack has moved since its guide was written."],
    [{}, false, "", ""],
  ] as [Partial<StackPayload>, boolean, string, string][])("the stack icon carries the guide's state %#", async (over, busy, mark, note) => {
    serve(payload(over));
    await start(2);
    const home = rail().querySelector(".stack-rail-home") as HTMLElement;
    expect(home.querySelector(".stack-rail-icon")?.classList.contains("stack-bead-ring")).toBe(busy);
    expect(home.querySelector(".stack-rail-mark")?.textContent ?? "").toBe(mark);
    expect(home.title).toBe(`Stack #9 — the stack's own page${note ? `\n${note}` : ""}`);
  });
});

describe("the stack page", () => {
  test("names the stack and renders the arc through markdown", async () => {
    await start(null);
    const page = Stack.renderPage();
    expect(Stack.title()).toBe("Stack #9");
    expect(Stack.subtitle()).toBe("o/r · 4 layers");
    expect(page.querySelector("h1")?.textContent).toBe("Stack #9");
    expect(page.querySelector(".explainer-body strong")?.textContent).toBe("judge");
  });

  test("weights and statuses carry a glyph and a word, and a missing entry says so", async () => {
    await start(null);
    const page = Stack.renderPage();
    // Top of the stack first, counting down to the bottom layer: the stack grows upward.
    const list = page.querySelector(".stack-layers") as HTMLElement;
    expect([...list.querySelectorAll(".stack-layer-open")].map((n) => n.textContent)).toEqual(["#4", "#3", "#2", "#1"]);
    expect(list.hasAttribute("reversed")).toBe(true);
    expect(list.style.counterReset).toBe("stack-layer 5");
    expect([...page.querySelectorAll(".stack-weight")].map((n) => n.textContent)).toEqual(["◐ supporting", "○ mechanical", "● core"]);
    expect([...page.querySelectorAll(".stack-status")].map((n) => n.textContent)).toEqual([
      "◐ reviewed at an earlier head", "○ not opened", "… processing", "✓ reviewed",
    ]);
    expect(page.textContent).toContain("No entry from the model for this layer.");
    expect(page.querySelector(".stack-builds-on")?.textContent).toBe("Builds on #2");
    expect(page.querySelector(".stack-revision-layers")?.textContent).toBe("#1 → #2 → #4");
    expect(page.querySelector(".stack-relation")?.textContent).toBe("later layers replace");
    expect(page.textContent).toContain("1 item the model named addressed nothing");
  });

  test("while the server writes the guide, the layers are listed by title with no button", async () => {
    serve(payload({ document: null, generating: true }));
    await start(null);
    const page = Stack.renderPage();
    expect(page.textContent).toContain("Writing the stack guide over 4 layers…");
    expect(page.querySelectorAll(".stack-layer")).toHaveLength(4);
    expect(page.querySelector("button.explainer-generate")).toBeNull();
  });

  test("a stale guide says so and points at refresh, the one way to ask", async () => {
    serve(payload({ stale: true }));
    await start(null);
    const page = Stack.renderPage();
    expect(page.querySelector(".stack-stale")?.textContent).toMatch(/^⚠ Stale.*Refresh rewrites it\.$/);
    expect(page.querySelector("button.explainer-generate")).toBeNull();
  });

  test("a failed generation shows its error and points at refresh", async () => {
    serve(payload({ document: null, error: "backend down" }));
    await start(null);
    const page = Stack.renderPage();
    expect(page.querySelector(".explainer-error")?.textContent).toBe("backend down");
    expect(page.textContent).toContain("Refresh tries again.");
    expect(page.querySelector("button.explainer-generate")).toBeNull();
  });

  test("refresh posts to the root and shows the guide being rewritten when the stack changed", async () => {
    const calls = serve(payload({ stale: true }), () => respond({ ...payload({ stale: true }), changed: true }));
    await start(null);
    const found = await Stack.refresh();
    expect(found.changed).toBe(true);
    expect(calls).toEqual(["GET /stack", "POST /stack/refresh"]);
    expect(Stack.renderPage().textContent).toContain("Writing the stack guide over 4 layers…");
  });

  test("refresh of an unchanged stack leaves the guide as it is", async () => {
    serve(payload(), () => respond({ ...payload(), changed: false }));
    await start(null);
    expect((await Stack.refresh()).changed).toBe(false);
    const page = Stack.renderPage();
    expect(page.textContent).not.toContain("Writing the stack guide");
    expect(page.querySelectorAll(".stack-weight")).toHaveLength(3);
  });
});

describe("a layer's slice", () => {
  test("is this layer's entry only: weight with its reason, contribution, and what it builds on", async () => {
    await start(4);
    const slice = Stack.renderSlice()!;
    expect(slice.querySelector("h2")?.textContent).toBe("In stack #9 · layer 4 of 4");
    expect(slice.querySelector(".stack-weight")?.textContent).toBe("◐ supporting");
    expect(slice.querySelector(".stack-slice-reason")?.textContent).toBe("thin");
    expect(slice.querySelector(".explainer-body")?.textContent?.trim()).toBe("The CLI.");
    expect(slice.querySelector(".stack-builds-on")?.textContent).toBe("Builds on #2");
    expect(slice.textContent).not.toContain("Builds a");
  });

  test("lists only the shared files this layer touches, from its side", async () => {
    await start(2);
    const slice = Stack.renderSlice()!;
    const rows = [...slice.querySelectorAll(".stack-revision")];
    expect(rows.map((r) => r.querySelector(".stack-revision-path")?.textContent)).toEqual(["a.py"]);
    expect(rows[0].querySelector(".stack-slice-relation")?.textContent).toBe("Later: #4 replaces this. Earlier: changed by #1.");
  });

  test("a layer link in the slice opens that layer", async () => {
    const calls = serve(payload(), () => respond({ pr: 1, path: "/pr/1" }));
    await start(2);
    (Stack.renderSlice()!.querySelector(".stack-builds-on .stack-layer-open") as HTMLButtonElement).click();
    await vi.waitFor(() => expect(navigated).toEqual(["/pr/1/"]));
    expect(calls).toContain("POST /open/1");
  });

  test("is absent on the stack page, without a guide, and for a layer with no entry", async () => {
    await start(null);
    expect(Stack.renderSlice()).toBeNull();
    document.querySelector(".stack-rail")?.remove();
    await start(3);
    expect(Stack.renderSlice()).toBeNull();
    document.querySelector(".stack-rail")?.remove();
    serve(payload({ document: null }));
    sessionStorage.clear();
    await start(2);
    expect(Stack.renderSlice()).toBeNull();
  });
});
