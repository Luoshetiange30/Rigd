import { readCheckedFile } from "./files.js";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { deepFreeze } from "@rigd/smart-loop";

export interface ImageStats {
  width: number;
  height: number;
  pixelCount: number;
  meanLuminance: number;
  stdDevContrast: number;
  blownHighlightPct: number;
  crushedShadowPct: number;
  bands: { topLuma: number; midLuma: number; bottomLuma: number };
}

const signature = Buffer.from("89504e470d0a1a0a", "hex");
const maxBytes = 64 * 1024 * 1024;
function dimensions(width: number, height: number) {
  if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 16384) || width * height > 16777216) {
    throw new RangeError("Invalid PNG dimensions");
  }
}

function chunk(name: string, data: Buffer) {
  const bytes = Buffer.alloc(12 + data.length);
  bytes.writeUInt32BE(data.length);
  bytes.write(name, 4);
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

export function encodeRgbPng(width: number, height: number, rgbBuffer: Buffer) {
  dimensions(width, height);
  const stride = width * 3;
  if (rgbBuffer.length !== height * stride) throw new Error("Invalid RGB length");
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  const rows = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) rgbBuffer.copy(rows, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([signature, chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

function paeth(a: number, b: number, c: number) {
  const p = a + b - c;
  const x = Math.abs(p - a), y = Math.abs(p - b), z = Math.abs(p - c);
  return x <= y && x <= z ? a : y <= z ? b : c;
}

export interface DecodedPng { width: number; height: number; rgb: Uint8Array }

export function downsampleRgb(image: DecodedPng, maxWidth: number): DecodedPng {
  dimensions(image.width, image.height);
  if (!Number.isInteger(maxWidth) || maxWidth < 1 || image.rgb.length !== image.width * image.height * 3) {
    throw new RangeError("Invalid width or RGB length");
  }
  if (image.width <= maxWidth) return image;
  const width = maxWidth, height = Math.max(1, Math.round(image.height * width / image.width));
  const rgb = new Uint8Array(width * height * 3);
  // Average non-overlapping source rectangles, including the final partial box.
  for (let y = 0; y < height; y++) {
    const top = Math.floor(y * image.height / height), bottom = Math.floor((y + 1) * image.height / height);
    for (let x = 0; x < width; x++) {
      const left = Math.floor(x * image.width / width), right = Math.floor((x + 1) * image.width / width);
      const count = (right - left) * (bottom - top);
      let r = 0, g = 0, b = 0;
      for (let j = top; j < bottom; j++) {
        for (let i = left; i < right; i++) {
          const k = (j * image.width + i) * 3;
          r += image.rgb[k];
          g += image.rgb[k + 1];
          b += image.rgb[k + 2];
        }
      }
      const offset = (y * width + x) * 3;
      rgb[offset] = Math.round(r / count);
      rgb[offset + 1] = Math.round(g / count);
      rgb[offset + 2] = Math.round(b / count);
    }
  }
  return { width, height, rgb };
}

export function analyzePngBuffer(buffer: Buffer): ImageStats {
  return decodePng(buffer, false).stats;
}

export function decodePng(buffer: Buffer, collectRgb = true) {
  if (buffer.length > maxBytes || !signature.equals(buffer.subarray(0, 8))) throw new Error("Invalid PNG signature or size");
  let width = 0, height = 0, channels = 0;
  const parts: Buffer[] = [];
  let ended = false, afterData = false, palette = false;
  for (let i = 8; i < buffer.length;) {
    if (i + 12 > buffer.length || ended) throw new Error("Invalid PNG chunk");
    const length = buffer.readUInt32BE(i);
    const end = i + 8 + length;
    if (end + 4 > buffer.length || crc32(buffer.subarray(i + 4, end)) !== buffer.readUInt32BE(end)) {
      throw new Error("PNG CRC or length mismatch");
    }
    const name = buffer.toString("latin1", i + 4, i + 8);
    const data = buffer.subarray(i + 8, end);
    if (i === 8 && name !== "IHDR") throw new Error("Missing PNG header");
    if (parts.length && name !== "IDAT") afterData = true;
    if (name === "IHDR") {
      if (i !== 8 || length !== 13 || data[8] !== 8 || data[10] || data[11] || data[12]) throw new Error("Unsupported PNG header");
      width = data.readUInt32BE();
      height = data.readUInt32BE(4);
      dimensions(width, height);
      channels = [1, 0, 3, 0, 2, 0, 4][data[9]];
      if (!channels) throw new Error("Unsupported PNG color");
    } else if (name === "PLTE") {
      if (channels < 3 || palette || parts.length || length < 3 || length > 768 || length % 3) {
        throw new Error("Invalid PNG palette");
      }
      palette = true;
    } else if (name === "IDAT") {
      if (afterData || parts.length >= 65536) throw new Error("Invalid IDAT sequence");
      parts.push(data);
    } else if (name === "IEND") {
      if (length || !parts.length) throw new Error("Invalid PNG end");
      ended = true;
    } else if (!/^[a-z][a-zA-Z]{3}$/.test(name)) throw new Error("Unknown critical PNG chunk");
    i = end + 4;
  }
  if (!ended) throw new Error("Missing IEND");
  const stride = width * channels + 1;
  const maxOutputLength = height * stride;
  const raw = inflateSync(Buffer.concat(parts), { maxOutputLength });
  if (raw.length !== maxOutputLength) throw new Error("Invalid PNG scanline length");
  const rgb = new Uint8Array(collectRgb ? width * height * 3 : 0);
  const totals = [0, 0, 0], counts = [0, 0, 0];
  let mean = 0, variance = 0, high = 0, low = 0, count = 0;
  for (let row = 0; row < raw.length; row += stride) {
    const filter = raw[row];
    if (filter > 4) throw new Error("Invalid PNG filter");
    for (let i = row + 1; i < row + stride; i++) {
      const left = i > row + channels ? raw[i - channels] : 0;
      const up = row ? raw[i - stride] : 0;
      const corner = row && i > row + channels ? raw[i - stride - channels] : 0;
      raw[i] += filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up :
        filter === 3 ? (left + up) >> 1 : paeth(left, up, corner);
    }
    const band = Math.floor(3 * (row / stride + 0.5) / height);
    counts[band] += width;
    // Rec.709 luma of stored channels, independent of preview background and alpha.
    for (let i = row + 1; i < row + stride; i += channels) {
      const luma = channels < 3 ? raw[i] : (2126 * raw[i] + 7152 * raw[i + 1] + 722 * raw[i + 2]) / 10000;
      if (collectRgb) {
        rgb[count * 3] = raw[i];
        rgb[count * 3 + 1] = channels < 3 ? raw[i] : raw[i + 1];
        rgb[count * 3 + 2] = channels < 3 ? raw[i] : raw[i + 2];
      }
      totals[band] += luma;
      const delta = luma - mean;
      mean += delta / ++count;
      variance += delta * (luma - mean);
      if (luma > 250) high++;
      if (luma < 10) low++;
    }
  }
  const [topLuma, midLuma, bottomLuma] = totals.map((sum, i) => counts[i] ? sum / counts[i] : mean);
  const stats = deepFreeze({ bands: { topLuma, midLuma, bottomLuma },
    width, height, pixelCount: count, meanLuminance: mean, stdDevContrast: Math.sqrt(variance / count),
    blownHighlightPct: 100 * high / count, crushedShadowPct: 100 * low / count });
  return { width, height, rgb, stats };
}

export function readPreview(path: string, allowedRoot?: string | readonly string[]) {
  return readCheckedFile(path, allowedRoot);
}

export async function analyzePngFile(path: string, allowedRoot?: string) {
  return analyzePngBuffer(await readPreview(path, allowedRoot));
}
