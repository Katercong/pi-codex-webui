import * as fs from "node:fs";
import { extname } from "node:path";
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import type { ArtifactParams } from "../shared/artifacts.js";
import { ServerApiError } from "./path-guard.js";

export interface ImageMetadataResult {
  mimeType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  sha256: string;
  params: ArtifactParams | null;
}
const types: Record<string, string> = {
  ".png": "png",
  ".jpeg": "jpeg",
  ".jpg": "jpeg",
  ".webp": "webp",
  ".gif": "gif",
  ".bmp": "bmp",
  ".avif": "avif",
};
export function isImagePath(file: string) {
  return !!types[extname(file).toLowerCase()];
}
export const MAX_AUTO_PARAMS_JSON_BYTES = 16 * 1024;
const maxText = 2 * 1024 * 1024;

function automatic(text: string) {
  const p: ArtifactParams = {};
  const start = text.search(/^[ \t]*Steps:/im);
  const body = start < 0 ? text : text.slice(0, start);
  const settings = start < 0 ? "" : text.slice(start);
  const [positive, negative] = body.split(/(?:^|\n)[ \t]*Negative prompt:/i);
  if (positive.trim()) p.prompt = positive.trim();
  if (negative?.trim()) p.negativePrompt = negative.trim();
  for (const field of settings.split(",")) {
    const [key, ...rest] = field.split(":");
    const v = rest.join(":").trim();
    if (!v) continue;
    switch (key.trim().toLowerCase()) {
      case "steps":
        if (Number.isFinite(+v)) p.steps = +v;
        break;
      case "cfg scale":
        if (Number.isFinite(+v)) p.cfg = +v;
        break;
      case "model":
        p.model = v;
        break;
      case "sampler":
        p.sampler = v;
        break;
      case "schedule type":
        p.scheduler = v;
        break;
      case "seed":
        p.seed = Number.isSafeInteger(+v) ? +v : v;
    }
  }
  const names = Array.from(body.matchAll(/<lora:([^:<>]+)(?::[^<>]*)?>/gi), (m) => m[1]);
  if (names.length) p.lora = names;
  return p;
}

function comfy(text: string) {
  const graph = JSON.parse(text);
  const nodes = Array.isArray(graph.nodes) ? graph.nodes : Object.values(graph);
  const p: ArtifactParams = {},
    names = new Set<string>(),
    texts = new Map<string, string>();
  for (const node of nodes) {
    const kind = String(node?.class_type ?? node?.type ?? "");
    const w = node?.widgets_values;
    const i = node?.inputs ?? {};
    if (/CLIPTextEncode/i.test(kind) || typeof i.text === "string") {
      const value = i.text ?? w?.[0];
      if (typeof value === "string") texts.set(value, String(node.title ?? node._meta?.title ?? ""));
    }
    for (const key of ["positive", "negative"] as const) {
      const ref = i[key];
      if (Array.isArray(ref)) {
        const v = graph[ref[0]]?.inputs?.text;
        if (typeof v === "string") p[key === "positive" ? "prompt" : "negativePrompt"] = v;
      }
    }
    const model =
      i.ckpt_name ?? i.unet_name ?? (/CheckpointLoader|UNETLoader/i.test(kind) ? w?.[0] : undefined);
    if (typeof model === "string") p.model = model;
    const lora = i.lora_name ?? (/LoraLoader/i.test(kind) ? w?.[0] : undefined);
    if (typeof lora === "string") names.add(lora);
    const s = kind === "KSampler" ? w : undefined;
    const seed = i.seed ?? i.noise_seed ?? s?.[0],
      steps = i.steps ?? s?.[2],
      cfg = i.cfg ?? s?.[3],
      sampler = i.sampler_name ?? s?.[4],
      scheduler = i.scheduler ?? s?.[5];
    if (typeof seed === "string" || Number.isFinite(seed)) p.seed = seed;
    if (Number.isFinite(steps)) p.steps = steps;
    if (Number.isFinite(cfg)) p.cfg = cfg;
    if (typeof sampler === "string") p.sampler = sampler;
    if (typeof scheduler === "string") p.scheduler = scheduler;
  }
  for (const [value, title] of texts) {
    if (value === p.prompt || value === p.negativePrompt) continue;
    if (/negative|反向|负面/i.test(title) || p.prompt !== undefined) p.negativePrompt ??= value;
    else p.prompt = value;
  }
  if (names.size) p.lora = [...names];
  return p;
}

function pngParams(b: Buffer) {
  const sources = new Map<string, ArtifactParams>();
  let budget = 4 * maxText,
    attempts = 32;
  for (let offset = 8; offset + 12 <= b.length && budget > 0 && attempts > 0;) {
    const size = b.readUInt32BE(offset),
      type = b.toString("latin1", offset + 4, offset + 8);
    const start = offset + 8;
    offset += size + 12;
    if (offset > b.length || type === "IEND") break;
    if (!["tEXt", "zTXt", "iTXt"].includes(type)) continue;
    const data = b.subarray(start, start + size),
      end = data.indexOf(0);
    if (end < 1 || end > 79) continue;
    const key = data.toString("latin1", 0, end);
    if (!["parameters", "prompt", "workflow"].includes(key)) continue;
    attempts--;
    try {
      let pos = end + 1,
        compressed = type === "zTXt";
      if (type === "iTXt") {
        if (data[pos] > 1) continue;
        compressed = data[pos++] === 1;
      }
      if (type !== "tEXt" && data[pos++] !== 0) continue;
      if (type === "iTXt") {
        pos = data.indexOf(0, pos) + 1;
        if (!pos) continue;
        pos = data.indexOf(0, pos) + 1;
        if (!pos) continue;
      }
      const raw = data.subarray(pos);
      const bytes = compressed ? inflateSync(raw, { maxOutputLength: maxText }) : raw;
      if (bytes.length > maxText) continue;
      budget -= bytes.length;
      const text = bytes.toString("utf8");
      sources.set(key, key === "parameters" ? automatic(text) : comfy(text));
    } catch {
      /* 损坏的文本块不影响其他参数 */
    }
  }
  const params = { ...sources.get("workflow"), ...sources.get("parameters"), ...sources.get("prompt") };
  if (!Object.keys(params).length) return null;
  const fits = () => Buffer.byteLength(JSON.stringify(params)) <= MAX_AUTO_PARAMS_JSON_BYTES;
  if (fits()) return params;
  delete params.extra;
  if (fits()) return params;
  // 按码点计算 JSON 转义后的字节数，给其余生成参数保留空间。
  for (const key of ["prompt", "negativePrompt"] as const) {
    const value = params[key];
    if (!value) continue;
    let remaining = 7 * 1024, end = 0;
    for (const char of value) {
      remaining -= Buffer.byteLength(JSON.stringify(char)) - 2;
      if (remaining < 0) break;
      end += char.length;
    }
    params[key] = value.slice(0, end);
  }
  return fits() ? params : null;
}

export function readImageBytes(filePath: string): Buffer {
  const fd = fs.openSync(
    filePath,
    fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0),
  );
  let b: Buffer;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new ServerApiError("BAD_REQUEST", "需要图片文件");
    if (stat.size > 16 * 1024 * 1024) throw new ServerApiError("BAD_REQUEST", "图片超过 16 MiB 限制", 413);
    b = Buffer.alloc(stat.size);
    for (let n = 0; n < b.length;) {
      const count = fs.readSync(fd, b, n, b.length - n, null);
      if (!count) throw new ServerApiError("CONFLICT", "图片已变化");
      n += count;
    }
  } finally {
    fs.closeSync(fd);
  }
  return b;
}

export function sniffImageMetadata(filePath: string): ImageMetadataResult {
  const b = readImageBytes(filePath);
  const result: ImageMetadataResult = {
    mimeType: "image/" + types[extname(filePath).toLowerCase()],
    sizeBytes: b.length,
    width: null,
    height: null,
    sha256: createHash("sha256").update(b).digest("hex"),
    params: null,
  };
  let width = 0,
    height = 0;
  if (b.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) {
    result.mimeType = "image/png";
    if (b.length >= 24 && b.toString("latin1", 12, 16) === "IHDR") {
      width = b.readUInt32BE(16);
      height = b.readUInt32BE(20);
    }
    result.params = pngParams(b);
  } else if (b[0] === 255 && b[1] === 216) {
    result.mimeType = "image/jpeg";
    let n = 2;
    while (n + 3 < b.length && b[n] === 255) {
      while (b[n] === 255) n++;
      const marker = b[n++];
      if (marker === 218 || marker === 217 || n + 2 > b.length) break;
      if (marker === 1 || (marker >= 208 && marker <= 215)) continue;
      const len = b.readUInt16BE(n);
      if (len < 2 || n + len > b.length) break;
      if (marker >= 192 && marker <= 207 && ![196, 200, 204].includes(marker) && len >= 7) {
        height = b.readUInt16BE(n + 3);
        width = b.readUInt16BE(n + 5);
        break;
      }
      n += len;
    }
  } else if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") {
    result.mimeType = "image/webp";
    const kind = b.toString("latin1", 12, 16);
    if (kind === "VP8X" && b.length >= 30) {
      width = b.readUIntLE(24, 3) + 1;
      height = b.readUIntLE(27, 3) + 1;
    }
    if (kind === "VP8L" && b.length >= 25) {
      const bits = b.readUInt32LE(21);
      width = (bits & 16383) + 1;
      height = ((bits >>> 14) & 16383) + 1;
    }
    if (kind === "VP8 " && b.length >= 30) {
      width = b.readUInt16LE(26) & 16383;
      height = b.readUInt16LE(28) & 16383;
    }
  }
  if (width && height) Object.assign(result, { width, height });
  return result;
}
