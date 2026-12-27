// Unit tests for workspace/upload image path extraction and live tool image extraction.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractLiveToolImages,
  extractLocalImageAssets,
} from "../src/web/components/chat/imagePaths.js";

const opts = {
  cwd: "/work/project",
  rawFileUrl: (cwd: string, rel: string) => `/api/fs/raw?cwd=${encodeURIComponent(cwd)}&rel=${encodeURIComponent(rel)}`,
  rawUploadUrl: (sid: string, id: string) => `/api/uploads/${encodeURIComponent(sid)}/${encodeURIComponent(id)}/raw`,
};

describe("imagePaths", () => {
  it("extracts workspace relative/absolute and upload paths while blocking URLs and traversal", () => {
    const assets = extractLocalImageAssets(
      {
        texts: [
          "生成完成：![preview](renders/comfy_a.png) 和 `renders/comfy_b.webp`",
          "绝对路径：/work/project/out/final.jpg",
          "上传原图：/home/u/.pi/agent/uploads/sess-1/abc123.png",
          "跳过外链：https://example.com/a.png 和 http://127.0.0.1/b.png",
          "跳过越界：../../etc/secret.png 和 /other/dir/x.png",
        ],
        toolArgs: [{ path: "renders/comfy_a.png" }, { filePath: "out/extra.png" }],
        toolOutputs: ["Saved to /work/project/out/saved.png"],
      },
      {
        ...opts,
        existingPaths: new Set(["out/already.png"]),
      },
    );

    assert.deepEqual(
      assets.map((a) => a.path),
      [
        "renders/comfy_a.png",
        "renders/comfy_b.webp",
        "out/final.jpg",
        "/home/u/.pi/agent/uploads/sess-1/abc123.png",
        "out/extra.png",
        "out/saved.png",
      ],
    );
    assert.equal(assets[3]?.data, "/api/uploads/sess-1/abc123.png/raw");
    assert.ok(assets[0]?.data.startsWith("/api/fs/raw?"));
  });

  it("caps extracted local image paths at 16 per message", () => {
    const texts = Array.from({ length: 24 }, (_, i) => `\`out/img_${i}.png\``);
    const assets = extractLocalImageAssets({ texts }, opts);
    assert.equal(assets.length, 16);
  });

  it("extracts live tool images from tool_execution_end result blocks", () => {
    const imgs = extractLiveToolImages(
      {
        content: [
          { type: "text", text: "done" },
          { type: "image", data: "AAAA", mimeType: "image/png" },
        ],
      },
      "tc-1",
      { path: "renders/live.png" },
      "read",
    );
    assert.equal(imgs.length, 1);
    assert.equal(imgs[0]?.id, "live-tc-1-1");
    assert.equal(imgs[0]?.path, "renders/live.png");
    assert.equal(imgs[0]?.alt, "live.png");
    assert.equal(imgs[0]?.sourceToolName, "read");
    assert.equal(imgs[0]?.toolCallId, "tc-1");
  });

  it("preserves exact text appearance order across inline code, markdown links, and bare paths", () => {
    const assets = extractLocalImageAssets(
      {
        texts: [
          "先看裸路径 renders/first.png 再看反引号 `renders/second.png` 最后看 ![third](renders/third.png)",
        ],
      },
      opts,
    );
    assert.deepEqual(
      assets.map((a) => a.path),
      ["renders/first.png", "renders/second.png", "renders/third.png"],
    );
  });
});
