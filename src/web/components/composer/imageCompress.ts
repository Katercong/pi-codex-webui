/**
 * 前端双通道图片压缩：在发往模型前将大图等比缩放至长边 <= 1536px、目标 <= 320 KB，
 * 无损原图另走 /api/uploads 通道落盘供 ComfyUI 读取与灯箱查看原图。
 */

export interface CompressedModelImage {
  data: string; // pure base64 without data: prefix
  mimeType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  compressed: boolean;
}

const DEFAULT_MAX_DIM = 1536;
const DEFAULT_TARGET_MAX_BYTES = 320 * 1024;
const SKIP_COMPRESS_BYTES = 250 * 1024;
const QUALITY_STEPS = [0.84, 0.74, 0.64, 0.52];

function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

function splitDataUrl(dataUrl: string, fallbackMime: string): { data: string; mimeType: string } {
  const match = /^data:([^;,]+)?(?:;base64)?,(.*)$/s.exec(dataUrl);
  if (!match) return { data: dataUrl, mimeType: fallbackMime };
  return { data: match[2] ?? "", mimeType: match[1] || fallbackMime };
}

function estimateBase64Bytes(base64: string): number {
  const len = base64.length;
  const pad = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((len * 3) / 4) - pad);
}

async function loadImageSource(
  file: File,
): Promise<{ source: CanvasImageSource; width: number; height: number; cleanup: () => void }> {
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(file);
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      cleanup: () => {
        try {
          bitmap.close();
        } catch {
          // 忽略释放异常
        }
      },
    };
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("解码图片失败"));
      el.src = url;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => URL.revokeObjectURL(url),
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

export async function compressImageForModel(
  file: File,
  options?: { maxDim?: number; targetMaxBytes?: number },
): Promise<CompressedModelImage> {
  const maxDim = options?.maxDim ?? DEFAULT_MAX_DIM;
  const targetMaxBytes = options?.targetMaxBytes ?? DEFAULT_TARGET_MAX_BYTES;
  const originalMime = file.type || "image/png";

  const fallbackOriginal = async (
    width: number | null = null,
    height: number | null = null,
  ): Promise<CompressedModelImage> => {
    const dataUrl = await readFileAsDataUrl(file);
    const { data, mimeType } = splitDataUrl(dataUrl, originalMime);
    return {
      data,
      mimeType,
      sizeBytes: file.size || estimateBase64Bytes(data),
      width,
      height,
      compressed: false,
    };
  };

  // GIF 保留动图原样；解码 API 不可用时安全回退
  if (originalMime === "image/gif" || typeof document === "undefined") {
    return fallbackOriginal();
  }

  let loaded: Awaited<ReturnType<typeof loadImageSource>>;
  try {
    loaded = await loadImageSource(file);
  } catch {
    return fallbackOriginal();
  }

  try {
    const { source, width, height } = loaded;
    const longest = Math.max(width, height);
    if (file.size <= SKIP_COMPRESS_BYTES && longest <= maxDim) {
      return await fallbackOriginal(width, height);
    }

    const scale = longest > maxDim ? maxDim / longest : 1;
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return await fallbackOriginal(width, height);
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source, 0, 0, targetW, targetH);

    let best: { data: string; mimeType: string; sizeBytes: number } | null = null;
    for (const mime of ["image/webp", "image/jpeg"] as const) {
      for (const quality of QUALITY_STEPS) {
        const dataUrl = canvas.toDataURL(mime, quality);
        if (!dataUrl.startsWith(`data:${mime};base64,`)) break; // 浏览器不支持该编码格式
        const data = dataUrl.slice(`data:${mime};base64,`.length);
        const bytes = estimateBase64Bytes(data);
        if (!best || bytes < best.sizeBytes) {
          best = { data, mimeType: mime, sizeBytes: bytes };
        }
        if (bytes <= targetMaxBytes) {
          if (best.sizeBytes >= file.size && longest <= maxDim) {
            return await fallbackOriginal(width, height);
          }
          return {
            data: best.data,
            mimeType: best.mimeType,
            sizeBytes: best.sizeBytes,
            width: targetW,
            height: targetH,
            compressed: true,
          };
        }
      }
      if (best && best.sizeBytes < file.size) break;
    }

    if (best && best.sizeBytes < file.size) {
      return {
        data: best.data,
        mimeType: best.mimeType,
        sizeBytes: best.sizeBytes,
        width: targetW,
        height: targetH,
        compressed: true,
      };
    }

    return await fallbackOriginal(width, height);
  } catch {
    return fallbackOriginal();
  } finally {
    loaded.cleanup();
  }
}
