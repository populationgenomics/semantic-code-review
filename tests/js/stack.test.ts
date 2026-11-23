// The stack guide in overview mode (ADR 0010): loading the stack,
// rendering the document, staleness, and opening a sibling layer.

import { describe, test, expect, beforeEach, vi } from "vitest";
import { Stack } from "../../semantic_code_review/viewer/assets/stack";

function data(number: number | null = 2): ViewerData {
  return { pr: { number } as PRBlock, stack: true } as ViewerData;
}

function payload(overrides: Partial<StackPayload> = {}): StackPayload {
  return {
    number: 9,
    layers: [
      { number: 1, title: "schema", state: "merged", url: "" },
      { number: 2, title: "loader", state: "open", url: "" },
      { number: 3, title: "judge", state: "open", url: "" },
    ],
    document: {
      stack_number: 9,
      arc: "Builds a **judge**.",
      layers: [
        { number: 1, title: "schema", state: "merged", contribution: "The schema.", builds_on: [], weight: "core", weight_reason: "everything reads it" },
        { number: 2, title: "loader", state: "open", contribution: "Loads it.", builds_on: [1], weight: "mechanical", weight_reason: "plumbing" },
        { number: 3, title: "judge", state: "open", contribution: null, builds_on: [], weight: null, weight_reason: null },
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

beforeEach(() => {
  changes = 0;
  Stack.init("", data(), () => { changes += 1; });
});

describe("Stack", () => {
  test("loads once on demand and titles the section with this PR's place", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((async () => respond(payload())) as typeof fetch);
    expect(Stack.needsLoad()).toBe(true);
    await Stack.load();
    expect(Stack.needsLoad()).toBe(false);
    const section = Stack.renderSection();
    expect(section.querySelector("h2")?.textContent).toBe("Stack #9 · this PR is layer 2 of 3");
    expect(section.querySelector(".explainer-body strong")?.textContent).toBe("judge");
  });

  test("weights carry a glyph and a word, and a missing entry says so", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((async () => respond(payload())) as typeof fetch);
    await Stack.load();
    const section = Stack.renderSection();
    const weights = [...section.querySelectorAll(".stack-weight")].map((n) => n.textContent);
    expect(weights).toEqual(["● core", "○ mechanical"]);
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

  test("with no document, the layers are still listed and generating posts", async () => {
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

  test("opening a layer points a tab opened in the click at the sibling's viewer", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((async (url: string, init?: RequestInit) =>
      init?.method === "POST" ? respond({ pr: 3, url: "http://127.0.0.1:5000", run_id: "r" }) : respond(payload())
    ) as typeof fetch);
    const tab = { location: { href: "" }, close: vi.fn() };
    const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    await Stack.load();
    await Stack.openLayer(3);
    expect(open).toHaveBeenCalledWith("about:blank", "_blank");
    expect(tab.location.href).toBe("http://127.0.0.1:5000");
  });

  test("a failed open closes the tab and shows the error beside the layer", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((async (url: string, init?: RequestInit) =>
      init?.method === "POST" ? respond({ error: "server did not start" }, 500) : respond(payload())
    ) as typeof fetch);
    const tab = { location: { href: "" }, close: vi.fn() };
    vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    await Stack.load();
    await Stack.openLayer(3);
    expect(tab.close).toHaveBeenCalled();
    expect(Stack.renderSection().textContent).toContain("server did not start");
  });

  test("a document from another tab is adopted", () => {
    Stack.onEvent(payload());
    expect(Stack.renderSection().querySelectorAll(".stack-weight")).toHaveLength(2);
    expect(changes).toBe(1);
  });
});
