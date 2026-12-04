// The refresh control (ADR 0011): what the button does with what a
// refresh found, and with a refusal.

import { describe, test, expect, beforeEach, vi } from "vitest";
import { Refresh } from "../../semantic_code_review/viewer/assets/refresh";

function respond(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function bar(): HTMLElement {
  document.body.innerHTML = '<header class="pr-bar"><div class="pr-title"></div><div class="mode-strip"></div></header>';
  return document.querySelector(".pr-bar") as HTMLElement;
}

const button = (): HTMLButtonElement => document.getElementById("refresh-btn") as HTMLButtonElement;
const status = (): HTMLElement => document.querySelector(".refresh-status") as HTMLElement;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.useFakeTimers({ now: new Date(2026, 11, 4, 14, 2) });
});

describe("the refresh control", () => {
  test("sits before the mode strip, checks, and says what it found", async () => {
    const b = bar();
    let finish: (found: { text: string }) => void = () => {};
    Refresh.mount(b, b.querySelector(".mode-strip"), () => new Promise((resolve) => { finish = resolve; }));
    expect([...b.children].map((c) => c.className)).toEqual(["pr-title", "refresh", "mode-strip"]);
    button().click();
    expect(button().disabled).toBe(true);
    expect(status().textContent).toBe("Checking GitHub…");
    finish({ text: "Up to date" });
    await vi.waitFor(() => expect(status().textContent).toBe("Up to date"));
    expect(button().disabled).toBe(false);
    expect(status().classList.contains("refresh-error")).toBe(false);
  });

  test("stays disabled when the page is about to be replaced", async () => {
    const b = bar();
    Refresh.mount(b, null, async () => ({ text: "The head moved", leaving: true }));
    button().click();
    await vi.waitFor(() => expect(status().textContent).toBe("The head moved"));
    expect(button().disabled).toBe(true);
  });

  test("a refusal is marked as one and shows the server's sentence", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(respond({ error: "could not read #7 from GitHub: HTTP 503" }, 502));
    const b = bar();
    Refresh.mount(b, null, async () => ({ text: Refresh.describeLayer(await Refresh.post("/pr/7/refresh")) }));
    button().click();
    await vi.waitFor(() => expect(status().classList.contains("refresh-error")).toBe(true));
    expect(status().textContent).toBe("could not read #7 from GitHub: HTTP 503");
    expect(document.querySelector(".refresh-note")).toBeNull();
    expect(button().disabled).toBe(false);
  });

  test("a refusal over the reviewer's comments names each, until dismissed or the next refresh", async () => {
    const refusal = {
      error: "#7 has moved to bbbbbbbb; send and submit, or discard, your 2 comment(s) on aaaaaaaa first",
      blocking: [
        { id: "c1", file: "a.py", line: 3, body: "rename this", delivery: "draft" },
        { id: "c2", file: "b.py", line: 9, body: "why?", delivery: "delivered" },
      ],
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(respond(refusal, 409));
    const b = bar();
    Refresh.mount(b, null, async () => ({ text: Refresh.describeLayer(await Refresh.post("/pr/7/refresh")) }));
    button().click();
    await vi.waitFor(() => expect(document.querySelector(".refresh-note")).not.toBeNull());
    expect(fetchSpy).toHaveBeenCalledWith("/pr/7/refresh", { method: "POST", cache: "no-store" });
    expect(status().textContent).toBe("Not refreshed");
    const note = document.querySelector(".refresh-note") as HTMLElement;
    expect(note.querySelector("p")?.textContent).toBe(refusal.error);
    expect([...note.querySelectorAll("li")].map((li) => [...li.children].map((c) => c.textContent))).toEqual([
      ["a.py:3", "draft", "rename this"],
      ["b.py:9", "pending", "why?"],
    ]);
    (note.querySelector(".refresh-note-close") as HTMLButtonElement).click();
    expect(document.querySelector(".refresh-note")).toBeNull();
  });
});

describe("what a refresh found, as a sentence", () => {
  const found = (added: number, updated: number, removed: number): LayerRefreshed => ({
    moved: false,
    state: "open",
    comments: { added, updated, removed },
    pending_review: { unsent: [], submitted_url: null, submitted_from: null, unanchored: 0 },
  });

  test.each([
    [found(0, 0, 0), "Up to date · checked 14:02"],
    [found(1, 0, 0), "1 new comment · checked 14:02"],
    [found(2, 1, 3), "2 new comments, 1 updated, 3 removed · checked 14:02"],
  ])("a PR: %#", (result, sentence) => {
    expect(Refresh.describeLayer(result)).toBe(sentence);
  });

  test("the stack: unchanged, changed with a backend to rewrite the guide, changed without", () => {
    const stack = (changed: boolean, can_generate: boolean): StackRefreshed =>
      ({ changed, can_generate } as StackRefreshed);
    expect(Refresh.describeStack(stack(false, true))).toBe("Up to date · checked 14:02");
    expect(Refresh.describeStack(stack(true, true))).toBe("The stack changed; rewriting its guide…");
    expect(Refresh.describeStack(stack(true, false))).toBe("The stack changed · checked 14:02");
  });
});
