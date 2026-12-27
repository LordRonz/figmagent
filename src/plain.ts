import type { ExportWarning, JsonObject, JsonValue } from "./types";

export interface GroupedWarning {
  code: string;
  message: string;
  count: number;
  nodeIds: string[];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function byte(value: number): string {
  return Math.round(Math.max(0, Math.min(1, value)) * 255)
    .toString(16)
    .padStart(2, "0")
    .toUpperCase();
}

function color(value: Record<string, unknown>): string | undefined {
  if (typeof value.r !== "number" || typeof value.g !== "number" || typeof value.b !== "number")
    return undefined;
  if (!Object.keys(value).every((key) => key === "r" || key === "g" || key === "b" || key === "a"))
    return undefined;
  const alpha = typeof value.a === "number" ? byte(value.a) : "";
  return `#${byte(value.r)}${byte(value.g)}${byte(value.b)}${alpha}`;
}

export function round(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1_000) / 1_000;
}

export function normalizeValue(value: unknown): JsonValue | undefined {
  if (value === undefined || typeof value === "function") return undefined;
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return round(value);
  if (typeof value === "symbol") return "mixed";
  if (Array.isArray(value)) {
    const result: JsonValue[] = [];
    for (const item of value) {
      const normalized = normalizeValue(item);
      if (normalized !== undefined) result.push(normalized);
    }
    return result;
  }
  if (isRecord(value)) {
    const normalizedColor = color(value);
    if (normalizedColor) return normalizedColor;
    const result: JsonObject = {};
    for (const key of Object.keys(value).sort()) {
      const normalized = normalizeValue(value[key]);
      if (normalized === undefined) continue;
      if (key === "__proto__") {
        Object.defineProperty(result, key, {
          value: normalized,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      } else result[key] = normalized;
    }
    return result;
  }
  return String(value);
}

export function normalizeObject(value: unknown): JsonObject {
  const normalized = normalizeValue(value);
  return isRecord(normalized) ? (normalized as JsonObject) : {};
}

export function stableStringify(value: JsonValue | object, space = 2): string {
  return JSON.stringify(sortDeep(value), null, space);
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (!isRecord(value)) return value;
  const keys = Object.keys(value);
  // Normalized records are already sorted. Reuse them if their children also
  // need no changes. Keep "__proto__" as a data key when copying.
  let previous = "";
  for (const key of keys) {
    if (key < previous) {
      keys.sort();
      const sorted: Record<string, unknown> = keys.includes("__proto__") ? Object.create(null) : {};
      for (const name of keys) sorted[name] = sortDeep(value[name]);
      return sorted;
    }
    previous = key;
  }
  let copy: Record<string, unknown> | undefined;
  for (const key of keys) {
    const child = value[key];
    const sorted = sortDeep(child);
    if (child !== sorted) {
      copy ??= { ...value };
      copy[key] = sorted;
    }
  }
  return copy ?? value;
}

export function sanitizeFilename(value: string): string {
  const cleaned = value
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  return cleaned.slice(0, 80) || "asset";
}

export function countNodes(nodes: Array<{ children?: unknown[] }>): number {
  return nodes.reduce(
    (total, node) =>
      total + 1 + countNodes((node.children ?? []) as Array<{ children?: unknown[] }>),
    0,
  );
}

export function groupWarnings(warnings: ExportWarning[]): GroupedWarning[] {
  const groups = new Map<string, GroupedWarning & { nodes: Set<string> }>();
  for (const warning of warnings) {
    const key = `${warning.code}\u0000${warning.message}`;
    const group = groups.get(key) ?? {
      code: warning.code,
      message: warning.message,
      count: 0,
      nodeIds: [],
      nodes: new Set<string>(),
    };
    group.count += 1;
    if (warning.nodeId) group.nodes.add(warning.nodeId);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ nodes, ...group }) => ({
    ...group,
    nodeIds: [...nodes].sort(),
  }));
}
