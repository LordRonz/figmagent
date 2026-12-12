import { crc32 } from "./crc32";

export interface ZipEntry {
  name: string;
  data: Uint8Array | string;
}

const encoder = new TextEncoder();

function bytes(data: Uint8Array | string): Uint8Array {
  return typeof data === "string" ? encoder.encode(data) : data;
}

function safeName(name: string): string {
  const normalized = name.replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("/") || normalized.split("/").includes("..")) {
    throw new Error(`Unsafe ZIP entry name: ${name}`);
  }
  return normalized;
}

export function createZip(entries: ZipEntry[], checksumFor = crc32): Uint8Array<ArrayBuffer> {
  if (entries.length > 0xffff) throw new Error("ZIP archive is too large");
  const names = new Set<string>();
  let localSize = 0;
  let centralSize = 0;
  const files = entries.map((entry) => {
    const name = safeName(entry.name);
    if (names.has(name)) throw new Error(`Duplicate ZIP entry: ${name}`);
    names.add(name);
    const nameBytes = encoder.encode(name);
    const data = bytes(entry.data);
    if (nameBytes.length > 0xffff || data.length > 0xffffffff)
      throw new Error("ZIP entry is too large");
    localSize += 30 + nameBytes.length + data.length;
    centralSize += 46 + nameBytes.length;
    return { nameBytes, data };
  });
  if (localSize > 0xffffffff || centralSize > 0xffffffff)
    throw new Error("ZIP archive is too large");

  // Write stored files and the central directory directly into one zero-filled
  // buffer. Unused fields (timestamps, compression, comments) stay zero.
  const archive = new Uint8Array(localSize + centralSize + 22);
  const view = new DataView(archive.buffer);
  let local = 0;
  let central = localSize;
  for (const { nameBytes, data } of files) {
    const checksum = checksumFor(data);
    view.setUint32(local, 0x04034b50, true);
    view.setUint16(local + 4, 20, true);
    view.setUint16(local + 6, 0x800, true);
    view.setUint32(local + 14, checksum, true);
    view.setUint32(local + 18, data.length, true);
    view.setUint32(local + 22, data.length, true);
    view.setUint16(local + 26, nameBytes.length, true);
    archive.set(nameBytes, local + 30);
    archive.set(data, local + 30 + nameBytes.length);

    view.setUint32(central, 0x02014b50, true);
    view.setUint16(central + 4, 20, true);
    // Version needed through extra-field length are identical in both headers.
    archive.copyWithin(central + 6, local + 4, local + 30);
    view.setUint32(central + 42, local, true);
    archive.set(nameBytes, central + 46);
    local += 30 + nameBytes.length + data.length;
    central += 46 + nameBytes.length;
  }
  view.setUint32(central, 0x06054b50, true);
  view.setUint16(central + 8, files.length, true);
  view.setUint16(central + 10, files.length, true);
  view.setUint32(central + 12, centralSize, true);
  view.setUint32(central + 16, localSize, true);
  return archive;
}
