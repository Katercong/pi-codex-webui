import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, it } from "node:test";
import { SessionIndex } from "../src/server/session-index.js";
import {
  appendSessionRename,
  clearSessionFileCache,
  getSessionFileCacheStats as stats,
  readSessionHistory,
  readSessionImage,
  readSessionIndexEntry,
} from "../src/server/session-reader.js";

let dir: string, file: string;
const timestamp = "2026-01-01T00:00:00.000Z";
const header = JSON.stringify({ type: "session", id: "s", cwd: "/work", timestamp });
function line(id: string, text: string, parentId: string | null = null) {
  return JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp,
    message: {
      role: "user",
      timestamp,
      content: [
        { type: "text", text },
        { type: "image", data: "YWJj", mimeType: "image/png" },
      ],
    },
  });
}
const lazy = () => readSessionHistory(file, undefined, { lazyImages: true });
beforeEach(async () => {
  clearSessionFileCache();
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "session-cache-"));
  file = path.join(dir, "s.jsonl");
  await fs.writeFile(file, "\ufeff" + header + "\r\n" + line("a", "中文\u2028甲\u2029乙") + "\r\n");
});
afterEach(async () => {
  clearSessionFileCache();
  await fs.rm(dir, { recursive: true, force: true });
});

it("shares index and lazy history reads without sharing mutable top-level fields", async () => {
  const index = await readSessionIndexEntry(file);
  assert.ok(index);
  index.cwd = "changed";
  const history = await lazy();
  history.cwd = "changed";
  assert.equal((await lazy()).cwd, "/work");
  assert.equal((await readSessionIndexEntry(file))?.cwd, "/work");
  assert.equal(stats().fullReads, 1);
  assert.equal(stats().cacheHits, 3);
});

it("reparses incomplete and unterminated records on append and rename", async () => {
  await lazy();
  const b = line("b", "second", "a");
  await fs.appendFile(file, b.slice(0, -4));
  assert.equal((await lazy()).messages.length, 1);
  await fs.appendFile(file, b.slice(-4));
  assert.equal((await lazy()).messages.length, 2);
  await appendSessionRename(file, "renamed");
  const result = await lazy();
  assert.equal(result.title, "renamed");
  assert.equal(result.messages.length, 2);
  assert.equal((result.messages[0] as { text: string }).text, "中文\u2028甲\u2029乙");
  assert.equal(stats().incrementalReads, 3);
  assert.equal(stats().fullReads, 1);
  clearSessionFileCache();
  assert.deepEqual(await lazy(), result);
});

it("rejects a larger in-place rewrite with mismatching signature", async () => {
  await lazy();
  const before = await fs.stat(file);
  const text = "rewritten".repeat(80);
  await fs.writeFile(file, header + "\n" + line("c", text) + "\n");
  assert.equal((await fs.stat(file)).ino, before.ino);
  assert.equal(((await lazy()).messages[0] as { text: string }).text, text);
  assert.equal(stats().fullReads, 2);
  assert.equal(stats().incrementalReads, 0);
});

it("retains lazy image URLs and reads exact image bytes independently of raw history", async () => {
  const first = (await lazy()).messages[0];
  assert.ok(first?.role === "user");
  assert.equal(first.images[0]?.data, "/api/sessions/s/images/u-0-1");
  const raw = (await readSessionHistory(file, undefined, { lazyImages: false })).messages[0];
  assert.ok(raw?.role === "user");
  assert.equal(raw.images[0]?.data, "YWJj");
  const data = Buffer.from("abc");
  const etag = '"' + createHash("sha256").update(data).digest("hex").slice(0, 24) + '"';
  assert.deepEqual(await readSessionImage(file, "u-0-1"), { data, mimeType: "image/png", etag });
  assert.equal(stats().imageTargetedReads, 1);
  assert.equal(stats().fullReads, 1);
});

it("skips unchanged index writes and evicts deleted sessions", async (t) => {
  const db = new SessionIndex(dir);
  try {
    const session = await db.createSessionDraft({ cwd: dir });
    const spy = t.mock.method(db as unknown as { upsertSessionEntry: () => void }, "upsertSessionEntry");
    assert.equal((await db.refreshSession(session.id))?.id, session.id);
    assert.equal(spy.mock.callCount(), 0);
    assert.equal(stats().entries, 1);
    assert.ok(await db.deleteSession(session.id));
    assert.equal(stats().entries, 0);
  } finally {
    db.close();
  }
});

it("deduplicates concurrent loads and bounds the LRU", async () => {
  await Promise.all(Array.from({ length: 8 }, lazy));
  assert.equal(stats().fullReads, 1);
  for (let i = 0; i < 24; i++) {
    const other = path.join(dir, i + ".jsonl");
    await fs.copyFile(file, other);
    await readSessionIndexEntry(other);
  }
  assert.equal(stats().entries, 24);
  await lazy();
  assert.equal(stats().fullReads, 26);
});
