import { inflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const brandingImageLimit = 256 * 1024;
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const crcTable = Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
const crc = (bytes) => {
  let n = 0xffffffff;
  for (const b of bytes) n = crcTable[(n ^ b) & 255] ^ (n >>> 8);
  return (n ^ 0xffffffff) >>> 0;
};

// Keep at most eight exact input strings and 4 MiB of conservatively counted UTF-16
// key text (under 0.1% of a 4 GiB server). Only immutable booleans are retained;
// decoded buffers never survive a validation. Bounded invalid strings also benefit.
const pngMemo = new Map();
const pngMemoEntries = 8;
const pngMemoBytes = 4 * 1024 * 1024;
let pngMemoWeight = 0;
export function validBrandingPng(value) {
  if (value === '') return true;
  // Oversized/nonstring inputs cannot be valid and must not enter the memo.
  if (typeof value !== 'string' || value.length > Math.ceil(brandingImageLimit / 3) * 4)
    return false;
  const cached = pngMemo.get(value);
  if (cached !== undefined) {
    pngMemo.delete(value);
    pngMemo.set(value, cached);
    return cached;
  }
  const valid = decodeBrandingPng(value);
  const weight = value.length * 2;
  while (pngMemo.size >= pngMemoEntries || pngMemoWeight + weight > pngMemoBytes) {
    const oldest = pngMemo.keys().next().value;
    pngMemoWeight -= oldest.length * 2;
    pngMemo.delete(oldest);
  }
  pngMemo.set(value, valid);
  pngMemoWeight += weight;
  return valid;
}

// Decode only bounded PNG raster data; no URLs, SVG, executable formats or file paths.
function decodeBrandingPng(value) {
  if (value === '') return true;
  try {
    if (
      typeof value !== 'string' ||
      value.length > Math.ceil(brandingImageLimit / 3) * 4 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
    )
      return false;
    const bytes = Buffer.from(value, 'base64');
    if (
      bytes.length > brandingImageLimit ||
      bytes.length < 57 ||
      bytes.toString('base64') !== value ||
      !bytes.subarray(0, 8).equals(signature)
    )
      return false;
    let offset = 8,
      width,
      height,
      depth,
      color,
      interlace,
      palette = false,
      ended = false;
    const chunks = [];
    while (offset + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(offset),
        end = offset + 12 + length;
      if (end > bytes.length) return false;
      const type = bytes.toString('ascii', offset + 4, offset + 8),
        data = bytes.subarray(offset + 8, end - 4);
      if (crc(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) return false;
      if (offset === 8 && type !== 'IHDR') return false;
      if (type === 'IHDR') {
        if (offset !== 8 || length !== 13) return false;
        width = data.readUInt32BE(0);
        height = data.readUInt32BE(4);
        depth = data[8];
        color = data[9];
        interlace = data[12];
        if (
          !width ||
          !height ||
          width > 2048 ||
          height > 2048 ||
          data[10] ||
          data[11] ||
          interlace > 1 ||
          !{ 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }[
            color
          ]?.includes(depth)
        )
          return false;
      } else if (type === 'PLTE') {
        if (!length || length % 3 || length > 768) return false;
        palette = true;
      } else if (type === 'IDAT') chunks.push(data);
      else if (type === 'IEND') {
        if (length || end !== bytes.length) return false;
        ended = true;
        break;
      } else if (!/^[a-z]/.test(type)) return false; // Unknown critical chunk.
      offset = end;
    }
    if (!ended || !chunks.length || (color === 3 && !palette)) return false;
    const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color];
    const passes = interlace
      ? [
          [0, 0, 8, 8],
          [4, 0, 8, 8],
          [0, 4, 4, 8],
          [2, 0, 4, 4],
          [0, 2, 2, 4],
          [1, 0, 2, 2],
          [0, 1, 1, 2],
        ]
      : [[0, 0, 1, 1]];
    const rows = passes
      .map(([x, y, dx, dy]) => ({
        width: Math.max(0, Math.ceil((width - x) / dx)),
        height: Math.max(0, Math.ceil((height - y) / dy)),
      }))
      .filter((p) => p.width && p.height)
      .map((p) => ({ height: p.height, stride: 1 + Math.ceil((p.width * channels * depth) / 8) }));
    const expected = rows.reduce((n, p) => n + p.stride * p.height, 0),
      compressed = Buffer.concat(chunks);
    // Node returns the engine wrapper when info is true; @types/node omits that overload.
    const inflated = /** @type {unknown} */ (
      inflateSync(compressed, { maxOutputLength: expected, info: true })
    );
    const result = /** @type {{ buffer: Buffer, engine: { bytesWritten: number } }} */ (inflated);
    if (result.buffer.length !== expected || result.engine.bytesWritten !== compressed.length)
      return false;
    let at = 0;
    for (const p of rows)
      for (let y = 0; y < p.height; y++) {
        if (result.buffer[at] > 4) return false;
        at += p.stride;
      }
    return true;
  } catch {
    return false;
  }
}
const png = z
  .string()
  .max(Math.ceil(brandingImageLimit / 3) * 4)
  .refine(validBrandingPng, 'Use a valid PNG up to 256 KiB and 2048 × 2048 pixels');
export const psadtBrandingSchema = z
  .object({
    logoBase64: png.optional(),
    logoDarkBase64: png.optional(),
    bannerBase64: png.optional(),
    dialogStyle: z.enum(['Fluent', 'Classic']).optional(),
    accentColor: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/, 'Use a six-digit hex color')
      .optional(),
  })
  .strict();
export function brandingAudit(branding) {
  return (
    branding &&
    Object.fromEntries(
      Object.entries(branding).map(([k, v]) => [
        k,
        k.endsWith('Base64')
          ? v
            ? { sha256: createHash('sha256').update(Buffer.from(v, 'base64')).digest('hex') }
            : null
          : v,
      ]),
    )
  );
}
