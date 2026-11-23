// A stack layer's viewer (ADR 0010): the layer picker in the top bar,
// the stack guide in overview mode, staleness, and moving to another
// layer on the same server.

import { describe, test, expect, beforeEach, vi } from "vitest";
import { Stack } from "../../semantic_code_review/viewer/assets/stack";

function data(number: number | null = 2): ViewerData {
  return { pr: { number } as PRBlock, stack: true } as ViewerData;
}

function layer(number: number, title: string, state: string, status: StackLayerStatus, summary: string | null): StackLayer {
  return { number, title, state, url: "", summary, status, path: `/pr/${number}` };
}

function payload(overrides: Partial<StackPayload> = {}): StackPayload {
  return {
    number: 9,
    layers: [
      layer(1, "schema", "merged", "reviewed", "Defines the case schema"),
      layer(2, "loader", "open", "processing", "Loads cases from disk"),
      layer(3, "judge", "open", "not-opened", null),
    ],
    document: {
      stack_number: 9,
      arc: "Builds a **judge**.",
      layers: [
        { number: 1, title: "schema", state: "merged", summary: "Defines the case schema", contribution: "The schema.", builds_on: [], weight: "core", weight_reason: "everything reads it" },
        { number: 2, title: "loader", state: "open", summary: "Loads cases from disk", contribution: "Loads it.", builds_on: [1], weight: "mechanical", weight_reason: "plumbing" },
        { number: 3, title: "judge", state: "open", summary: null, contribution: null, builds_on: [], weight: null, weight_reason: null },
      ],
      revisions: [{ path: "a.py", layers: [1, 3], relation: "replaces", note: "rewritten" }],
      dropped: ["layer entry for #42"],
    },
    stale: false,
    can_generate: true,
    ...overrides,
  };
}

function respond(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

let changes = 0;
let navigated: string[] = [];

beforeEach(() => {
  changes = 0;
  navigated = [];
  document.body.innerHTML = '<header class="pr-bar"><div class="pr-title"></div></header>';
  Stack.init(data(), { onChange: () => { changes += 1; }, navigate: (path) => navigated.push(path) });
});

function picker(): HTMLElement {
  return document.querySelector(".stack-picker") as HTMLElement;
}

function openMenu(): void {
  (picker().querySelector(".stack-picker-toggle") as HTMLButtonElement).click();
}

describe("the stack guide", () => {
  test("titles the section with this PR's place", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((async () => respond(payload())) as typeof fetch);
    await Stack.load();
    const section = Stack.renderSection();
    expect(section.querySelector("h2")?.textContent).toBe("Stack #9 · this PR is layer 2 of 3");
    expect(section.querySelector(".explainer-body strong")?.textContent).toBe("judge");
  });

  test("weights and statuses carry a glyph and a word, and a missing entry says so", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((async () => respond(payload())) as typeof fetch);
    await Stack.load();
    const section = Stack.renderSection();
    const weights = [...section.querySelectorAll(".stack-weight")].map((n) => n.textContent);
    expect(weights).toEqual(["● core", "○ mechanical"]);
    // This PR's row is marked as this PR, not by its status.
    expect([...section.querySelectorAll(".stack-status")].map((n) => n.textContent)).toEqual(["✓ reviewed", "○ not opened"]);
    expect(section.textContent).toContain("No entry from the model for this layer.");
    expect(section.querySelector(".stack-builds-on")?.textContent).toBe("Builds on #1");
    expect(section.querySelector(".stack-layer-current .stack-layer-here")?.textContent).toBe("▶ this PR");
    expect(section.querySelector(".stack-revision-layers")?.textContent).toBe("#1 → #3");
    expect(section.querySelector(".stack-relation")?.textContent).toBe("later layers replace");
    expect(section.textContent).toContain("1 item the model named addressed nothing");
  });

  test("a stale document says so and offers to regenerate", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((async () => respond(payload({ stale: true }))) as typeof fetch);
    await Stack.load();
    const section = Stack.renderSection();
    expect(section.querySelector(".stack-stale")?.textContent).toMatch(/^⚠ Stale/);
    expect([...section.querySelectorAll("button.explainer-generate")].map((b) => b.textContent)).toEqual(["Regenerate"]);
  });

  test("with no document, the layers are still listed and generating posts to the root", async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      return respond(init?.method === "POST" ? payload() : payload({ document: null }));
    }) as typeof fetch);
    await Stack.load();
    let section = Stack.renderSection();
    expect(section.querySelectorAll(".stack-layer")).toHaveLength(3);
    (section.querySelector("button.explainer-generate") as HTMLButtonElement).click();
    await vi.waitFor(() => expect(Stack.renderSection().querySelector(".stack-weight")).not.toBeNull());
    expect(calls).toEqual(["GET /stack", "POST /stack"]);
    section = Stack.renderSection();
    expect(section.querySelector("button.explainer-generate")).toBeNull();
  });

  test("a document from another tab is adopted", () => {
    Stack.onEvent(payload());
    expect(Stack.renderSection().querySelectorAll(".stack-weight")).toHaveLength(2);
    expect(changes).toBe(1);
  });
});

describe("the layer picker", () => {
  test("sits after the title and names this PR's place once the stack is read", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((async () => respond(payload())) as typeof fetch);
    Stack.mountPicker(document.querySelector(".pr-bar")!);
    expect(document.querySelector(".pr-title")?.nextElementSibling).toBe(picker());
    expect(picker().querySelector(".stack-picker-toggle")?.textContent).toBe("Stack ▾");
    await Stack.load();
    expect(picker().querySelector(".stack-picker-toggle")?.textContent).toBe("Layer 2 of 3 ▾");
  });

  test("lists every layer bottom to top with its summary and status", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((async () => respond(payload())) as typeof fetch);
    Stack.mountPicker(document.querySelector(".pr-bar")!);
    await Stack.load();
    openMenu();
    const items = [...picker().querySelectorAll(".stack-picker-item")];
    expect(items.map((li) => li.querySelector(".stack-layer-number")?.textContent)).toEqual(["#1", "#2", "#3"]);
    expect(items[0].querySelector(".stack-picker-summary")?.textContent).toBe("Defines the case schema");
    expect(items[0].querySelector(".stack-layer-state")?.textContent).toBe("merged");
    expect(items[0].querySelector(".stack-status")?.textContent).toBe("✓ reviewed");
    expect(items[1].getAttribute("aria-selected")).toBe("true");
    expect(items[1].querySelector(".stack-layer-here")?.textContent).toBe("▶ this PR");
    expect(items[2].querySelector(".stack-picker-summary")).toBeNull();
    expect(items[2].querySelector(".stack-status")?.textContent).toBe("○ not opened");
  });

  test("Escape and a click outside close the menu", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((async () => respond(payload())) as typeof fetch);
    Stack.mountPicker(document.querySelector(".pr-bar")!);
    await Stack.load();
    openMenu();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(picker().querySelector(".stack-picker-menu")).toBeNull();
    openMenu();
    document.body.click();
    expect(picker().querySelector(".stack-picker-menu")).toBeNull();
  });

  test("picking a layer opens it on the server and moves this tab to it", async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      return init?.method === "POST" ? respond({ pr: 3, path: "/pr/3" }) : respond(payload());
    }) as typeof fetch);
    Stack.mountPicker(document.querySelector(".pr-bar")!);
    await Stack.load();
    openMenu();
    const pick = picker().querySelectorAll<HTMLButtonElement>(".stack-picker-pick")[2];
    pick.click();
    await vi.waitFor(() => expect(navigated).toEqual(["/pr/3/"]));
    expect(calls).toEqual(["GET /stack", "POST /stack/open/3"]);
  });

  test("a failed open stays on this layer and shows the error beside the layer", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((async (url: string, init?: RequestInit) =>
      init?.method === "POST" ? respond({ error: "could not fetch #3" }, 502) : respond(payload())
    ) as typeof fetch);
    await Stack.load();
    await Stack.openLayer(3);
    expect(navigated).toEqual([]);
    expect(Stack.renderSection().textContent).toContain("could not fetch #3");
  });

  test("this PR is not opened again", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((async () => respond(payload())) as typeof fetch);
    await Stack.openLayer(2);
    expect(fetch).not.toHaveBeenCalled();
    expect(navigated).toEqual([]);
  });
});
