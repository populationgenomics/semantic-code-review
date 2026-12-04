// The stack page (ADR 0010): a stack server's root, `stack.html`.
//
// The page whose subject is the stack rather than one of its layers:
// the rail, and the stack's document in the main pane. It has no review
// session behind it — no `/data.json`, no comments — only the stack
// routes and the root SSE channel, which carries `stack-status` (a
// layer's review or the document's generation moved).

import { Prefs } from "./prefs";
import { Refresh } from "./refresh";
import { Sse } from "./sse";
import { Stack } from "./stack";

async function boot(): Promise<void> {
  await Prefs.load("");
  const app = document.getElementById("app");
  const layout = document.querySelector(".layout");
  if (app === null || layout === null) throw new Error("stack page shell is missing #app or .layout");
  const paint = (): void => {
    app.replaceChildren(Stack.renderPage());
    _paintBar();
  };
  Stack.init(null, { onChange: paint, navigate: (path) => window.location.assign(path) });
  Stack.mountRail(layout);
  const bar = document.querySelector(".pr-bar");
  if (bar === null) throw new Error("stack page shell is missing .pr-bar");
  Refresh.mount(bar, null, async () => ({ text: Refresh.describeStack(await Stack.refresh()) }));
  paint();
  Sse.connect("", {
    stackStatus: () => void Stack.load(),
  });
  await Stack.load();
}

function _paintBar(): void {
  document.title = Stack.title();
  const titleEl = document.querySelector(".pr-title");
  if (titleEl === null) return;
  const meta = document.createElement("span");
  meta.className = "pr-meta";
  meta.textContent = Stack.subtitle();
  titleEl.replaceChildren(document.createTextNode(`${Stack.title()} `), meta);
}

export const StackPage = { boot };
