import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream";
import { getMimeType } from "./path-guard.js";

export const PREVIEW_WIDTH_BUCKETS = [160, 480, 720, 1280] as const;
const MAX_THUMB_FILES = 500;
const MAX_THUMB_BYTES = 64 * 1024 * 1024;
const MAX_THUMB_CONCURRENCY = 3;

export function snapPreviewWidth(raw: string | null): number | null {
  if (!raw || !/^\d+$/.test(raw) || Number(raw) <= 0) return null;
  return PREVIEW_WIDTH_BUCKETS.find((w) => w >= Number(raw)) ?? 1280;
}

export function isRasterImage(mime: string) {
  return /^image\//i.test(mime) && !/^image\/(svg\+xml|gif)(;|$)/i.test(mime);
}

const script = `
import io, sys
from PIL import Image, ImageOps, features
width = int(sys.argv[1])
with Image.open(sys.stdin.buffer) as source:
    image = ImageOps.exif_transpose(source)
    if image.mode in ("P", "LA") or "transparency" in image.info:
        image = image.convert("RGBA")
    image.thumbnail((width, width), Image.Resampling.LANCZOS)
    output = io.BytesIO()
    if features.check("webp"):
        image.save(output, "WEBP", quality=80, method=4)
    else:
        if "A" in image.getbands():
            bg = Image.new("RGB", image.size, (245, 245, 245))
            bg.paste(image, mask=image.getchannel("A"))
            image = bg
        image.convert("RGB").save(output, "JPEG", quality=80, optimize=True)
    sys.stdout.buffer.write(output.getvalue())
`;

function encode(source: string | Buffer, width: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile("python3", ["-c", script, String(width)], {
      encoding: "buffer", timeout: 8000, maxBuffer: 10 * 1024 * 1024,
    }, (error, data) => error ? reject(error) : resolve(data));
    const input = child.stdin!;
    if (typeof source === "string") {
      fs.open(source, constants.O_RDONLY | constants.O_NOFOLLOW).then((handle) => {
        pipeline(handle.createReadStream(), input, (error) => { if (error) child.kill(); });
      }).catch(() => child.kill());
    } else {
      input.on("error", () => child.kill());
      input.end(source);
    }
  });
}

interface Thumbnail {
  file: string;
  size: number;
}

export class ImagePreviewService {
  private readonly dir: string;
  private readonly pending = new Map<string, Promise<Thumbnail | null>>();
  private readonly queue: (() => void)[] = [];
  private running = 0;
  private cleanup = Promise.resolve();

  constructor(agentDir: string) {
    this.dir = join(agentDir, "cache", "thumbs");
  }

  async serveFilePreview(req: IncomingMessage, res: ServerResponse, file: string, width: number, options: { immutable?: boolean } = {}) {
    if (res.headersSent) return true;
    const stat = await fs.stat(file).catch(() => null);
    if (!stat?.isFile()) return false;
    return this.serve(req, res, file, stat.size, getMimeType(file), width, file,
      `${stat.ino}-${stat.mtimeMs}-${stat.size}`, !!options.immutable);
  }

  async serveBufferPreview(req: IncomingMessage, res: ServerResponse, input: {
    cacheKey: string; buffer: Buffer; mimeType: string; width: number; revalidateEtag?: string;
  }) {
    return this.serve(req, res, input.buffer, input.buffer.length, input.mimeType, input.width, input.cacheKey, "1", true, input.revalidateEtag);
  }

  private async serve(req: IncomingMessage, res: ServerResponse, source: string | Buffer, size: number,
    mime: string, width: number, sourceKey: string, versionKey: string, immutable: boolean, revalidateEtag?: string) {
    if (res.headersSent) return true;
    if (!isRasterImage(mime) || size <= (width <= 160 ? 16 : 48) * 1024) return false;
    const key = createHash("sha256").update(`${sourceKey}|${versionKey}|${width}`).digest("hex").slice(0, 32);
    const etag = revalidateEtag ?? `"t-${key}"`;
    const headers = {
      ETag: etag,
      "Cache-Control": revalidateEtag ? "private, no-cache" : immutable ? "private, max-age=86400" : "private, max-age=300, must-revalidate",
      "X-Content-Type-Options": "nosniff",
    };
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, headers);
      res.end();
      return true;
    }
    try {
      let job = this.pending.get(key);
      if (!job) {
        job = this.lookup(key, source, width, size).finally(() => this.pending.delete(key));
        this.pending.set(key, job);
      }
      const thumb = await job;
      if (!thumb) return false;
      const body = req.method === "HEAD" ? undefined : await fs.readFile(thumb.file);
      if (res.headersSent) return true;
      res.writeHead(200, {
        ...headers,
        "Content-Type": thumb.file.endsWith(".webp") ? "image/webp" : "image/jpeg",
        "Content-Length": thumb.size,
      });
      res.end(body);
      return true;
    } catch {
      return res.headersSent;
    }
  }

  private async lookup(key: string, source: string | Buffer, width: number, size: number): Promise<Thumbnail | null> {
    for (const ext of ["webp", "jpg"]) {
      const file = join(this.dir, key + "." + ext);
      const stat = await fs.stat(file).catch(() => null);
      if (stat?.isFile() && stat.size && stat.size < size) return { file, size: stat.size };
    }
    if (this.running >= MAX_THUMB_CONCURRENCY) await new Promise<void>((resolve) => this.queue.push(resolve));
    else this.running++;
    try {
      const data = await encode(source, width);
      if (data.length >= size) return null;
      const webp = data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP";
      if (!webp && !(data[0] === 255 && data[1] === 216)) return null;
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      const file = join(this.dir, key + (webp ? ".webp" : ".jpg"));
      const temp = join(this.dir, key + "." + randomUUID() + ".tmp");
      try {
        await fs.writeFile(temp, data, { mode: 0o600, flag: "wx" });
        await fs.rename(temp, file);
      } finally {
        await fs.unlink(temp).catch(() => {});
      }
      this.cleanup = this.cleanup.then(() => this.prune()).catch(() => {});
      return { file, size: data.length };
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.running--;
    }
  }

  private async prune() {
    const names = (await fs.readdir(this.dir)).filter((name) => /^[a-f0-9]{32}\.(webp|jpg)$/.test(name));
    const files = await Promise.all(names.map(async (name) => {
      const file = join(this.dir, name);
      const { mtimeMs, size } = await fs.stat(file);
      return { file, mtimeMs, size };
    }));
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let bytes = files.reduce((sum, f) => sum + f.size, 0);
    let count = files.length;
    for (const f of files) {
      if (count <= MAX_THUMB_FILES && bytes <= MAX_THUMB_BYTES) break;
      await fs.unlink(f.file);
      bytes -= f.size;
      count--;
    }
  }
}
