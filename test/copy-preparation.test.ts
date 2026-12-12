import assert from "node:assert/strict";
import test from "node:test";
import { exportAsset, extractSelection, prepareHandoffAssets } from "../src/extract";
import { serializeFigm, serializeJson } from "../src/serialize";

function mockFigma(t: test.TestContext, failResources = false, hangResources = false) {
  const calls: { nodeId: string; includeChildren: boolean }[] = [];
  let imageReads = 0;
  const resources = [
    { nodeId: "root", name: "Root docs", url: "https://example.com/root" },
    {
      nodeId: "nested",
      inheritedNodeId: "main",
      name: "Inherited",
      url: "https://example.com/main",
    },
    { nodeId: "hidden", name: "Hidden docs", url: "https://example.com/hidden" },
  ];
  const node = (id: string, type = "FRAME", visible = true) => ({
    id,
    type,
    visible,
    name: "Image",
    width: 10,
    height: 10,
    x: 0,
    y: 0,
    exportSettings: [],
    isAsset: false,
    fills: id === "nested" ? [{ type: "IMAGE", imageHash: "image" }] : [],
    getMainComponentAsync: async () => ({ id: "main", name: "Main", key: "key", remote: false }),
    getDevResourcesAsync: async ({ includeChildren }: { includeChildren: boolean }) => {
      calls.push({ nodeId: id, includeChildren });
      if (failResources) throw new Error("Resources offline");
      if (hangResources) return new Promise<never>(() => {});
      return includeChildren ? resources : resources.filter((resource) => resource.nodeId === id);
    },
  });
  const nested = node("nested", "INSTANCE");
  const hidden = node("hidden", "INSTANCE", false);
  const child = { ...node("child", "INSTANCE"), children: [nested, hidden] };
  const rawNested = { id: "nested", type: "INSTANCE" };
  const raw = {
    id: "root",
    type: "FRAME",
    children: [
      {
        id: "child",
        type: "INSTANCE",
        children: [rawNested, { id: "hidden", type: "INSTANCE", visible: false }],
      },
    ],
  };
  const root = {
    ...node("root"),
    children: [child],
    findAll: () => [child, nested, hidden],
    exportAsync: async ({ format }: { format: string }) =>
      format === "JSON_REST_V1" ? { document: raw } : new Uint8Array([137, 80, 78, 71]),
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, "figma");
  Object.defineProperty(globalThis, "figma", {
    configurable: true,
    value: {
      currentPage: { selection: [root], name: "Page" },
      root: { name: "Document" },
      getNodeByIdAsync: async () => root,
      getImageByHash: () => ({
        getBytesAsync: async () => {
          imageReads += 1;
          return new Uint8Array([137, 80, 78, 71]);
        },
      }),
    },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "figma", original);
    else Reflect.deleteProperty(globalThis, "figma");
  });
  return { calls, imageReads: () => imageReads, resources, root, raw, child, nested, rawNested };
}

const options = { includeHidden: false, includeAllVariantsAndModes: false };

test("copy resolves local styles only on layers included in the export", async (t) => {
  const { root, raw, rawNested } = mockFigma(t);
  Object.assign(root, { strokeStyleId: "live" });
  Object.assign(raw, { fillStyleId: "root" });
  Object.assign(rawNested, { styleOverrideTable: { 1: { textStyleId: "nested" } } });
  Object.assign(raw.children[0]?.children[1] ?? {}, { fillStyleId: "hidden" });
  raw.children[0]?.children.push({ ...rawNested, id: "raw-only", type: "RECTANGLE" });
  Object.assign(raw.children[0]?.children[2] ?? {}, { effectStyleId: "raw-only" });
  const calls: string[] = [];
  Object.assign(figma, {
    getStyleByIdAsync: async (id: string) => {
      calls.push(id);
      return { name: id, type: "PAINT", remote: false };
    },
  });

  for (const includeHidden of [false, true]) {
    calls.length = 0;
    const output = await extractSelection({ ...options, includeHidden });
    const expected = includeHidden
      ? ["hidden", "live", "nested", "raw-only", "root"]
      : ["live", "nested", "raw-only", "root"];
    assert.deepEqual(calls.sort(), expected);
    assert.deepEqual(Object.keys(output.context.definitions.styles).sort(), expected);
  }
});

test("copy shares collection lookups while resolving each variable for its consumer", async (t) => {
  const { raw, rawNested, root, nested } = mockFigma(t);
  const alias = (id: string) => ({ type: "VARIABLE_ALIAS", id });
  Object.assign(raw, { boundVariables: { width: alias("a"), height: alias("b") } });
  Object.assign(rawNested, { boundVariables: { width: alias("c"), height: alias("d") } });
  Object.assign(root, { resolvedVariableModes: { shared: "light" } });
  Object.assign(nested, { resolvedVariableModes: { shared: "dark" } });
  const calls: string[] = [];
  Object.assign(figma, {
    variables: {
      getVariableByIdAsync: async (id: string) => ({
        name: id,
        variableCollectionId: id === "d" ? "other" : "shared",
        resolvedType: "STRING",
        remote: false,
        resolveForConsumer: (consumer: SceneNode) => ({ value: `${consumer.id}:${id}` }),
      }),
      getVariableCollectionByIdAsync: async (id: string) => {
        calls.push(id);
        return {
          name: id,
          modes: [
            { modeId: "light", name: "Light" },
            { modeId: "dark", name: "Dark" },
          ],
        };
      },
    },
  });

  for (let run = 0; run < 2; run += 1) {
    calls.length = 0;
    const { context } = await extractSelection(options);
    assert.deepEqual(calls.sort(), ["other", "shared"]);
    const { a, b, c, d } = context.definitions.variables;
    assert.deepEqual(
      [a?.value, b?.value, c?.value, d?.value],
      ["root:a", "root:b", "nested:c", "nested:d"],
    );
    assert.deepEqual([a?.mode, b?.mode, c?.mode, d?.mode], ["Light", "Light", "Dark", "Light"]);
    assert.deepEqual(
      [a?.collection, b?.collection, c?.collection, d?.collection],
      ["shared", "shared", "shared", "other"],
    );
  }

  const getCollection = figma.variables.getVariableCollectionByIdAsync;
  let failed = false;
  t.mock.method(figma.variables, "getVariableCollectionByIdAsync", async (id: string) => {
    if (id === "shared" && !failed) {
      failed = true;
      throw new Error("Collection temporarily unavailable");
    }
    return getCollection(id);
  });
  const { context } = await extractSelection(options);
  assert.equal(context.warnings.filter(({ code }) => code === "VARIABLE_UNAVAILABLE").length, 2);
  assert.equal(context.definitions.variables.c?.value, "nested:c");
});

test("large extraction matches the full serializers with or without earlier warnings", async (t) => {
  const { rawNested, nested } = mockFigma(t);
  Object.assign(rawNested, { name: '"\\line\n'.repeat(40_000) });

  for (const failProperties of [false, true]) {
    if (failProperties) {
      Object.defineProperty(nested, "componentProperties", {
        get() {
          throw new Error('Invalid "property"\nPath: C:\\missing');
        },
      });
    }
    const output = await extractSelection(options);
    const originalContext = { ...output.context, warnings: output.context.warnings.slice(0, -1) };
    assert.equal(originalContext.warnings.length, Number(failProperties));
    assert.deepEqual(output.context.warnings[output.context.warnings.length - 1], {
      code: "LARGE_OUTPUT",
      message: `Output size is ${serializeFigm(originalContext).length.toLocaleString()} compact / ${serializeJson(originalContext).length.toLocaleString()} JSON characters; select a smaller subtree if needed.`,
    });
    assert.equal(output.figm, serializeFigm(output.context));
    assert.equal(output.json, serializeJson(output.context));
    assert.ok(output.ai.endsWith(output.figm));
  }
});

test("handoff keeps instances when Figma cannot read their component properties", async (t) => {
  const { child, nested, rawNested } = mockFigma(t);
  const message = "in get_componentProperties: Component set for node has existing errors";
  Object.defineProperty(nested, "componentProperties", {
    get() {
      throw new Error(message);
    },
  });
  const properties = { State: { type: "VARIANT", value: "Selected" } };
  Object.assign(rawNested, { componentProperties: properties });
  Object.assign(child, { componentProperties: properties });

  const output = await extractSelection(options);
  const [root] = output.context.roots;
  const parent = root?.children?.[0];
  const instance = parent?.children?.[0];
  assert.equal(output.nodeCount, 3);
  assert.deepEqual(parent?.component?.properties, properties);
  assert.equal(instance?.component?.mainComponent, "main");
  assert.deepEqual(instance?.component?.componentProperties, properties);
  assert.deepEqual(output.context.warnings, [
    { code: "COMPONENT_PROPERTIES_UNAVAILABLE", message, nodeId: "nested" },
  ]);
  assert.ok((await prepareHandoffAssets(output)).some((asset) => asset.id === "image:image"));
});

test("copy batches subtree resources, preserves inherited links, and never reads image bytes", async (t) => {
  const mock = mockFigma(t);
  const output = await extractSelection(options);
  assert.deepEqual(mock.calls, [{ nodeId: "root", includeChildren: true }]);
  assert.equal(mock.imageReads(), 0);
  const root = output.context.roots[0];
  assert.deepEqual(root?.devResources, [mock.resources[0]]);
  assert.deepEqual(root?.children?.[0]?.children?.[0]?.devResources, [mock.resources[1]]);
  assert.equal(root?.children?.[0]?.children?.length, 1);
  assert.doesNotMatch(output.figm, /Hidden docs/);
  const raster = output.context.assets.find((asset) => asset.kind === "raster");
  assert.ok(raster);
  assert.match(raster.filename, /\.bin$/);
  assert.ok(output.figm.includes(`assets/${raster.filename}`));
  const individual = await exportAsset(raster);
  assert.equal(
    individual.filename,
    raster.filename,
    "individual downloads must match copied references",
  );
  assert.equal(individual.mime, "image/png");
  const handoff = await prepareHandoffAssets(output);
  const image = handoff.find((asset) => asset.id === raster.id);
  assert.ok(image);
  assert.match(image.filename, /\.png$/);
  assert.ok(output.figm.includes(image.filename));
  assert.equal(mock.imageReads(), 2, "read once per requested individual or bundle download");
});

test("copy bounds root reads and preserves the order and positions of successful roots", async (t) => {
  mockFigma(t);
  const exports: string[] = [];
  const resourceReads: string[] = [];
  let releaseFailedRoot = () => {};
  const slowResourceRead = new Promise<void>((resolve) => {
    releaseFailedRoot = resolve;
  });
  const allIds = Array.from({ length: 10 }, (_, index) => `root-${index}`);
  const roots = allIds.map((id, index) => ({
    id,
    name: id,
    type: "FRAME",
    width: 10,
    height: 10,
    exportSettings: [],
    absoluteBoundingBox: { x: index, y: 0, width: 10, height: 10 },
    exportAsync: async () => {
      exports.push(id);
      if (index === 4) throw new Error("Invalid root");
      return { document: { id, name: id, type: "FRAME" } };
    },
    getDevResourcesAsync: async () => {
      resourceReads.push(id);
      if (index === 4) await slowResourceRead;
      if (index === 7) throw new Error("Offline");
      return [{ nodeId: id, name: id }];
    },
  }));
  Object.assign(figma.currentPage, { selection: roots.reverse() });

  const pending = extractSelection(options);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const firstExports = [...exports];
  const firstResourceReads = [...resourceReads];
  releaseFailedRoot();
  const output = await pending;

  assert.deepEqual(firstExports, allIds.slice(0, 8));
  assert.deepEqual(firstResourceReads, firstExports);
  assert.deepEqual(exports, allIds);
  assert.deepEqual(resourceReads, allIds);
  const children = output.context.roots[0]?.children;
  assert.deepEqual(
    children?.map(({ id }) => id),
    allIds.filter((id) => id !== "root-4"),
  );
  assert.deepEqual(children?.[0]?.devResources, [{ nodeId: "root-0", name: "root-0" }]);
  assert.equal(children?.find(({ id }) => id === "root-5")?.geometry.x, 5);
  assert.deepEqual(output.context.warnings, [
    { code: "ROOT_EXPORT_FAILED", message: "Invalid root", nodeId: "root-4" },
    { code: "DEV_RESOURCES_UNAVAILABLE", message: "Offline", nodeId: "root-7" },
  ]);
});

test("handoff overlaps asset reads with a limit and keeps archive order", async (t) => {
  mockFigma(t);
  const output = await extractSelection(options);
  const root = output.context.roots[0];
  const raster = output.context.assets.find((asset) => asset.kind === "raster");
  assert.ok(root && raster);
  root.assetRefs ??= [];
  for (let i = 0; i < 7; i += 1) {
    const id = `image:${i}`;
    output.context.assets.push({ ...raster, id, imageHash: id });
    root.assetRefs.push(id);
  }

  let release!: () => void;
  const slow = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = 0;
  let active = 0;
  let peak = 0;
  const png = new Uint8Array([137, 80, 78, 71]);
  t.mock.method(figma, "getImageByHash", () => ({
    getBytesAsync: async () => {
      active += 1;
      peak = Math.max(peak, active);
      if (++started === 1) await slow;
      else await Promise.resolve();
      active -= 1;
      return png;
    },
  }));
  const progress: number[] = [];
  const pending = prepareHandoffAssets(output, ({ completed }) => progress.push(completed));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(started, 8, "other reads keep running while the first slot is blocked");
  release();
  const assets = await pending;

  assert.equal(peak, 4);
  assert.deepEqual(progress, [4, 8, 9]);
  assert.deepEqual(
    assets.map(({ id }) => id),
    [...output.context.assets].sort((a, b) => a.id.localeCompare(b.id)).map(({ id }) => id),
  );
  assert.equal(new Set(assets.map(({ filename }) => filename)).size, assets.length);
  for (const { filename } of assets) assert.ok(output.figm.includes(`file="${filename}"`));
});

test("handoff reuses formatted output when exported asset metadata is already current", async (t) => {
  const mock = mockFigma(t);
  const output = await extractSelection(options);
  const files = await prepareHandoffAssets(output);
  Object.freeze(output);
  assert.deepEqual(await prepareHandoffAssets(output), files);
  assert.equal(mock.imageReads(), 2);
});

test("a failed asset export leaves the cached output untouched", async (t) => {
  mockFigma(t);
  const output = await extractSelection(options);
  const raster = output.context.assets.find((asset) => asset.kind === "raster");
  assert.ok(raster);
  raster.status = "unavailable";
  const before = structuredClone(output);
  t.mock.method(figma, "getNodeByIdAsync", async () => null);

  await assert.rejects(prepareHandoffAssets(output), /Required asset "Image" failed/);
  assert.deepEqual(output, before);
});

test("failed subtree resource lookup reports one warning and still exports nested components", async (t) => {
  const mock = mockFigma(t, true);
  const output = await extractSelection(options);
  assert.deepEqual(mock.calls, [{ nodeId: "root", includeChildren: true }]);
  assert.equal(output.nodeCount, 3);
  assert.deepEqual(output.context.warnings, [
    {
      code: "DEV_RESOURCES_UNAVAILABLE",
      message: "Resources offline",
      nodeId: "root",
    },
  ]);
});

test("unresponsive developer resources cannot block copying the design indefinitely", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  mockFigma(t, false, true);
  const pending = extractSelection(options);
  t.mock.timers.tick(3_000);
  const output = await pending;
  assert.equal(output.nodeCount, 3);
  assert.deepEqual(output.context.warnings, [
    {
      code: "DEV_RESOURCES_UNAVAILABLE",
      message: "Developer resources timed out after 3 seconds",
      nodeId: "root",
    },
  ]);
});
