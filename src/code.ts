import { retainedAssets } from "./assets";
import { exportAsset, extractSelection, prepareHandoffAssets } from "./extract";
import { type PluginToUiMessage, type UiToPluginMessage, uiOutput } from "./messages";
import { sanitizeFilename } from "./plain";
import type { ExportOptions, GeneratedOutput } from "./types";

declare const __html__: string;

figma.showUI(__html__, {
  width: 400,
  height: 680,
  title: "Figmagent",
  themeColors: true,
});

interface CachedOutput {
  key: string;
  revision: number;
  output: GeneratedOutput;
}

class StaleRequest extends Error {
  constructor() {
    super("The selection or design changed while the export was running");
  }
}

let cache: CachedOutput | undefined;
let revision = 0;
let watchedNodeIds = new Set<string>();
let watchedHasInstance = false;

function refreshWatchedNodes(index?: Map<string, SceneNode>): void {
  const ids = new Set<string>();
  let hasInstance = false;
  for (const root of figma.currentPage.selection) {
    ids.add(root.id);
    if (root.type === "INSTANCE") hasInstance = true;
    index?.set(root.id, root);
    if (index && "findAll" in root) {
      for (const child of root.findAll()) {
        index.set(child.id, child);
        ids.add(child.id);
        if (child.type === "INSTANCE") hasInstance = true;
      }
    }
    let ancestor: BaseNode | null = root.parent;
    while (ancestor && ancestor.type !== "PAGE" && ancestor.type !== "DOCUMENT") {
      ids.add(ancestor.id);
      ancestor = ancestor.parent;
    }
  }

  watchedNodeIds = ids;
  watchedHasInstance = hasInstance;
}

function affectsSelection(event: NodeChangeEvent): boolean {
  return event.nodeChanges.some((change) => {
    if (change.id === figma.currentPage.id) return true;
    if (watchedNodeIds.has(change.id)) return true;
    let node: BaseNode | null = "parent" in change.node ? change.node : null;
    while (node && node.type !== "PAGE" && node.type !== "DOCUMENT") {
      if (watchedNodeIds.has(node.id)) return true;
      if (watchedHasInstance && (node.type === "COMPONENT" || node.type === "COMPONENT_SET"))
        return true;
      node = node.parent;
    }
    return false;
  });
}

function post(message: PluginToUiMessage): void {
  figma.ui.postMessage(message);
}

function selectionKey(options: ExportOptions): string {
  const ids = figma.currentPage.selection.map((node) => node.id).sort();
  return JSON.stringify([
    figma.currentPage.id,
    ids,
    options.includeHidden,
    options.includeAllVariantsAndModes,
    options.omitLayerNames === true,
  ]);
}

function sendSelection(): void {
  refreshWatchedNodes();
  post({
    type: "SELECTION",
    pageId: figma.currentPage.id,
    revision,
    selection: figma.currentPage.selection.map((node) => ({
      id: node.id,
      name: node.name,
      type: node.type,
    })),
  });
}

function sendError(error: unknown, requestId?: number): void {
  const message = error instanceof Error ? error.message : "Unexpected plugin error";
  post(
    requestId === undefined ? { type: "ERROR", message } : { type: "ERROR", requestId, message },
  );
}

function sendStale(requestId: number): void {
  post({ type: "STALE", requestId, revision });
}

function isCurrent(requestRevision: number, scopeKey: string, options: ExportOptions): boolean {
  return requestRevision === revision && scopeKey === selectionKey(options);
}

async function generatedOutput(
  options: ExportOptions,
  requestRevision: number,
  scopeKey: string,
): Promise<GeneratedOutput> {
  if (!isCurrent(requestRevision, scopeKey, options)) throw new StaleRequest();
  if (cache?.key === scopeKey && cache.revision === requestRevision) return cache.output;
  // Track detached/deleted descendants before the first async read. Reuse this
  // index for extraction and release live node references when it completes.
  const index = new Map<string, SceneNode>();
  refreshWatchedNodes(index);
  const output = await extractSelection(options, index);
  if (!isCurrent(requestRevision, scopeKey, options)) throw new StaleRequest();
  cache = { key: scopeKey, revision: requestRevision, output };
  for (const id of Object.keys(output.context.definitions.components)) watchedNodeIds.add(id);
  return output;
}

function invalidate(): void {
  revision += 1;
  cache = undefined;
  post({ type: "STALE", revision });
}

figma.on("selectionchange", () => {
  invalidate();
  sendSelection();
});

let watchedPage = figma.currentPage;
refreshWatchedNodes();
const invalidateForDocumentChange = (event: NodeChangeEvent) => {
  if (!affectsSelection(event)) return;
  invalidate();
  refreshWatchedNodes();
};
watchedPage.on("nodechange", invalidateForDocumentChange);
figma.on("currentpagechange", () => {
  watchedPage.off("nodechange", invalidateForDocumentChange);
  watchedPage = figma.currentPage;
  watchedPage.on("nodechange", invalidateForDocumentChange);
  invalidate();
  sendSelection();
});

figma.ui.onmessage = async (message: UiToPluginMessage) => {
  if (message.type === "READY") {
    sendSelection();
    return;
  }

  if (message.type === "GENERATE") {
    try {
      const output = await generatedOutput(message.options, message.revision, message.scopeKey);
      if (!isCurrent(message.revision, message.scopeKey, message.options)) throw new StaleRequest();
      post({
        type: "RESULT",
        requestId: message.requestId,
        revision: message.revision,
        scopeKey: message.scopeKey,
        output: uiOutput(output),
      });
    } catch (error) {
      if (
        error instanceof StaleRequest ||
        !isCurrent(message.revision, message.scopeKey, message.options)
      )
        sendStale(message.requestId);
      else sendError(error, message.requestId);
    }
    return;
  }

  if (message.type === "DOWNLOAD_HANDOFF") {
    try {
      const output = await generatedOutput(message.options, message.revision, message.scopeKey);
      if (!isCurrent(message.revision, message.scopeKey, message.options)) throw new StaleRequest();
      const required = retainedAssets(output.context);
      const total = required.length;
      let lastProgress = Date.now();
      post({
        type: "BUNDLE_PROGRESS",
        requestId: message.requestId,
        revision: message.revision,
        scopeKey: message.scopeKey,
        phase: "assets",
        completed: 0,
        total,
      });
      const assets = await prepareHandoffAssets(
        output,
        (progress) => {
          if (revision !== message.revision) throw new StaleRequest();
          const now = Date.now();
          if (progress.completed !== total && now - lastProgress < 80) return;
          lastProgress = now;
          post({
            type: "BUNDLE_PROGRESS",
            requestId: message.requestId,
            revision: message.revision,
            scopeKey: message.scopeKey,
            phase: "assets",
            completed: progress.completed,
            total: progress.total,
          });
        },
        required,
      );
      if (!isCurrent(message.revision, message.scopeKey, message.options)) throw new StaleRequest();
      // Bound both item count and payload size. No asynchronous work occurs
      // between this revision check and posting the final result.
      for (let start = 0; start < assets.length; ) {
        let end = start;
        let size = 0;
        while (end < assets.length && end - start < 128) {
          const data = assets[end]?.data;
          const bytes = typeof data === "string" ? data.length * 2 : (data?.length ?? 0);
          if (end > start && size + bytes > 2 * 1024 * 1024) break;
          size += bytes;
          end++;
        }
        post({
          type: "BUNDLE_ASSETS",
          requestId: message.requestId,
          revision: message.revision,
          scopeKey: message.scopeKey,
          assets: assets.slice(start, end),
        });
        start = end;
      }
      const root = output.context.roots[0];
      const name = message.options.omitLayerNames
        ? "handoff"
        : root && root.type !== "SELECTION"
          ? (root.name ?? root.id)
          : output.context.source.document;
      post({
        type: "BUNDLE_RESULT",
        requiredIds: required.map((asset) => asset.id),
        filename: `${sanitizeFilename(name)}.zip`,
        requestId: message.requestId,
        revision: message.revision,
        scopeKey: message.scopeKey,
        output: uiOutput(output),
      });
    } catch (error) {
      if (
        error instanceof StaleRequest ||
        !isCurrent(message.revision, message.scopeKey, message.options)
      )
        sendStale(message.requestId);
      else sendError(error, message.requestId);
    }
    return;
  }

  if (message.type === "EXPORT_ASSET" || message.type === "SELECT_ASSET") {
    try {
      if (!cache || cache.revision !== message.revision || cache.key !== message.scopeKey)
        throw new Error("Generate the selection again before using this asset");
      const knownAsset = cache.output.context.assets.find((asset) => asset.id === message.asset.id);
      if (!knownAsset) throw new Error("Generate the selection again before using this asset");
      if (message.type === "SELECT_ASSET") {
        const node = await figma.getNodeByIdAsync(knownAsset.nodeId);
        if (!cache || cache.revision !== message.revision || cache.key !== message.scopeKey) {
          sendStale(message.requestId);
          return;
        }
        if (!node || node.type === "DOCUMENT" || node.type === "PAGE" || node.removed)
          throw new Error("This asset's source layer is no longer available");
        figma.currentPage.selection = [node];
        figma.viewport.scrollAndZoomIntoView([node]);
        figma.closePlugin(
          "Layer selected. Press ⌘⇧C (Mac) or Ctrl+Shift+C (Windows) to copy as PNG.",
        );
        return;
      }
      const result = await exportAsset(knownAsset);
      if (!cache || cache.revision !== message.revision || cache.key !== message.scopeKey) {
        sendStale(message.requestId);
        return;
      }
      post({
        type: "ASSET",
        requestId: message.requestId,
        revision: message.revision,
        scopeKey: message.scopeKey,
        filename: result.filename,
        mime: result.mime,
        data: result.data,
      });
    } catch (error) {
      if (!cache || cache.revision !== message.revision || cache.key !== message.scopeKey)
        sendStale(message.requestId);
      else sendError(error, message.requestId);
    }
  }
};
