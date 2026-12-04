// The palette (ADR 0012): comments carried from an earlier head with no
// line at this one, and the two ways of giving them one.

import { describe, test, expect, beforeEach, vi } from "vitest";
import { Palette } from "../../semantic_code_review/viewer/assets/palette";
import { Refresh } from "../../semantic_code_review/viewer/assets/refresh";

function comment(id: string, overrides: Partial<ReviewerComment> = {}): ReviewerComment {
  return {
    id,
    file: "a.py",
    side: "new",
    line: 7,
    body: `about ${id}`,
    created_at: 1,
    updated_at: 1,
    source: "local",
    unplaced: true,
    origin: { run_id: "old", line: 7, lines: ["def save(path):", "    write(path)", ""], index: 1 },
    ...overrides,
  } as ReviewerComment;
}

let store: ReviewerComment[] = [];
let placed: Array<[string, string, string, number]> = [];
let refusal: string | null = null;

function install(): void {
  document.body.innerHTML = `
    <header class="pr-bar"></header>
    <main id="app">
      <div class="file"><span class="file-path">b.py</span>
        <div class="row" id="r1">
          <span class="cell-lineno cell-lineno-old">4</span><span class="cell-code" id="old-code">x</span>
          <span class="cell-lineno">9</span><span class="cell-code" id="new-code">y</span>
        </div>
        <div class="row" id="r2">
          <span class="cell-lineno cell-lineno-old">5</span><span class="cell-code">gone</span>
          <span class="cell-lineno empty"></span><span class="cell-code" id="blank-code"></span>
        </div>
      </div>
    </main>`;
  Palette.install(document.querySelector(".pr-bar")!, document.getElementById("app")!, {
    comments: () => store,
    files: () => ["a.py", "b.py"],
    place: async (id, file, side, line) => {
      placed.push([id, file, side, line]);
      if (refusal === null) store = store.map((c) => (c.id === id ? { ...c, unplaced: false } : c));
      return refusal;
    },
    remove: async (id) => { store = store.filter((c) => c.id !== id); },
    saveBody: async (id, body) => { store = store.map((c) => (c.id === id ? { ...c, body } : c)); },
  });
  Palette.refresh();
}

const button = (): HTMLButtonElement => document.getElementById("palette-btn") as HTMLButtonElement;
const cards = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>(".palette-card")];

function drag(card: HTMLElement, onto: Element): void {
  card.dispatchEvent(new Event("dragstart", { bubbles: true }));
  const over = new Event("dragover", { bubbles: true, cancelable: true });
  onto.dispatchEvent(over);
  onto.dispatchEvent(new Event("drop", { bubbles: true, cancelable: true }));
  card.dispatchEvent(new Event("dragend", { bubbles: true }));
}

beforeEach(() => {
  store = [];
  placed = [];
  refusal = null;
});

describe("the palette button", () => {
  test("is hidden with nothing to place and counts threads, not comments", () => {
    install();
    expect(button().classList.contains("hidden")).toBe(true);
    store = [comment("c1"), comment("c2", { in_reply_to_id: "c1" }), comment("c3", { line: 2 }), comment("ok", { unplaced: false })];
    Palette.refresh();
    expect(button().classList.contains("hidden")).toBe(false);
    expect(button().textContent).toBe("⚑ 2 to place");
    expect(Palette.count()).toBe(2);
    expect(cards()).toHaveLength(0);
  });

  test("opens the panel, which closes itself when the last card is placed", async () => {
    store = [comment("c1")];
    install();
    button().click();
    expect(button().getAttribute("aria-expanded")).toBe("true");
    expect(cards()).toHaveLength(1);
    drag(cards()[0], document.getElementById("new-code")!);
    await vi.waitFor(() => expect(button().classList.contains("hidden")).toBe(true));
    expect(document.querySelector(".palette-panel")!.classList.contains("hidden")).toBe(true);
  });
});

describe("a card", () => {
  test("shows where the comment was, its state, the code with its line marked, and its replies", () => {
    store = [comment("c1", { deliveries: 1 }), comment("c2", { in_reply_to_id: "c1", body: "and this", created_at: 2 })];
    install();
    Palette.open();
    const card = cards()[0];
    expect(card.querySelector(".palette-where")?.textContent).toBe("a.py:7");
    expect(card.querySelector(".palette-state")?.textContent).toBe("in your pending review");
    const lines = [...card.querySelectorAll(".palette-origin-line")];
    expect(lines.map((l) => l.textContent)).toEqual([" 6 def save(path):\n", "▶7     write(path)\n", " 8 \n"]);
    expect(lines.map((l) => l.classList.contains("palette-origin-here"))).toEqual([false, true, false]);
    expect([...card.querySelectorAll(".palette-body")].map((p) => p.textContent)).toEqual(["about c1", "↳ and this"]);
    expect(card.draggable).toBe(true);
  });

  test("says so when the code it was written on could not be read", () => {
    store = [comment("c1", { origin: null })];
    install();
    Palette.open();
    expect(cards()[0].querySelector(".palette-no-origin")).not.toBeNull();
    expect(cards()[0].querySelector(".palette-state")?.textContent).toBe("draft");
  });

  test("is edited and deleted in place", async () => {
    store = [comment("c1"), comment("c3", { line: 9 })];
    install();
    Palette.open();
    const act = (i: number, label: string): void =>
      ([...cards()[i].querySelectorAll("button")].find((b) => b.textContent === label) as HTMLButtonElement).click();
    act(0, "Edit");
    const text = cards()[0].querySelector(".palette-text") as HTMLTextAreaElement;
    text.value = "reworded";
    cards()[0].querySelector(".palette-edit")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(cards()[0].querySelector(".palette-body")?.textContent).toBe("reworded"));
    act(1, "Delete");
    await vi.waitFor(() => expect(cards()).toHaveLength(1));
    expect(store.map((c) => c.id)).toEqual(["c1"]);
  });
});

describe("placing", () => {
  test.each([
    ["the new side's code", "new-code", ["c1", "b.py", "new", 9]],
    ["the old side's code", "old-code", ["c1", "b.py", "old", 4]],
    ["a removed line, whose new side is empty", "blank-code", ["c1", "b.py", "old", 5]],
  ])("by dragging a card onto %s", async (_what, target, expected) => {
    store = [comment("c1")];
    install();
    Palette.open();
    drag(cards()[0], document.getElementById(target)!);
    await vi.waitFor(() => expect(placed).toEqual([expected]));
    expect(document.querySelector(".palette-drop")).toBeNull();
  });

  test("a drag marks the row it is over, and a drop with no card dragged does nothing", () => {
    store = [comment("c1")];
    install();
    Palette.open();
    const code = document.getElementById("new-code")!;
    code.dispatchEvent(new Event("drop", { bubbles: true, cancelable: true }));
    expect(placed).toEqual([]);
    cards()[0].dispatchEvent(new Event("dragstart", { bubbles: true }));
    const over = new Event("dragover", { bubbles: true, cancelable: true });
    code.dispatchEvent(over);
    expect(over.defaultPrevented).toBe(true);
    expect(document.getElementById("r1")!.classList.contains("palette-drop")).toBe(true);
  });

  test("from the keyboard: the form names a file, a side and a line", async () => {
    store = [comment("c1")];
    install();
    Palette.open();
    ([...cards()[0].querySelectorAll("button")].find((b) => b.textContent === "Place…") as HTMLButtonElement).click();
    const form = cards()[0].querySelector(".palette-place") as HTMLFormElement;
    const file = form.querySelector(".palette-file") as HTMLSelectElement;
    expect([...file.options].map((o) => o.value)).toEqual(["a.py", "b.py"]);
    expect(file.value).toBe("a.py");
    file.value = "b.py";
    (form.querySelector(".palette-line") as HTMLInputElement).value = "12";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(placed).toEqual([["c1", "b.py", "new", 12]]));
  });

  test("a refusal stays on the card", async () => {
    store = [comment("c1")];
    refusal = "comment c1 already has a line";
    install();
    Palette.open();
    drag(cards()[0], document.getElementById("new-code")!);
    await vi.waitFor(() => expect(cards()[0].querySelector(".palette-error")?.textContent).toBe("✕ comment c1 already has a line"));
  });
});

describe("after a refresh moved the head", () => {
  test.each([
    [{ placed: 0, unplaced: 0 }, null],
    [{ placed: 1, unplaced: 0 }, "New head · 1 comment moved with the code"],
    [{ placed: 3, unplaced: 2 }, "New head · 3 comments moved with the code, 2 to place"],
  ])("the page says what became of the reviewer's comments: %#", (carried, sentence) => {
    expect(Refresh.describeCarried(carried)).toBe(sentence);
  });
});
