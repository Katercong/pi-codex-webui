import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { checkFsFilesExist } from "../src/server/fs-service.js";
import { PathGuard } from "../src/server/path-guard.js";
import { snapPreviewWidth } from "../src/server/image-preview-service.js";
import { createWebUiServer } from "../src/server/server.js";
import { withImagePreviewWidth } from "../src/web/components/chat/imagePaths.js";

it("snaps only positive integers to preview widths", () => {
  assert.deepEqual([null, "", "-1", "0", "1x", "1.1", "160", "161", "481", "721", "2000"].map(snapPreviewWidth),
    [null, null, null, null, null, null, 160, 480, 720, 1280, 1280]);
});

it("only rewrites supported relative image URLs", () => {
  for (const src of ["/api/uploads/a/b/raw", "/api/sessions/a/images/b"]) {
    assert.equal(withImagePreviewWidth(src, 160), src + "?w=160");
  }
  const url = "/api/fs/raw?cwd=%2Fa&rel=a.png";
  assert.equal(withImagePreviewWidth(url + "&w=1", 720), url + "&w=720");
  for (const src of ["data:image/png;base64,abc", "blob:x", "https://a/api/fs/raw", "/api/fs/raw?rel=a.SVG",
    "/api/sessions/a/images/a.gif", "/api/uploads/a/b/preview"]) assert.equal(withImagePreviewWidth(src, 160), src);
});

it("serves conditional workspace, upload and history images with private thumbnails", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-preview-"));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "workspace");
  await fs.mkdir(agentDir);
  await fs.mkdir(cwd);
  const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir });
  t.after(async () => {
    await server.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const session = await (await fetch(server.url + "/api/sessions", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cwd, title: "Preview" }),
  })).json();
  const base = server.url + "/api/fs/raw?cwd=" + encodeURIComponent(cwd) + "&rel=";
  await fs.writeFile(path.join(cwd, "a.svg"), "<svg/>");
  const svg = await fetch(base + "a.svg&w=720");
  assert.equal(svg.headers.get("content-type"), "image/svg+xml");
  assert.equal(svg.headers.get("content-security-policy"), "sandbox");
  assert.equal(await svg.text(), "<svg/>");

  const pillow = spawnSync("python3", ["-c", "from PIL import Image"]).status === 0;
  const png = pillow ? execFileSync("python3", ["-c", `
import os, sys
from PIL import Image
Image.frombytes("RGB", (1200,900), os.urandom(1200*900*3)).save(sys.stdout.buffer, "PNG")
`], { maxBuffer: 5 * 1024 * 1024 }) : Buffer.alloc(70000);
  await fs.writeFile(path.join(cwd, "a.png"), png);
  const upload = await (await fetch(server.url + "/api/uploads?sessionId=" + session.id + "&name=图片.png",
    { method: "POST", body: png })).json();
  await fs.writeFile(path.join(root, "outside.png"), png);
  await fs.symlink("../outside.png", path.join(cwd, "escape.png"));
  const paths = ["", "a.png", "a.png", "missing.png", ".", "../outside.png", "escape.png", "a.svg"];
  const existing = ["a.png", "a.svg"];
  assert.deepEqual(await checkFsFilesExist(new PathGuard([cwd]), cwd, paths), existing);
  const ref = { sessionId: session.id, id: upload.id };
  const exists = await fetch(server.url + "/api/fs/exists", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, paths, uploads: [ref, ref, { ...ref, id: "missing" }] }),
  });
  assert.equal(exists.status, 200);
  assert.deepEqual(await exists.json(), { existing, existingUploads: [session.id + "/" + upload.id] });
  const raw = base + "a.png";
  const uploaded = server.url + "/api/uploads/" + session.id + "/" + upload.id + "/raw";
  async function check(url: string, preview = false) {
    const res = await fetch(url);
    assert.equal(res.status, 200, url);
    const etag = res.headers.get("etag");
    assert.ok(etag);
    assert.match(res.headers.get("cache-control")!, /^private, max-age=/);
    const data = Buffer.from(await res.arrayBuffer());
    if (preview) {
      assert.match(res.headers.get("content-type")!, /^image\/(webp|jpeg)$/);
      assert.ok(data.length < png.length / 2);
    } else assert.deepEqual(data, png);
    const head = await fetch(url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(data.length));
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    assert.equal((await fetch(url, { headers: { "If-None-Match": etag } })).status, 304);
  }
  await check(raw);
  await check(uploaded);
  if (!pillow) return check(raw + "&w=720");
  await check(raw + "&w=720", true);
  await check(raw + "&w=160", true);
  await check(uploaded + "?w=160", true);
  await fs.appendFile(session.filePath, JSON.stringify({
    type: "message", id: "u1", timestamp: new Date().toISOString(),
    message: { role: "user", content: [{ type: "image", mimeType: "image/png", data: png.toString("base64") }] },
  }) + "\n");
  const history = await (await fetch(server.url + "/api/sessions/" + session.id + "/history")).json();
  await check(server.url + history.messages[0].images[0].data + "?w=160", true);
  const files = await fs.readdir(path.join(agentDir, "cache", "thumbs"));
  assert.equal(files.filter((f) => /\.(webp|jpg)$/.test(f)).length, 4);
});
