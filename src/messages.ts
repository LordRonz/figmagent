import type {
  AssetDescriptor,
  ExportOptions,
  ExportWarning,
  GeneratedOutput,
  PreparedAsset,
} from "./types";

// The tree is already in canonical JSON. Only changes need to parse it in the UI.
export interface UiOutput {
  figm: string;
  json: string;
  nodeCount: number;
  assets: AssetDescriptor[];
  warnings: ExportWarning[];
}

export function uiOutput({ figm, json, nodeCount, context }: GeneratedOutput): UiOutput {
  return { figm, json, nodeCount, assets: context.assets, warnings: context.warnings };
}

export type UiToPluginMessage =
  | { type: "READY" }
  | {
      type: "GENERATE";
      requestId: number;
      revision: number;
      scopeKey: string;
      options: ExportOptions;
    }
  | {
      type: "DOWNLOAD_HANDOFF";
      requestId: number;
      revision: number;
      scopeKey: string;
      options: ExportOptions;
    }
  | {
      type: "EXPORT_ASSET" | "SELECT_ASSET";
      requestId: number;
      revision: number;
      scopeKey: string;
      asset: AssetDescriptor;
    };

export type PluginToUiMessage =
  | {
      type: "SELECTION";
      pageId: string;
      revision: number;
      selection: Array<{ id: string; name: string; type: string }>;
    }
  | {
      type: "RESULT";
      requestId: number;
      revision: number;
      scopeKey: string;
      output: UiOutput;
    }
  | { type: "STALE"; requestId?: number; revision: number; scopeKey?: string }
  | {
      type: "ASSET";
      requestId: number;
      revision: number;
      scopeKey: string;
      filename: string;
      mime: string;
      data: Uint8Array | string;
    }
  | {
      type: "BUNDLE_PROGRESS";
      requestId: number;
      revision: number;
      scopeKey: string;
      phase: "assets";
      completed: number;
      total: number;
    }
  | {
      type: "BUNDLE_ASSETS";
      requestId: number;
      revision: number;
      scopeKey: string;
      assets: PreparedAsset[];
    }
  | {
      type: "BUNDLE_RESULT";
      requiredIds: string[];
      filename: string;
      requestId: number;
      revision: number;
      scopeKey: string;
      output: UiOutput;
    }
  | { type: "ERROR"; requestId?: number; message: string };
