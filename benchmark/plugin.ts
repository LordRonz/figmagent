import assert from "node:assert/strict";
import type { PluginToUiMessage, UiToPluginMessage } from "../src/messages";

// Exercise sandbox handlers, structured cloning and UI work without a running Figma host.
async function main() {
  let selectionChanged = () => {};
  let downloads = 0;
  let copies = 0;
  let messages = 0;
  let elements = 0;
  const controls = new Map<string, EventTarget>();
  function element() {
    elements++;
    return Object.assign(new EventTarget(), {
      classList: { add() {}, remove() {}, toggle() {} },
      dataset: {},
      style: {},
      select() {},
      setAttribute() {},
      removeAttribute() {},
      replaceChildren() {},
      append() {},
      querySelectorAll: () => [],
      remove() {},
      click() {
        downloads++;
      },
    });
  }
  const uiWindow = {
    onmessage: async (_event: { data: { pluginMessage: PluginToUiMessage } }) => {},
  };
  const ui = {
    onmessage: async (_message: UiToPluginMessage) => {},
    postMessage(message: PluginToUiMessage) {
      messages++;
      if (message.type === "ERROR") throw new Error(message.message);

      responses.push(uiWindow.onmessage({ data: { pluginMessage: structuredClone(message) } }));
    },
  };
  const responses: Promise<void>[] = [];
  let pending: Promise<void> | undefined;
  const page = { id: "page", name: "Page", selection: [] as { id: string }[], on() {} };
  const byId = new Map<string, unknown>();
  const host = {
    ui,
    currentPage: page,
    root: { name: "Document" },
    showUI() {},
    on(name: string, callback: () => void) {
      if (name === "selectionchange") selectionChanged = callback;
    },
    getNodeByIdAsync: async (id: string) => byId.get(id),
  };
  Object.assign(globalThis, {
    __html__: "",
    figma: host,
    window: uiWindow,
    document: {
      body: element(),
      execCommand: () => {
        copies++;
        return true;
      },
      createElement: element,
      getElementById(id: string) {
        if (!controls.has(id)) controls.set(id, element());
        return controls.get(id);
      },
    },
    parent: {
      postMessage({ pluginMessage }: { pluginMessage: UiToPluginMessage }) {
        pending = ui.onmessage(pluginMessage);
      },
    },
  });
  await import("../src/code");
  await import("../src/ui");
  async function click(id: string) {
    const control = controls.get(id);
    assert.ok(control);
    control.dispatchEvent(new Event("click"));
    await pending;
    pending = undefined;
    await Promise.all(responses.splice(0));
  }
  for (const [roots, children, action] of [
    [1, 5000, "copy-ai"],
    [1, 5000, "copy-json"],
    [1000, 0, "copy-json"],
  ] as const) {
    byId.clear();
    page.selection = Array.from({ length: roots }, (_, i) => {
      const icons = Array.from({ length: children }, (_, j) => {
        const icon = {
          id: `icon${j}`,
          type: "VECTOR",
          name: "Icon",
          width: 20,
          height: 20,
          isAsset: true,
          exportSettings: [],
          exportAsync: async () => "<svg/>",
        };
        byId.set(icon.id, icon);
        return icon;
      });
      const document = {
        id: `root${i}`,
        name: "Frame",
        type: "FRAME",
        children: icons.map(({ id, type, name }) => ({ id, type, name })),
      };
      const root = {
        ...document,
        x: i,
        y: 0,
        width: 100,
        height: 100,
        exportSettings: [],
        findAll: () => icons,
        getDevResourcesAsync: async () => [],
        exportAsync: async ({ format }: { format: string }) =>
          format === "PNG" ? new Uint8Array(256) : { document },
      };
      byId.set(root.id, root);
      return root;
    });
    const samples: number[][] = [];
    for (let i = 0; i < 6; i++) {
      downloads = 0;
      copies = 0;
      const start = performance.now();
      selectionChanged();
      const selected = performance.now();
      elements = 0;
      await click(action);
      const prepared = performance.now();
      const created = elements;
      messages = 0;
      await click("download-handoff");
      const end = performance.now();
      const firstMessages = messages;
      await click("download-handoff");
      const repeat = performance.now();
      assert.equal(copies, 1);
      assert.equal(downloads, 2);
      if (i)
        samples.push([
          selected - start,
          prepared - selected,
          end - prepared,
          created,
          firstMessages,
          repeat - end,
        ]);
    }
    const medians = samples[0]?.map((_, index) =>
      samples
        .map((row) => row[index] ?? 0)
        .sort((a, b) => a - b)[2]
        ?.toFixed(3),
    );
    console.log({
      roots,
      children,
      selectionMs: medians?.[0],
      action,
      copyMs: medians?.[1],
      handoffMs: medians?.[2],
      created: medians?.[3],
      handoffMessages: medians?.[4],
      repeatHandoffMs: medians?.[5],
    });
  }
}
main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
