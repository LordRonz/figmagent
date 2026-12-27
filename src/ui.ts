import {
  type PendingTextCopy,
  startTextCopy,
  supportsClipboardWrite,
  writeAssetToClipboard,
} from "./clipboard";
import { compareContexts, serializeDelta } from "./delta";
import type { PluginToUiMessage, UiOutput, UiToPluginMessage } from "./messages";
import { groupWarnings } from "./plain";
import { AI_PREAMBLE } from "./serialize";
import type { AssetDescriptor, DesignContext, ExportOptions } from "./types";
import { handoffChecksum, prewarmWasm, snapshotFromJson } from "./wasm";
import { createZip, type ZipEntry } from "./zip";

const element = <T extends HTMLElement>(id: string): T => {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing UI element: ${id}`);
  return found as T;
};

const copyAi = element<HTMLButtonElement>("copy-ai");
const copyAiLabel = element<HTMLElement>("copy-ai-label");
const copyJson = element<HTMLButtonElement>("copy-json");
const copyChangesButton = element<HTMLButtonElement>("copy-changes");
const downloadHandoffButton = element<HTMLButtonElement>("download-handoff");
const prepare = element<HTMLButtonElement>("prepare");
const includeHidden = element<HTMLInputElement>("include-hidden");
const includeAll = element<HTMLInputElement>("include-all");
const omitNames = element<HTMLInputElement>("omit-layer-names");
const status = element<HTMLElement>("status");
const statusBar = element<HTMLDivElement>("status-bar");
const baselineStatus = element<HTMLElement>("baseline-status");
const companionNotice = element<HTMLElement>("companion-notice");
const downloadFromNotice = element<HTMLButtonElement>("download-from-notice");
const selectionCard = element<HTMLElement>("selection-card");
const selectionName = element<HTMLElement>("selection-name");
const selectionMeta = element<HTMLElement>("selection-meta");
const outputPanel = element<HTMLElement>("output-panel");
const outputMeta = element<HTMLElement>("output-meta");
const preview = element<HTMLElement>("preview");
const warningsPanel = element<HTMLElement>("warnings-panel");
const warningsList = element<HTMLUListElement>("warnings");
const assetsPanel = element<HTMLDetailsElement>("assets-panel");
const assetPages = element<HTMLElement>("asset-pages");
const previousPage = element<HTMLButtonElement>("asset-previous");
const nextPage = element<HTMLButtonElement>("asset-next");
const assetRange = element<HTMLElement>("asset-range");
const pageSize = 50;
let assetStart = 0;
const assetsList = element<HTMLUListElement>("assets");
const assetClipboardNotice = element<HTMLElement>("asset-clipboard-notice");

type ActionKind = "ai" | "json" | "preview" | "changes";
type PendingAction =
  | {
      kind: ActionKind;
      scopeKey: string;
      revision: number;
      viewRevision: number;
      clipboard?: PendingTextCopy;
    }
  | {
      kind: "asset";
      asset: AssetDescriptor;
      resolve: (asset: BundleAsset) => void;
      reject: (error: Error) => void;
      scopeKey: string;
      revision: number;
      viewRevision: number;
    }
  | { kind: "handoff"; scopeKey: string; revision: number; viewRevision: number };

interface Baseline {
  json: string;
  scopeKey: string;
  snapshot: string;
}

interface BundleAsset {
  filename: string;
  mime: string;
  data: Uint8Array | string;
}

let requestId = 0;
let viewRevision = 0;
let pluginRevision = 0;
const pending = new Map<number, PendingAction>();
const bundleAssets = new Map<number, Map<string, BundleAsset>>();
let hasSelection = false;
let pageId = "";
let selectedIds: string[] = [];
let scopeKeyCache = "";
let cachedOutput: UiOutput | undefined;
let cachedScopeKey = "";
// Keep at most one small completed archive for repeat downloads of this revision.
const maxCachedArchiveBytes = 16 * 1024 * 1024;
let cachedArchive: { filename: string; blob: Blob } | undefined;
let baseline: Baseline | undefined;

function post(message: UiToPluginMessage): void {
  parent.postMessage({ pluginMessage: message }, "*");
}

function options(): ExportOptions {
  return {
    includeHidden: includeHidden.checked,
    includeAllVariantsAndModes: includeAll.checked,
    omitLayerNames: omitNames.checked,
  };
}

function currentScopeKey(): string {
  if (scopeKeyCache) return scopeKeyCache;
  const current = options();
  scopeKeyCache = JSON.stringify([
    pageId,
    [...selectedIds].sort(),
    current.includeHidden,
    current.includeAllVariantsAndModes,
    current.omitLayerNames === true,
  ]);
  return scopeKeyCache;
}

function currentAction(action: PendingAction, scopeKey: string, revision: number): boolean {
  return (
    action.scopeKey === scopeKey &&
    action.revision === revision &&
    action.viewRevision === viewRevision &&
    action.scopeKey === currentScopeKey() &&
    action.revision === pluginRevision
  );
}

function canCopyChanges(): boolean {
  return hasSelection && baseline !== undefined && baseline.scopeKey === currentScopeKey();
}

function updateBaselineStatus(): void {
  if (!baseline) {
    baselineStatus.textContent = "No baseline yet · create a full handoff first.";
    return;
  }
  baselineStatus.textContent =
    baseline.scopeKey === currentScopeKey()
      ? `Baseline ${baseline.snapshot.slice(-8)} · compares against the last successful handoff`
      : "Baseline scope changed · create a new full handoff before copying changes.";
}

function setActionState(disabled: boolean): void {
  if (!disabled) {
    copyAi.removeAttribute("aria-busy");
    copyAiLabel.textContent = "Copy for AI";
  }
  copyAi.disabled = disabled || !hasSelection;
  copyJson.disabled = disabled || !hasSelection;
  copyChangesButton.disabled = disabled || !canCopyChanges();
  downloadHandoffButton.disabled = disabled || !hasSelection;
  prepare.disabled = disabled || !hasSelection;
  downloadFromNotice.disabled = disabled || !hasSelection;
  assetsPanel.inert = disabled;
}

function setBusy(message: string, aiLabel?: string): void {
  copyAi.setAttribute("aria-busy", String(aiLabel !== undefined));
  copyAiLabel.textContent = aiLabel ?? "Copy for AI";
  statusBar.dataset.tone = "busy";
  statusBar.setAttribute("aria-busy", "true");
  status.textContent = message;
  setActionState(true);
}

function setReady(message = "Ready", tone: "neutral" | "success" = "neutral"): void {
  statusBar.dataset.tone = tone;
  statusBar.removeAttribute("aria-busy");
  status.textContent = message;
  updateBaselineStatus();
  setActionState(false);
}

function setError(message: string): void {
  statusBar.dataset.tone = "error";
  statusBar.removeAttribute("aria-busy");
  status.textContent = message;
  updateBaselineStatus();
  setActionState(false);
}

function clearOutput(): void {
  cachedOutput = undefined;
  cachedArchive = undefined;
  assetsList.replaceChildren();
  warningsList.replaceChildren();
  cachedScopeKey = "";
  outputPanel.classList.add("hidden");
  warningsPanel.classList.add("hidden");
  assetsPanel.classList.add("hidden");
}

function invalidateView(): void {
  scopeKeyCache = "";
  viewRevision += 1;
  for (const action of pending.values()) {
    if (action.kind === "asset") action.reject(new Error("The design changed; generate again."));
    else if ("clipboard" in action) action.clipboard?.cancel();
  }
  pending.clear();
  bundleAssets.clear();
  clearOutput();
  companionNotice.classList.add("hidden");
}

async function copyText(text: string): Promise<void> {
  const startedAtRevision = viewRevision;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      if (startedAtRevision !== viewRevision) return;
    }
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.append(textarea);
      try {
        textarea.select();
        if (document.execCommand("copy")) return;
      } catch {
        // Clipboard access can fail temporarily in Figma's embedded UI.
      } finally {
        textarea.remove();
      }
    }
  }
  throw new Error("Figma could not access the clipboard");
}

function requestGenerate(kind: ActionKind): void {
  if (kind === "preview" && cachedOutput && cachedScopeKey === currentScopeKey()) {
    assetsPanel.open = true;
    renderAssetPage();
    setReady("Assets are ready to copy or download", "success");
    return;
  }
  void prewarmWasm();
  const id = ++requestId;
  const scopeKey = currentScopeKey();
  const action: PendingAction = { kind, scopeKey, revision: pluginRevision, viewRevision };
  if (kind === "ai" || kind === "json" || kind === "changes") {
    const clipboard = startTextCopy();
    if (clipboard) action.clipboard = clipboard;
  }
  pending.set(id, action);
  setBusy(
    kind === "preview" ? "Preparing assets…" : "Generating design context…",
    kind === "ai" ? "Preparing context…" : undefined,
  );
  post({ type: "GENERATE", requestId: id, revision: pluginRevision, scopeKey, options: options() });
}

function requestHandoff(): void {
  if (cachedArchive && cachedOutput && cachedScopeKey === currentScopeKey()) {
    try {
      downloadBlob(cachedArchive.filename, cachedArchive.blob);
      establishBaseline(cachedOutput, cachedScopeKey);
      setReady(`Downloaded ${cachedArchive.filename} · baseline updated`, "success");
    } catch (error) {
      setError(error instanceof Error ? error.message : "Download failed");
    }
    return;
  }
  void handoffChecksum();
  const id = ++requestId;
  const scopeKey = currentScopeKey();
  pending.set(id, { kind: "handoff", scopeKey, revision: pluginRevision, viewRevision });
  bundleAssets.set(id, new Map());
  setBusy("Preparing handoff…");
  post({
    type: "DOWNLOAD_HANDOFF",
    requestId: id,
    revision: pluginRevision,
    scopeKey,
    options: options(),
  });
}

async function copyOutput(
  kind: "ai" | "json",
  output: UiOutput,
  scopeKey: string,
  actionRevision: number,
  actionViewRevision: number,
  clipboard?: PendingTextCopy,
): Promise<void> {
  const isCurrent = () =>
    scopeKey === currentScopeKey() &&
    actionRevision === pluginRevision &&
    actionViewRevision === viewRevision;
  setBusy("Copying design context…", kind === "ai" ? "Copying…" : undefined);
  try {
    const text = kind === "ai" ? AI_PREAMBLE + output.figm : output.json;
    const copied = clipboard ? await clipboard.finish(text) : false;
    if (!isCurrent()) return;
    if (!copied) await copyText(text);
    if (!isCurrent()) return;
    if (kind === "ai") establishBaseline(output, scopeKey);
    setReady(
      kind === "ai" ? "Copied FIGM/1 context · baseline updated" : "Copied JSON context",
      "success",
    );
  } catch (error) {
    if (isCurrent()) setError(error instanceof Error ? error.message : "Copy failed");
  }
}

function establishBaseline(
  output: UiOutput,
  scopeKey: string,
  snapshot = baseline?.json === output.json ? baseline.snapshot : snapshotFromJson(output.json),
): void {
  baseline = { json: output.json, scopeKey, snapshot };
  companionNotice.classList.add("hidden");
  updateBaselineStatus();
}

async function copyChanges(
  output: UiOutput,
  scopeKey: string,
  actionRevision: number,
  actionViewRevision: number,
  clipboard?: PendingTextCopy,
): Promise<void> {
  const isCurrent = () =>
    scopeKey === currentScopeKey() &&
    actionRevision === pluginRevision &&
    actionViewRevision === viewRevision;
  if (!baseline || baseline.scopeKey !== scopeKey) {
    clipboard?.cancel();
    setReady("Selection or options changed; create a full handoff first");
    return;
  }
  const delta =
    baseline.json === output.json
      ? undefined
      : compareContexts(
          JSON.parse(baseline.json) as DesignContext,
          JSON.parse(output.json) as DesignContext,
          {
            baseline: baseline.snapshot,
            current: snapshotFromJson(output.json),
          },
        );
  if (!delta?.changed) {
    clipboard?.cancel();
    companionNotice.classList.add("hidden");
    setReady("No changes to copy");
    return;
  }
  if (delta.assetChanges.length) {
    clipboard?.cancel();
    companionNotice.classList.remove("hidden");
    setReady("Companion assets changed; download a new handoff");
    return;
  }
  const deltaText = serializeDelta(delta);
  const useFullExport = deltaText.length > AI_PREAMBLE.length + output.figm.length;
  try {
    const text = useFullExport ? AI_PREAMBLE + output.figm : deltaText;
    const copied = clipboard ? await clipboard.finish(text) : false;
    if (!isCurrent()) return;
    if (!copied) await copyText(text);
    if (!isCurrent()) return;
    establishBaseline(output, scopeKey, delta.current);
    setReady(
      useFullExport
        ? "Changes exceeded the delta size; copied full FIGM/1 context · baseline updated"
        : "Copied changes · baseline updated",
      "success",
    );
  } catch (error) {
    if (isCurrent()) setError(error instanceof Error ? error.message : "Copy changes failed");
  }
}

function requestAsset(asset: AssetDescriptor): Promise<BundleAsset> {
  return new Promise((resolve, reject) => {
    const id = ++requestId;
    const scopeKey = currentScopeKey();
    pending.set(id, {
      kind: "asset",
      asset,
      resolve,
      reject,
      scopeKey,
      revision: pluginRevision,
      viewRevision,
    });
    setBusy(`Exporting ${asset.name}…`);
    post({ type: "EXPORT_ASSET", requestId: id, revision: pluginRevision, scopeKey, asset });
  });
}

async function copyAsset(asset: AssetDescriptor): Promise<void> {
  const revision = viewRevision;
  try {
    if (asset.kind === "vector") {
      const result = await requestAsset(asset);
      if (revision !== viewRevision) return;
      await copyText(
        typeof result.data === "string" ? result.data : new TextDecoder().decode(result.data),
      );
    } else if (!supportsClipboardWrite()) {
      selectAsset(asset);
      return;
    } else {
      const exported = requestAsset(asset);
      try {
        await writeAssetToClipboard(exported, false);
      } catch {
        await exported;
        if (revision !== viewRevision) return;
        selectAsset(asset);
        return;
      }
    }
    if (revision !== viewRevision) return;
    setReady(
      `Copied ${asset.name}${asset.kind === "vector" ? " as SVG code" : " as PNG"}`,
      "success",
    );
  } catch (error) {
    if (revision !== viewRevision) return;
    setError(
      `${error instanceof Error ? error.message : "Asset copy failed"} You can also download this asset.`,
    );
  }
}

function selectAsset(asset: AssetDescriptor): void {
  const id = ++requestId;
  const scopeKey = currentScopeKey();
  pending.set(id, { kind: "preview", scopeKey, revision: pluginRevision, viewRevision });
  setBusy("Selecting layer for Figma’s Copy as PNG…");
  post({ type: "SELECT_ASSET", requestId: id, revision: pluginRevision, scopeKey, asset });
}

function renderOutput(output: UiOutput): void {
  outputPanel.classList.remove("hidden");
  outputMeta.replaceChildren();
  const metrics: Array<readonly [string, string]> = [
    [output.nodeCount.toLocaleString(), "nodes"],
    [output.figm.length.toLocaleString(), "FIGM chars"],
    [output.json.length.toLocaleString(), "JSON chars"],
  ];
  for (const [value, label] of metrics) {
    const metric = document.createElement("div");
    metric.className = "metric";
    const strong = document.createElement("strong");
    strong.textContent = value;
    const caption = document.createElement("span");
    caption.textContent = label;
    metric.append(strong, caption);
    outputMeta.append(metric);
  }
  preview.textContent =
    output.figm.length > 4_000
      ? `${output.figm.slice(0, 4_000)}\n… preview shortened`
      : output.figm;

  warningsList.replaceChildren();
  warningsPanel.classList.toggle("hidden", output.warnings.length === 0);
  for (const warning of groupWarnings(output.warnings)) {
    const item = document.createElement("li");
    item.className = "warning";
    const code = document.createElement("span");
    code.className = "warning-code";
    code.textContent = warning.code.replace(/_/g, " ");
    const message = document.createElement("span");
    message.className = "warning-message";
    message.textContent =
      warning.count === 1 ? warning.message : `${warning.message} · ${warning.count} occurrences`;
    item.append(code, message);
    warningsList.append(item);
  }

  assetsList.replaceChildren();
  assetStart = 0;
  if (assetsPanel.open) renderAssetPage();
  assetsPanel.classList.toggle("hidden", output.assets.length === 0);
}

assetsPanel.addEventListener("toggle", () => {
  if (assetsPanel.open && !assetsList.childElementCount) renderAssetPage();
});
previousPage.addEventListener("click", () => {
  assetStart -= pageSize;
  renderAssetPage();
});
nextPage.addEventListener("click", () => {
  assetStart += pageSize;
  renderAssetPage();
});

function renderAssetPage(): void {
  const output = cachedOutput;
  if (!output) return;
  assetsList.replaceChildren();
  const total = output.assets.length;
  const end = Math.min(assetStart + pageSize, total);
  previousPage.disabled = assetStart === 0;
  nextPage.disabled = end === total;
  assetPages.classList.toggle("hidden", total <= pageSize);
  assetRange.textContent = `${assetStart + 1}–${end} of ${total}`;
  const canCopyImages = supportsClipboardWrite();
  assetClipboardNotice.classList.toggle(
    "hidden",
    canCopyImages || !output.assets.some((asset) => asset.kind !== "vector"),
  );
  for (const asset of output.assets.slice(assetStart, end)) {
    const item = document.createElement("li");
    item.className = "asset";
    const kind = document.createElement("span");
    kind.className = "asset-kind";
    kind.textContent = asset.kind;
    const copy = document.createElement("div");
    copy.className = "asset-copy";
    const name = document.createElement("span");
    name.className = "asset-name";
    name.textContent = asset.name;
    const filename = document.createElement("span");
    filename.className = "asset-file";
    filename.textContent = asset.filename;
    copy.append(name, filename);
    const actions = document.createElement("div");
    actions.className = "asset-actions";
    const copyButton = document.createElement("button");
    copyButton.type = "button";
    copyButton.textContent =
      asset.kind === "vector" ? "Copy SVG" : canCopyImages ? "Copy" : "Select layer";
    copyButton.setAttribute(
      "aria-label",
      asset.kind !== "vector" && !canCopyImages
        ? `Select ${asset.name} for Figma’s Copy as PNG`
        : `Copy ${asset.name}${asset.kind === "vector" ? " as SVG code" : " as PNG"}`,
    );
    copyButton.title =
      asset.kind === "vector"
        ? "Copy SVG code"
        : canCopyImages
          ? "Copy image as PNG"
          : "Select the source layer and close the plugin, then press ⌘⇧C or Ctrl+Shift+C to copy its appearance as PNG";
    copyButton.addEventListener("click", () => void copyAsset(asset));
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Download";
    button.setAttribute("aria-label", `Download ${asset.name}`);
    button.addEventListener("click", async () => {
      const revision = viewRevision;
      try {
        const result = await requestAsset(asset);
        if (revision !== viewRevision) return;
        download(result.filename, result.mime, result.data);
        setReady(`Downloaded ${result.filename}`, "success");
      } catch (error) {
        if (revision !== viewRevision) return;
        setError(error instanceof Error ? error.message : "Asset download failed");
      }
    });
    actions.append(copyButton, button);
    item.append(kind, copy, actions);
    assetsList.append(item);
  }
}

function download(filename: string, mime: string, data: Uint8Array | string): void {
  const part = typeof data === "string" ? data : (new Uint8Array(data).buffer as ArrayBuffer);
  downloadBlob(filename, new Blob([part], { type: mime }));
}

function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

async function finishHandoff(
  id: number,
  message: Extract<PluginToUiMessage, { type: "BUNDLE_RESULT" }>,
  action: Extract<PendingAction, { kind: "handoff" }>,
): Promise<void> {
  const files = bundleAssets.get(id);
  if (!files || !currentAction(action, action.scopeKey, action.revision)) return;
  const { output, requiredIds, filename } = message;
  if (files.size !== requiredIds.length || requiredIds.some((id) => !files.has(id))) {
    setError("The handoff was incomplete; retry the download");
    return;
  }
  setBusy("Packaging handoff…");
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  if (!currentAction(action, action.scopeKey, action.revision)) return;
  try {
    const entries: ZipEntry[] = [{ name: "design.figm", data: output.figm }];
    for (const assetId of requiredIds) {
      const file = files.get(assetId);
      if (file) entries.push({ name: file.filename, data: file.data });
    }
    const checksumFor = await handoffChecksum();
    if (!currentAction(action, action.scopeKey, action.revision)) return;
    const archive = createZip(entries, checksumFor);
    const blob = new Blob([archive], { type: "application/zip" });
    downloadBlob(filename, blob);
    if (!currentAction(action, action.scopeKey, action.revision)) return;
    cachedArchive = blob.size <= maxCachedArchiveBytes ? { filename, blob } : undefined;
    cachedOutput = output;
    cachedScopeKey = action.scopeKey;
    renderOutput(output);
    establishBaseline(output, action.scopeKey);
    setReady(`Downloaded ${filename} · baseline updated`, "success");
  } catch (error) {
    setError(
      error instanceof Error ? error.message : "Handoff packaging failed; retry the download",
    );
  }
}

copyAi.addEventListener("click", () => {
  if (!cachedOutput || cachedScopeKey !== currentScopeKey()) requestGenerate("ai");
  else void copyOutput("ai", cachedOutput, cachedScopeKey, pluginRevision, viewRevision);
});
copyJson.addEventListener("click", () => {
  if (!cachedOutput || cachedScopeKey !== currentScopeKey()) requestGenerate("json");
  else void copyOutput("json", cachedOutput, cachedScopeKey, pluginRevision, viewRevision);
});
copyChangesButton.addEventListener("click", () => {
  if (!baseline || baseline.scopeKey !== currentScopeKey()) {
    setReady("Selection or options changed; create a full handoff first");
    return;
  }
  if (!cachedOutput || cachedScopeKey !== currentScopeKey()) requestGenerate("changes");
  else void copyChanges(cachedOutput, cachedScopeKey, pluginRevision, viewRevision);
});
downloadHandoffButton.addEventListener("click", requestHandoff);
downloadFromNotice.addEventListener("click", requestHandoff);
prepare.addEventListener("click", () => requestGenerate("preview"));
for (const input of [includeHidden, includeAll, omitNames]) {
  input.addEventListener("change", () => {
    invalidateView();
    setReady("Options changed; create a new full handoff for this scope");
  });
}

window.onmessage = async (event: MessageEvent<{ pluginMessage?: PluginToUiMessage }>) => {
  const message = event.data.pluginMessage;
  if (!message) return;

  if (message.type === "SELECTION") {
    pluginRevision = message.revision;
    pageId = message.pageId;
    selectedIds = message.selection.map((item) => item.id);
    invalidateView();
    hasSelection = message.selection.length > 0;
    selectionCard.classList.toggle("has-selection", hasSelection);
    if (!hasSelection) {
      selectionName.textContent = "Nothing selected";
      selectionMeta.textContent = "Select a layer, component, or frame in Figma.";
    } else if (message.selection.length === 1) {
      const selected = message.selection[0];
      selectionName.textContent = selected?.name ?? "Selected layer";
      selectionMeta.textContent = `${selected?.type ?? "NODE"} · ${selected?.id ?? ""}`;
    } else {
      selectionName.textContent = `${message.selection.length} layers selected`;
      selectionMeta.textContent = message.selection.map((item) => item.name).join(", ");
    }
    updateBaselineStatus();
    setReady(hasSelection ? "Selection changed; ready to generate" : "Select something to begin");
    return;
  }

  if (message.type === "STALE") {
    if (message.requestId !== undefined && !pending.has(message.requestId)) return;
    pluginRevision = message.revision;
    invalidateView();
    setReady(
      baseline && baseline.scopeKey === currentScopeKey()
        ? "The design changed; generate again to compare changes"
        : "The design changed; create a new full handoff",
    );
    return;
  }

  if (message.type === "ERROR") {
    const action = message.requestId === undefined ? undefined : pending.get(message.requestId);
    if (message.requestId !== undefined && !action) return;
    if (message.requestId !== undefined) {
      pending.delete(message.requestId);
      bundleAssets.delete(message.requestId);
    }
    if (action?.kind === "asset") {
      action.reject(new Error(message.message));
      return;
    }
    if (action && "clipboard" in action) action.clipboard?.cancel();
    setError(
      action?.kind === "handoff"
        ? `Handoff failed: ${message.message}. Retry the download.`
        : message.message,
    );
    return;
  }

  if (message.type === "BUNDLE_PROGRESS") {
    const action = pending.get(message.requestId);
    if (action?.kind !== "handoff") return;
    if (!currentAction(action, message.scopeKey, message.revision)) return;
    status.textContent = message.total
      ? `Exporting assets… ${message.completed}/${message.total}`
      : "Preparing handoff…";
    return;
  }

  if (message.type === "BUNDLE_ASSETS") {
    const action = pending.get(message.requestId);
    if (action?.kind !== "handoff") return;
    if (!currentAction(action, message.scopeKey, message.revision)) return;
    const files = bundleAssets.get(message.requestId);
    for (const asset of message.assets) files?.set(asset.id, asset);
    return;
  }

  if (message.type === "BUNDLE_RESULT") {
    const action = pending.get(message.requestId);
    if (action?.kind !== "handoff") return;
    if (!currentAction(action, message.scopeKey, message.revision)) return;
    pending.delete(message.requestId);
    await finishHandoff(message.requestId, message, action);
    bundleAssets.delete(message.requestId);
    return;
  }

  if (message.type === "ASSET") {
    const action = pending.get(message.requestId);
    if (action?.kind !== "asset") return;
    if (!currentAction(action, message.scopeKey, message.revision)) return;
    pending.delete(message.requestId);
    action.resolve(message);
    return;
  }

  if (message.type === "RESULT") {
    const action = pending.get(message.requestId);
    if (!action || action.kind === "asset" || action.kind === "handoff") return;
    if (!currentAction(action, message.scopeKey, message.revision)) return;
    pending.delete(message.requestId);
    cachedArchive = undefined;
    cachedOutput = message.output;
    cachedScopeKey = message.scopeKey;
    if (action.kind === "preview") assetsPanel.open = true;
    renderOutput(message.output);
    if (action.kind === "preview") {
      setReady("Assets are ready to copy or download", "success");
      return;
    }
    if (action.kind === "changes") {
      await copyChanges(
        message.output,
        action.scopeKey,
        action.revision,
        action.viewRevision,
        action.clipboard,
      );
      return;
    }
    await copyOutput(
      action.kind,
      message.output,
      action.scopeKey,
      action.revision,
      action.viewRevision,
      action.clipboard,
    );
  }
};

post({ type: "READY" });
