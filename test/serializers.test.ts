import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { assignAssetFilenames, retainedAssetIds, retainedAssets } from "../src/assets";
import { compareContexts, serializeDelta } from "../src/delta";
import { createVirtualRoot, sniffImage } from "../src/extract";
import { type PluginToUiMessage, type UiToPluginMessage, uiOutput } from "../src/messages";
import {
  countNodes,
  isRecord,
  normalizeValue,
  sanitizeFilename,
  stableStringify,
} from "../src/plain";
import { serializeFigm, serializeForAi, serializeJson } from "../src/serialize";
import type { DesignNode } from "../src/types";
import { createZip } from "../src/zip";
import { fixtureContext } from "./fixture";
import "./omit-layer-names.test";

test("normalizes colors, floating point values, keys, and special values", () => {
  assert.deepEqual(
    normalizeValue({ z: 1.23456, color: { r: 1, g: 0.5, b: 0, a: 0.5 }, a: undefined }),
    {
      color: "#FF800080",
      z: 1.235,
    },
  );
  assert.equal(
    stableStringify({ z: 1, a: { z: 2, a: 3 } }),
    '{\n  "a": {\n    "a": 3,\n    "z": 2\n  },\n  "z": 1\n}',
  );
  assert.equal(sanitizeFilename(" Card / Lögö! "), "card-logo");
  const nested = JSON.parse('{"a":{"z":2,"__proto__":3,"a":1},"b":[{"y":2,"x":1}]}');
  assert.equal(stableStringify(nested, 0), '{"a":{"__proto__":3,"a":1,"z":2},"b":[{"x":1,"y":2}]}');
  assert.deepEqual(Object.keys(nested.a), ["z", "__proto__", "a"]);
});

test("preserves prototype-named keys while normalizing nested values", () => {
  const input = JSON.parse('{"__proto__":{"value":1.23456},"nested":{"__proto__":"label"}}');
  const normalized = normalizeValue(input);
  assert.equal(
    stableStringify(normalized as object, 0),
    '{"__proto__":{"value":1.235},"nested":{"__proto__":"label"}}',
  );
  assert.equal(Object.getPrototypeOf(normalized), Object.prototype);
});

test("serializes deterministic valid JSON without losing the canonical model", () => {
  const context = fixtureContext();
  const first = serializeJson(context);
  const second = serializeJson(context);
  assert.equal(first, second);
  assert.deepEqual(JSON.parse(first), context);
});

test("serializes FIGM hierarchy, rich text, bindings, assets, and warnings", () => {
  const context = fixtureContext();
  const figm = serializeFigm(context);
  assert.match(figm, /^FIGM\/1 units=px\nsource document="Checkout" page="Mobile"/);
  assert.match(figm, /FRAME "Payment card" id="12:4" size=343x188/);
  assert.match(figm, / {2}TEXT "Title \\"primary\\"" id="12:5" size=295x24 position=24,24/);
  assert.match(figm, /text="Payment\\nmethod"/);
  assert.match(figm, /bindings=\{"fills":\["\$Text\/Primary"\]\}/);
  assert.match(figm, /RECTANGLE "Hidden alternate"[^\n]+visible=false/);
  assert.match(figm, /"vector:12:9" vector node="12:9" size=40x24 file="assets\/card-logo.svg"/);
  assert.match(figm, /REMOTE_REFERENCE "A remote definition was unavailable" node="12:4"/);
  assert.doesNotMatch(figm, /opacity=1/);
  assert.doesNotMatch(figm, /blendMode="NORMAL"/);
  assert.doesNotMatch(figm, /layoutWrap="NO_WRAP"/);
  assert.equal(countNodes(context.roots), 4);
});

test("serializes a wide subtree without spreading its lines into one function call", () => {
  const context = fixtureContext();
  const count = 150_000;
  context.roots = [
    {
      id: "wide",
      type: "FRAME",
      geometry: {},
      children: Array.from({ length: count }, (_, index) => ({
        id: `layer:${index}`,
        type: "RECTANGLE",
        geometry: {},
      })),
    },
  ];

  const figm = serializeFigm(context);
  assert.equal(figm.match(/\n {2}RECTANGLE /g)?.length, count);
  assert.ok(figm.includes(`\n  RECTANGLE id="layer:${count - 1}"\n`));
});

test("FIGM omits normalized noise while preserving implementation intent", () => {
  const context = fixtureContext();
  const root = context.roots[0];
  const title = root?.children?.[0];
  assert.ok(root && title);

  root.geometry = {
    ...root.geometry,
    constraints: { horizontal: "LEFT", vertical: "TOP" },
    layoutAlign: "INHERIT",
    layoutGrow: 0,
    layoutPositioning: "AUTO",
    maxHeight: null,
    maxWidth: null,
    minHeight: null,
    minWidth: null,
    relativeTransform: [
      [1, 0, 0],
      [0, 1, 0],
    ],
    targetAspectRatio: null,
  };
  root.layout = {
    ...root.layout,
    counterAxisAlignContent: "AUTO",
    counterAxisSpacing: 0,
    gridColumnCount: 0,
    gridColumnGap: 0,
    gridRowCount: 0,
    gridRowGap: 0,
    itemReverseZIndex: false,
    layoutGrids: [],
    layoutSizingHorizontal: "FIXED",
    layoutSizingVertical: "HUG",
    numberOfFixedChildren: 1,
    overflowDirection: "VERTICAL_SCROLLING",
    paddingBottom: 24,
    paddingLeft: 24,
    paddingRight: 24,
    paddingTop: 24,
    primaryAxisAlignItems: "MIN",
    scrollBehavior: "FIXED",
    strokesIncludedInLayout: false,
  };
  root.appearance = {
    ...root.appearance,
    backgroundColor: "#FFFFFF",
    bottomLeftRadius: 16,
    bottomRightRadius: 16,
    clipsContent: true,
    cornerSmoothing: 0,
    dashPattern: [],
    effectStyleId: "",
    effects: [],
    fillStyleId: "",
    maskType: "ALPHA",
    strokeAlign: "INSIDE",
    strokeCap: "NONE",
    strokeJoin: "MITER",
    strokeStyleId: "",
    strokeWeight: 1,
    strokes: [],
    topLeftRadius: 16,
    topRightRadius: 16,
  };
  root.component = {
    componentId: "ComponentID:card",
    componentProperties: { State: { type: "VARIANT", value: "Selected" } },
    exposedInstances: [],
    isExposedInstance: false,
    mainComponent: "ComponentID:card",
    overrides: [{ id: "12:4", overriddenFields: ["width"] }],
    properties: { State: { type: "VARIANT", value: "Selected" } },
    variantProperties: { State: "Selected" },
  };
  title.text = {
    ...title.text,
    characterStyleOverrides: [],
    hangingList: false,
    hangingPunctuation: false,
    listSpacing: 0,
    maxLines: null,
    paragraphIndent: 0,
    paragraphSpacing: 0,
    style: {
      fontFamily: "Inter",
      fontPostScriptName: "Inter-SemiBold",
      fontSize: 20,
      fontStyle: "Semi Bold",
      fontWeight: 600,
      letterSpacing: 0,
      lineHeightPercent: 100,
      lineHeightPx: 24,
      lineHeightUnit: "PIXELS",
      textAlignHorizontal: "LEFT",
      textAlignVertical: "TOP",
      textAutoResize: "HEIGHT",
    },
    styleOverrideTable: {},
    textAlignHorizontal: "LEFT",
    textAlignVertical: "TOP",
    textAutoResize: "HEIGHT",
    textTruncation: "DISABLED",
  };
  const titleRuns = title.text.runs;
  assert.ok(Array.isArray(titleRuns) && isRecord(titleRuns[1]));
  titleRuns[1].lineHeight = {};
  titleRuns[1].fills = [
    {
      gradientStops: [
        { color: "#FF0000", position: 0 },
        { color: "#0000FF", position: 1 },
      ],
      type: "GRADIENT_LINEAR",
    },
  ];
  const icon = root.children?.[1];
  assert.ok(icon?.appearance);
  icon.geometry.y = 180;
  icon.appearance.fills = [{ color: "#E9EFFC", opacity: 0.3, type: "SOLID", visible: false }];
  context.warnings.push(
    { code: "REMOTE_REFERENCE", message: "A remote definition was unavailable", nodeId: "12:5" },
    { code: "REMOTE_REFERENCE", message: "A remote definition was unavailable", nodeId: "12:9" },
  );

  const figm = serializeFigm(context);
  const rootLine = figm.split("\n").find((line) => line.startsWith('FRAME "Payment card"'));
  const titleLine = figm.split("\n").find((line) => line.startsWith('  TEXT "Title'));
  const fixedLine = figm
    .split("\n")
    .find((line) => line.startsWith('  RECTANGLE "Hidden alternate"'));
  const iconLine = figm.split("\n").find((line) => line.startsWith('  VECTOR "Card / logo"'));
  assert.ok(rootLine && titleLine && fixedLine && iconLine);

  assert.match(rootLine, /layoutMode="VERTICAL"/);
  assert.match(rootLine, /padding=24/);
  assert.match(rootLine, /layoutSizingVertical="HUG"/);
  assert.match(rootLine, /overflowDirection="VERTICAL_SCROLLING"/);
  assert.match(rootLine, /numberOfFixedChildren=1/);
  assert.match(rootLine, /scrollBehavior="FIXED"/);
  assert.match(rootLine, /component="Payment card"/);
  assert.match(rootLine, /variants=\{"State":"Selected"\}/);
  assert.match(titleLine, /font="Inter"\/600\/20/);
  assert.match(titleLine, /lineHeight=24/);
  assert.match(titleLine, /runs=\[/, "mixed rich text must retain its styled ranges");
  assert.match(titleLine, /"fills":\[/, "non-solid run paints must stay explicit");
  assert.match(fixedLine, /fixed=true/, "the topmost fixed child must be explicit");
  assert.match(iconLine, /clipped=partial/, "partially clipped content must be explicit");
  assert.doesNotMatch(
    figm,
    /undefined|#E9EFFC/,
    "invalid run values and hidden paints stay omitted",
  );

  for (const noise of [
    "relativeTransform=",
    "constraints=",
    "layoutAlign=",
    "layoutGrow=0",
    'layoutPositioning="AUTO"',
    "minWidth=null",
    "backgroundColor=",
    'blendMode="PASS_THROUGH"',
    'maskType="ALPHA"',
    "strokes=[]",
    "effects=[]",
    'fillStyleId=""',
    "componentId=",
    "componentProperties=",
    "overrides=",
    "isExposedInstance=",
    "characterStyleOverrides=",
    "styleOverrideTable=",
    "lineHeightPercent",
    "fontPostScriptName",
  ]) {
    assert.doesNotMatch(rootLine + titleLine, new RegExp(noise));
  }

  assert.match(
    figm,
    /REMOTE_REFERENCE "A remote definition was unavailable" count=3 nodes=\["12:4","12:5","12:9"\]/,
  );
});

test("FIGM lifts a uniform text run and deduplicates nested vector assets only in projection", () => {
  const context = fixtureContext();
  const root = context.roots[0];
  const title = root?.children?.[0];
  const icon = root?.children?.[1];
  assert.ok(root && title?.text && icon);
  const runs = title.text.runs;
  assert.ok(Array.isArray(runs) && isRecord(runs[0]));
  runs[0].textStyleId = "S:heading";
  title.text.characters = "Payment";
  title.text.runs = [runs[0]];

  const nested: DesignNode = {
    id: "12:11",
    type: "VECTOR",
    name: "Nested logo path",
    geometry: { height: 10, width: 10, x: 2, y: 2 },
    assetRefs: ["vector:12:11"],
  };
  icon.children = [nested];
  context.assets.push({
    id: "vector:12:11",
    kind: "vector",
    nodeId: "12:11",
    name: "Nested logo path",
    filename: "nested-logo-path.svg",
    status: "available",
    width: 10,
    height: 10,
  });

  const figm = serializeFigm(context);
  const titleLine = figm.split("\n").find((line) => line.startsWith('  TEXT "Title'));
  assert.ok(titleLine);
  assert.doesNotMatch(titleLine, /runs=/);
  assert.match(titleLine, /font="Inter"\/600\/20/);
  assert.match(titleLine, /lineHeight=24/);
  assert.match(titleLine, /textStyleId=\$Heading\/Small/);
  const keys = [...titleLine.matchAll(/(?:^| )([A-Za-z][A-Za-z0-9]*)=/g)].map((match) => match[1]);
  assert.equal(new Set(keys).size, keys.length, "uniform text must not emit duplicate keys");
  assert.doesNotMatch(figm, /Nested logo path/, "vector assets replace their descendant paths");
  assert.doesNotMatch(figm, /assets="vector:12:11"|"vector:12:11" vector/);

  const vectorAsset = context.assets.find((asset) => asset.id === icon.assetRefs?.[0]);
  assert.ok(vectorAsset);
  vectorAsset.status = "unavailable";
  assert.match(
    serializeFigm(context),
    /Nested logo path/,
    "unavailable vectors must keep their implementation fallback hierarchy",
  );

  const json = serializeJson(context);
  assert.match(json, /"id": "vector:12:11"/);
  assert.match(json, /"assetRefs": \[\n\s+"vector:12:11"/);
});

test("AI output adds only the documented compact instruction", () => {
  const context = fixtureContext();
  const figm = serializeFigm(context);
  const ai = serializeForAi(context);
  assert.ok(ai.endsWith(figm));
  assert.match(ai, /^Implement this design faithfully\./);
});

test("builds a stable virtual root for multiple selected nodes", () => {
  const first = fixtureContext().roots[0];
  const second = structuredClone(first);
  assert.ok(first && second);
  second.id = "22:4";
  second.name = "Second card";
  const virtual = createVirtualRoot(
    [first, second],
    [
      { x: 100, y: 200, width: 343, height: 188 },
      { x: 500, y: 250, width: 343, height: 188 },
    ],
  );
  assert.deepEqual(virtual.geometry, { x: 100, y: 200, width: 743, height: 238 });
  assert.deepEqual(
    virtual.children?.map((node) => [node.geometry.x, node.geometry.y]),
    [
      [0, 0],
      [400, 50],
    ],
  );
});

test("sniffs supported original image formats", () => {
  assert.deepEqual(sniffImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), {
    mime: "image/png",
    extension: "png",
  });
  assert.deepEqual(sniffImage(new Uint8Array([0xff, 0xd8])), {
    mime: "image/jpeg",
    extension: "jpg",
  });
  assert.deepEqual(sniffImage(new Uint8Array([0x47, 0x49, 0x46])), {
    mime: "image/gif",
    extension: "gif",
  });
});

test("retains only FIGM assets and assigns safe collision-free names", () => {
  const context = fixtureContext();
  const root = context.roots[0];
  assert.ok(root);
  root.assetRefs = ["vector:12:9", "vector:extra", "image:photo"];
  context.assets.push(
    {
      id: "vector:extra",
      kind: "vector",
      nodeId: "12:9",
      name: "Card / logo",
      filename: "unsafe.svg",
      status: "available",
    },
    {
      id: "image:photo",
      kind: "raster",
      nodeId: "12:4",
      name: "Card / logo",
      filename: "old.image",
      status: "available",
      imageHash: "hash",
    },
    {
      id: "vector:unused",
      kind: "vector",
      nodeId: "12:10",
      name: "Card / logo",
      filename: "unused.svg",
      status: "available",
    },
  );
  assert.equal(retainedAssetIds(context).has("vector:unused"), false);
  assignAssetFilenames(context, new Map([["image:photo", "jpg"]]));
  const names = retainedAssets(context).map((asset) => asset.filename);
  assert.equal(new Set(names.map((name) => name.toLowerCase())).size, names.length);
  assert.ok(names.includes("card-logo-2.svg"));
  assert.ok(names.includes("card-logo.jpg"));
});

test("filename suffixes skip occupied names and can themselves be asset names", () => {
  const context = fixtureContext();
  const template = context.assets[1];
  assert.ok(template);
  context.assets = ["Icon-2", "Icon", "ICON", "Icon-3", "icon", "Icon-2"].map((name, i) => ({
    ...template,
    id: String(i),
    name,
  }));
  assignAssetFilenames(context);
  assert.deepEqual(
    context.assets.map((asset) => asset.filename),
    ["icon-2.svg", "icon.svg", "icon-3.svg", "icon-3-2.svg", "icon-4.svg", "icon-2-2.svg"],
  );
});

test("compares canonical snapshots, including replacements, moves, definitions, and rendered assets", () => {
  const baseline = fixtureContext();
  const unchanged = structuredClone(baseline);
  assert.equal(compareContexts(baseline, unchanged).changed, false);

  const current = structuredClone(baseline);
  const root = current.roots[0];
  assert.ok(root?.children);
  const title = root.children[0];
  const icon = root.children[1];
  assert.ok(title && icon);
  root.children = [icon, title, ...root.children.slice(2)];
  if (root.appearance) delete root.appearance.cornerRadius;
  title.text = { ...title.text, characters: "Updated payment" };
  root.children.push({
    id: "12:30",
    type: "RECTANGLE",
    name: "New row",
    geometry: { x: 0, y: 160, width: 100, height: 20 },
  });
  const variable = current.definitions.variables["VariableID:color"];
  assert.ok(variable);
  variable.value = "#FFFFFF";

  const delta = compareContexts(baseline, current);
  assert.equal(delta.changed, true);
  assert.ok(delta.changes.added.some((item) => item.id === "12:30"));
  assert.ok(delta.changes.moved.some((item) => item.id === "12:5"));
  const updatedRoot = delta.changes.updated.find((item) => item.id === "12:4");
  assert.ok(updatedRoot);
  assert.equal(updatedRoot.replace, true);
  assert.equal("cornerRadius" in updatedRoot.node, false);
  assert.match(serializeDelta(delta), /^FIGM\/DELTA\/1\n/);
  assert.match(serializeDelta(delta), /"definitions"/);
});

test("marks rendered vector and screenshot changes as companion-asset changes", () => {
  const baseline = fixtureContext();
  const current = structuredClone(baseline);
  const root = current.roots[0];
  assert.ok(root?.children);
  const title = root.children[0];
  const icon = root.children[1];
  assert.ok(title && icon);
  icon.geometry.width = 48;
  title.text = { ...title.text, characters: "Changed" };
  const delta = compareContexts(baseline, current);
  assert.ok(delta.assetChanges.includes("screenshot:12:4"));
  assert.ok(delta.assetChanges.includes("vector:12:9"));
});

test("creates a readable ZIP without JSON and rejects unsafe or duplicate entries", () => {
  const archive = createZip([
    { name: "design.figm", data: "FIGM/1" },
    { name: "assets/logo.svg", data: "<svg />" },
  ]);
  const read16 = (offset: number): number =>
    (archive[offset] ?? 0) | ((archive[offset + 1] ?? 0) << 8);
  const read32 = (offset: number): number => read16(offset) | (read16(offset + 2) << 16);
  const names: string[] = [];
  for (let offset = 0; read32(offset) === 0x04034b50; ) {
    const nameLength = read16(offset + 26);
    const extraLength = read16(offset + 28);
    const size = read32(offset + 18) >>> 0;
    names.push(new TextDecoder().decode(archive.slice(offset + 30, offset + 30 + nameLength)));
    offset += 30 + nameLength + extraLength + size;
  }
  assert.deepEqual(names, ["design.figm", "assets/logo.svg"]);
  assert.doesNotMatch(names.join("\n"), /\.json/);
  assert.throws(() => createZip([{ name: "../secret", data: "no" }]));
  assert.throws(() =>
    createZip([
      { name: "same", data: "1" },
      { name: "same", data: "2" },
    ]),
  );
});

test("plugin UI keeps every scripted control and result target", () => {
  const html = readFileSync("src/ui.html", "utf8");
  for (const id of [
    "copy-ai",
    "copy-ai-label",
    "copy-json",
    "copy-changes",
    "download-handoff",
    "prepare",
    "include-hidden",
    "include-all",
    "omit-layer-names",
    "status",
    "status-bar",
    "baseline-status",
    "companion-notice",
    "download-from-notice",
    "selection-card",
    "selection-name",
    "selection-meta",
    "output-panel",
    "output-meta",
    "preview",
    "warnings-panel",
    "warnings",
    "assets-panel",
    "assets",
  ]) {
    assert.match(html, new RegExp(`id=["']${id}["']`), `missing #${id}`);
  }
  assert.match(html, /<input id="omit-layer-names" type="checkbox" checked\s*\/>/);
  assert.doesNotMatch(html, /https?:\/\//, "the local-only UI must not load remote resources");
});

test("AI loading follows generation and clipboard work, and clears on interruption or failure", async (t) => {
  const mockElement = () => {
    const attributes = new Map<string, string>();
    return Object.assign(new EventTarget(), {
      textContent: "",
      value: "",
      href: "",
      download: "",
      checked: false,
      disabled: false,
      style: {},
      dataset: {},
      classList: { add: () => undefined, remove: () => undefined, toggle: () => undefined },
      append: () => undefined,
      replaceChildren: () => undefined,
      querySelectorAll: () => [],
      select: () => undefined,
      click: () => undefined,
      remove: () => undefined,
      setAttribute: (key: string, value: string) => attributes.set(key, value),
      removeAttribute: (key: string) => attributes.delete(key),
      getAttribute: (key: string) => attributes.get(key),
    });
  };
  const created: ReturnType<typeof mockElement>[] = [];
  const elements = new Map(
    [...readFileSync("src/ui.html", "utf8").matchAll(/id="([^"]+)"/g)].map((match) => [
      match[1],
      mockElement(),
    ]),
  );
  const get = (id: string) => {
    const element = elements.get(id);
    assert.ok(element, `missing #${id}`);
    return element;
  };
  const sent: UiToPluginMessage[] = [];
  const pluginWindow = {
    onmessage: (_event: { data: { pluginMessage: PluginToUiMessage } }): Promise<void> =>
      Promise.resolve(),
  };
  let finishCopy = () => {};
  let failCopy = false;
  let copyAttempts = 0;
  let copied = "";
  let legacyCopied = "";
  let allowLegacyCopy = false;
  let clickActive = false;
  let requireActivation = true;
  let denyDeferredCopy = false;
  let deferredData: Promise<Blob> | undefined;
  const globals = {
    window: pluginWindow,
    ClipboardItem: class {
      constructor(public data: Record<string, Promise<Blob>>) {}
    },
    document: {
      getElementById: (id: string) => elements.get(id),
      createElement: () => {
        const element = mockElement();
        created.push(element);
        return element;
      },
      body: mockElement(),
      execCommand: () => {
        if (!allowLegacyCopy) return false;
        legacyCopied = created[created.length - 1]?.value ?? "";
        return true;
      },
    },
    parent: {
      postMessage: ({ pluginMessage }: { pluginMessage: UiToPluginMessage }) =>
        sent.push(pluginMessage),
    },
    navigator: {
      clipboard: {
        write: async ([item]: Array<{ data: Record<string, Promise<Blob>> }>) => {
          assert.ok(clickActive, "the deferred clipboard write must start during the click");
          deferredData = item?.data["text/plain"];
          assert.ok(deferredData);
          if (denyDeferredCopy) throw new Error("Clipboard write blocked by Figma");
          const blob = await deferredData;
          copied = await blob.text();
          await new Promise<void>((resolve) => {
            finishCopy = resolve;
          });
        },
        writeText: (text: string) => {
          copyAttempts += 1;
          if (requireActivation && !clickActive) {
            return Promise.reject(new Error("The click has expired"));
          }
          copied = text;
          return failCopy
            ? Promise.reject(new Error("Clipboard unavailable"))
            : new Promise<void>((resolve) => {
                finishCopy = resolve;
              });
        },
      },
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  await import("../src/ui");
  const send = (pluginMessage: PluginToUiMessage) =>
    pluginWindow.onmessage({ data: { pluginMessage } });
  const click = (id: string) => {
    clickActive = true;
    try {
      get(id).dispatchEvent(new Event("click"));
    } finally {
      clickActive = false;
    }
  };
  const idle = () => {
    assert.notEqual(get("copy-ai").getAttribute("aria-busy"), "true");
    assert.equal(get("copy-ai-label").textContent, "Copy for AI");
    assert.equal(get("copy-ai").disabled, false);
  };
  await send({
    type: "SELECTION",
    pageId: "1:1",
    revision: 0,
    selection: [{ id: "12:4", name: "Payment card", type: "FRAME" }],
  });
  click("copy-ai");
  assert.equal(get("copy-ai").getAttribute("aria-busy"), "true");
  assert.equal(get("copy-ai-label").textContent, "Preparing context…");
  assert.equal(get("copy-ai").disabled, true);
  const request = sent[sent.length - 1];
  assert.ok(request?.type === "GENERATE");
  const context = fixtureContext();
  const ai = serializeForAi(context);
  const output = uiOutput({
    context,
    ai,
    figm: serializeFigm(context),
    json: serializeJson(context),
    nodeCount: 4,
  });
  const result = send({
    ...request,
    type: "RESULT",
    output,
  });
  assert.equal(get("copy-ai-label").textContent, "Copying…");
  assert.equal(get("copy-ai").getAttribute("aria-busy"), "true");
  await new Promise<void>((resolve) => setImmediate(resolve));
  finishCopy();
  await result;
  assert.equal(get("status").textContent, "Copied FIGM/1 context · baseline updated");
  assert.equal(copied, ai);
  assert.ok(
    !created.some((el) => el.getAttribute("aria-label")?.startsWith("Download ")),
    "closed panel creates no asset buttons",
  );
  idle();

  let treeReads = 0;
  const roots = context.roots;
  Object.defineProperty(context, "roots", {
    configurable: true,
    enumerable: true,
    get: () => {
      treeReads++;
      return roots;
    },
  });
  click("copy-changes");
  assert.equal(get("status").textContent, "No changes to copy");
  assert.equal(treeReads, 0, "unchanged generated output skips the tree comparison");
  Object.defineProperty(context, "roots", { value: roots, writable: true });

  await send({ type: "STALE", revision: 1 });
  click("copy-changes");
  const deferredChangeRequest = sent[sent.length - 1];
  assert.ok(deferredChangeRequest?.type === "GENERATE");
  const warningEdit = structuredClone(context);
  warningEdit.warnings = [];
  const changeResult = send({
    ...deferredChangeRequest,
    type: "RESULT",
    output: uiOutput({
      context: warningEdit,
      figm: serializeFigm(warningEdit),
      ai: serializeForAi(warningEdit),
      json: serializeJson(warningEdit),
      nodeCount: 4,
    }),
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  finishCopy();
  await changeResult;
  assert.equal(copied, serializeForAi(warningEdit));
  assert.match(get("status").textContent, /copied full FIGM\/1 context · baseline updated/);
  const copiedChanges = copied;

  await send({ type: "STALE", revision: 1 });
  click("copy-changes");
  const changeRequest = sent[sent.length - 1];
  assert.ok(changeRequest?.type === "GENERATE");
  const edited = structuredClone(context);
  const title = edited.roots[0]?.children?.[0];
  assert.ok(title?.text);
  title.text.characters = "New title";
  await send({
    ...changeRequest,
    type: "RESULT",
    output: uiOutput({
      context: edited,
      figm: serializeFigm(edited),
      ai: serializeForAi(edited),
      json: serializeJson(edited),
      nodeCount: 4,
    }),
  });
  assert.equal(get("status").textContent, "Companion assets changed; download a new handoff");
  assert.equal(copied, copiedChanges);

  await send({ type: "STALE", revision: 1 });
  denyDeferredCopy = true;
  allowLegacyCopy = true;
  click("copy-json");
  const jsonRequest = sent[sent.length - 1];
  assert.ok(jsonRequest?.type === "GENERATE");
  await send({ ...jsonRequest, type: "RESULT", output });
  assert.equal(legacyCopied, output.json, "a denied deferred write falls back to legacy copy");
  assert.equal(get("status").textContent, "Copied JSON context");
  allowLegacyCopy = false;
  denyDeferredCopy = false;

  requireActivation = false;
  click("copy-ai");
  assert.equal(get("copy-ai-label").textContent, "Copying…", "cached output still shows copying");
  finishCopy();
  await new Promise<void>((resolve) => setImmediate(resolve));
  idle();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const nextAttempt = async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(100);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  failCopy = true;
  copyAttempts = 0;
  click("copy-ai");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(copyAttempts, 1);
  assert.equal(get("copy-ai-label").textContent, "Copying…");
  failCopy = false;
  await nextAttempt();
  finishCopy();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(copyAttempts, 2, "transient failure retries and stops on success");
  assert.equal(get("status").textContent, "Copied FIGM/1 context · baseline updated");
  idle();

  failCopy = true;
  copyAttempts = 0;
  click("copy-ai");
  await nextAttempt();
  await nextAttempt();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(copyAttempts, 3, "persistent failure stops after three attempts");
  assert.equal(get("status").textContent, "Figma could not access the clipboard");
  idle();

  copyAttempts = 0;
  click("copy-ai");
  await new Promise<void>((resolve) => setImmediate(resolve));
  get("include-hidden").dispatchEvent(new Event("change"));
  await nextAttempt();
  assert.equal(copyAttempts, 1, "changed scope cancels pending retries");
  idle();
  t.mock.timers.reset();

  get("omit-layer-names").checked = true;
  get("omit-layer-names").dispatchEvent(new Event("change"));
  assert.equal(get("copy-changes").disabled, true, "name option invalidates baseline scope");
  click("copy-ai");
  const unnamedRequest = sent[sent.length - 1];
  assert.ok(unnamedRequest?.type === "GENERATE");
  assert.equal(unnamedRequest.options.omitLayerNames, true);
  assert.notEqual(unnamedRequest.scopeKey, request.scopeKey);

  assert.ok(deferredData);
  await send({ type: "STALE", revision: 2 });
  await send({ ...unnamedRequest, type: "RESULT", output });
  await assert.rejects(deferredData, /Copy canceled/);
  click("copy-ai");
  const replacementRequest = sent[sent.length - 1];
  assert.ok(replacementRequest?.type === "GENERATE");
  await send({ type: "STALE", requestId: unnamedRequest.requestId, revision: 2 });
  assert.equal(
    get("copy-ai-label").textContent,
    "Preparing context…",
    "a late stale reply for an old request must not cancel a newer request",
  );
  assert.ok(deferredData);
  await send({ type: "ERROR", requestId: replacementRequest.requestId, message: "Export failed" });
  await assert.rejects(deferredData, /Copy canceled/);
  assert.equal(get("status").textContent, "Export failed");
  idle();
  click("copy-ai");
  await send({ type: "STALE", revision: 3 });
  idle();
  click("copy-ai");
  get("include-hidden").dispatchEvent(new Event("change"));
  idle();
  click("prepare");
  assert.notEqual(
    get("copy-ai").getAttribute("aria-busy"),
    "true",
    "other actions do not animate AI",
  );

  // Figma desktop may expose neither ClipboardItem nor navigator.clipboard.
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
  allowLegacyCopy = true;
  created.length = 0;
  const assetsRequest = sent[sent.length - 1];
  assert.ok(assetsRequest?.type === "GENERATE");
  await send({
    ...assetsRequest,
    type: "RESULT",
    output: uiOutput({
      context,
      ai,
      figm: serializeFigm(context),
      json: serializeJson(context),
      nodeCount: 4,
    }),
  });
  const vector = context.assets.find((asset) => asset.kind === "vector");
  const image = context.assets.find((asset) => asset.kind !== "vector");
  assert.ok(vector);
  assert.ok(image);
  const imageButton = created.find(
    (element) =>
      element.getAttribute("aria-label") === `Select ${image.name} for Figma’s Copy as PNG`,
  );
  assert.ok(imageButton);
  assert.equal(imageButton.disabled, false, "native selection is available without a helper");
  const svgButton = created.find(
    (element) => element.getAttribute("aria-label") === `Copy ${vector.name} as SVG code`,
  );
  assert.ok(svgButton);
  svgButton.dispatchEvent(new Event("click"));
  const assetRequest = sent[sent.length - 1];
  assert.ok(assetRequest?.type === "EXPORT_ASSET");
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
  await send({
    ...assetRequest,
    type: "ASSET",
    filename: vector.filename,
    mime: "image/svg+xml",
    data: svg,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(legacyCopied, svg, "SVG source reaches the legacy clipboard fallback");
  assert.equal(get("status").textContent, `Copied ${vector.name} as SVG code`);

  click("download-handoff");
  const handoff = sent[sent.length - 1];
  assert.ok(handoff?.type === "DOWNLOAD_HANDOFF");
  const buttonQueries = t.mock.method(get("assets"), "querySelectorAll");
  await send({ ...handoff, type: "BUNDLE_PROGRESS", phase: "assets", completed: 4, total: 8 });
  assert.equal(get("status").textContent, "Exporting assets… 4/8");
  assert.equal(get("status-bar").getAttribute("aria-busy"), "true");
  assert.equal(get("download-handoff").disabled, true);
  assert.equal(buttonQueries.mock.callCount(), 0);
  await send({ type: "ERROR", requestId: handoff.requestId, message: "Export failed" });
  assert.equal(get("download-handoff").disabled, false);

  imageButton.dispatchEvent(new Event("click"));
  const imageRequest = sent[sent.length - 1];
  assert.ok(imageRequest?.type === "SELECT_ASSET");
  assert.equal(imageRequest.asset.id, image.id);
  assert.equal(
    created.some((element) => element.download),
    false,
    "copy never downloads a file",
  );
  await send({ type: "ERROR", requestId: imageRequest.requestId, message: "Selection failed" });
  assert.equal(get("status").textContent, "Selection failed");

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        write: async () => {
          throw new Error("Blocked by permissions policy");
        },
      },
    },
  });
  created.length = 0;
  const previousRequests = sent.length;
  click("prepare");
  assert.equal(sent.length, previousRequests, "opening cached assets needs no round trip");
  const directCopy = created.find(
    (element) => element.getAttribute("aria-label") === `Copy ${image.name} as PNG`,
  );
  assert.ok(directCopy);
  directCopy.dispatchEvent(new Event("click"));
  const deniedRequest = sent[sent.length - 1];
  assert.ok(deniedRequest?.type === "EXPORT_ASSET");
  await send({
    ...deniedRequest,
    type: "ASSET",
    filename: image.filename,
    mime: "image/png",
    data: new Uint8Array([137, 80, 78, 71]),
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(sent[sent.length - 1]?.type, "SELECT_ASSET");
  assert.equal(
    created.some((element) => element.download),
    false,
    "denied writes never download",
  );

  await send({ type: "STALE", revision: 4 });
  click("prepare");
  const preview = sent[sent.length - 1];
  assert.ok(preview?.type === "GENERATE");
  const many = Array.from({ length: 51 }, (_, i) => ({
    ...vector,
    id: `item-${i}`,
    name: `Icon ${i}`,
  }));
  created.length = 0;
  await send({ ...preview, type: "RESULT", output: { ...output, assets: many } });
  assert.equal(get("asset-range").textContent, "1–50 of 51");
  assert.equal(
    created.filter((el) => el.getAttribute("aria-label")?.startsWith("Download ")).length,
    50,
  );
  click("asset-next");
  assert.equal(get("asset-range").textContent, "51–51 of 51");
  assert.ok(created.some((el) => el.getAttribute("aria-label") === "Download Icon 50"));
  click("asset-previous");
  assert.equal(get("asset-range").textContent, "1–50 of 51");

  click("download-handoff");
  const missing = sent[sent.length - 1];
  assert.ok(missing?.type === "DOWNLOAD_HANDOFF");
  const bundle = { output, filename: "handoff.zip", requiredIds: ["a", "b"] };
  await send({ ...missing, ...bundle, type: "BUNDLE_RESULT" });
  assert.equal(get("status").textContent, "The handoff was incomplete; retry the download");
  click("download-handoff");
  const valid = sent[sent.length - 1];
  assert.ok(valid?.type === "DOWNLOAD_HANDOFF" && valid.requestId !== missing.requestId);
  await send({
    ...valid,
    type: "BUNDLE_ASSETS",
    assets: [
      { id: "a", filename: "assets/a.svg", mime: "image/svg+xml", data: svg },
      { id: "b", filename: "assets/b.png", mime: "image/png", data: new Uint8Array([1, 2]) },
    ],
  });
  await send({ ...valid, ...bundle, type: "BUNDLE_RESULT" });
  const requests = sent.length;
  click("download-handoff");
  assert.equal(sent.length, requests, "repeat download uses the complete archive");
  assert.equal(created.filter((el) => el.download === "handoff.zip").length, 2);
  await send({ type: "STALE", revision: 5 });
  click("download-handoff");
  assert.equal(sent.length, requests + 1, "a stale archive is never reused");
  assert.equal(sent[sent.length - 1]?.type, "DOWNLOAD_HANDOFF");
});
