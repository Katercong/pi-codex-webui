import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { CheckpointService } from "../src/server/checkpoint-service.js";
import { createWebUiServer } from "../src/server/server.js";
import {
  appendSessionRewind,
  createDraftSessionFile,
  getSessionLeafEntryId,
  readSessionHistory,
  readUserEntryForRewind,
} from "../src/server/session-reader.js";
import { PiRpcClient } from "../src/server/rpc-client.js";

const execFile = promisify(execFileCb);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd, encoding: "utf8" });
  return stdout.trim();
}

async function initTempRepoWithoutUser(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await git(dir, "init");
  // Intentionally do NOT set user.name/user.email in repo config to verify commit-tree env fallback
  await fs.writeFile(path.join(dir, "a.txt"), "v1\n", "utf8");
  await fs.writeFile(path.join(dir, "b.txt"), "keep\n", "utf8");
  await fs.writeFile(path.join(dir, ".gitignore"), "ignored.log\n", "utf8");
  await execFile(
    "git",
    [
      "-c",
      "user.name=Init",
      "-c",
      "user.email=init@local",
      "add",
      "a.txt",
      "b.txt",
      ".gitignore",
    ],
    { cwd: dir },
  );
  await execFile(
    "git",
    [
      "-c",
      "user.name=Init",
      "-c",
      "user.email=init@local",
      "commit",
      "-m",
      "initial",
    ],
    { cwd: dir },
  );
}

describe("CheckpointService", () => {
  it("captures and restores modified, deleted, and newly created files without touching HEAD or index", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pi-cp-"));
    const agentDir = path.join(tmp, "agent");
    const repoDir = path.join(tmp, "repo");
    try {
      await initTempRepoWithoutUser(repoDir);
      const cp = new CheckpointService(agentDir);
      const headBefore = await git(repoDir, "rev-parse", "HEAD");
      const statusBefore = await git(repoDir, "status", "--porcelain");

      // Uncommitted user change before prompt should be captured as baseline
      await fs.writeFile(path.join(repoDir, "a.txt"), "v1-dirty\n", "utf8");
      await fs.writeFile(path.join(repoDir, "ignored.log"), "secret-log\n", "utf8");

      const pending = await cp.captureBeforePrompt("s1", repoDir, null);
      assert.ok(pending);
      const rec = await cp.bindPendingToEntry("s1", "u1");
      assert.ok(rec);

      // Simulate staged file + AI mutations (modify, delete, create nested untracked)
      await fs.writeFile(path.join(repoDir, "a.txt"), "v2-ai\n", "utf8");
      await fs.rm(path.join(repoDir, "b.txt"));
      await fs.mkdir(path.join(repoDir, "sub", "deep"), { recursive: true });
      await fs.writeFile(path.join(repoDir, "sub", "deep", "new.txt"), "created by ai\n", "utf8");
      await git(repoDir, "add", "a.txt");
      const indexTreeBeforeRestore = await git(repoDir, "write-tree");

      const preview = await cp.previewDiff("s1", repoDir, "u1");
      assert.equal(preview.isGitRepo, true);
      assert.equal(preview.hasCodeCheckpoint, true);
      const map = new Map(preview.files.map((f) => [f.path, f.status]));
      assert.equal(map.get("a.txt"), "M");
      assert.equal(map.get("b.txt"), "A");
      assert.equal(map.get("sub/deep/new.txt"), "D");
      assert.equal(map.has("ignored.log"), false);

      const restored = await cp.restoreCodeForEntry("s1", repoDir, "u1");
      assert.equal(await fs.readFile(path.join(repoDir, "a.txt"), "utf8"), "v1-dirty\n");
      assert.equal(await fs.readFile(path.join(repoDir, "b.txt"), "utf8"), "keep\n");
      assert.equal(await fs.readFile(path.join(repoDir, "ignored.log"), "utf8"), "secret-log\n");
      await assert.rejects(() => fs.stat(path.join(repoDir, "sub", "deep", "new.txt")));
      // Empty dirs created by AI should be pruned
      await assert.rejects(() => fs.stat(path.join(repoDir, "sub")));

      // HEAD & .git/index must be untouched
      assert.equal(await git(repoDir, "rev-parse", "HEAD"), headBefore);
      assert.equal(await git(repoDir, "write-tree"), indexTreeBeforeRestore);
      assert.ok(typeof statusBefore === "string");

      // Restore backup tree (undo) brings back AI edits
      await cp.restoreBackupTree(restored.repoRoot, repoDir, restored.backupTreeSha);
      assert.equal(await fs.readFile(path.join(repoDir, "a.txt"), "utf8"), "v2-ai\n");
      assert.equal(await fs.readFile(path.join(repoDir, "sub", "deep", "new.txt"), "utf8"), "created by ai\n");

      await cp.cleanupSession("s1");
      assert.deepEqual(await cp.listCheckpointEntryIds("s1"), []);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("bounds pending prompts and binds remaining checkpoints in FIFO order", async (t) => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pi-fifo-"));
    t.after(() => fs.rm(tmp, { recursive: true, force: true }));
    const repo = path.join(tmp, "repo");
    await initTempRepoWithoutUser(repo);
    const cp = new CheckpointService(path.join(tmp, "agent"));
    const items = [];
    for (let i = 0; i < 6; i++) {
      items.push(await cp.captureBeforePrompt("s", repo, String(i)));
    }
    assert.ok(items[0]);
    assert.ok(items[1]);
    assert.ok(items[2]);
    assert.equal(items[5], null);
    assert.equal(cp.getPending("s"), items[0]);
    await cp.discardPendingById("s", items[1]!.id);
    const bound = await Promise.all([cp.bindPendingToEntry("s", "a"), cp.bindPendingToEntry("s", "b")]);
    assert.deepEqual(bound.map(record => record?.id), [items[0]!.id, items[2]!.id]);
    assert.deepEqual(await cp.listCheckpointEntryIds("s"), ["a", "b"]);
    await cp.discardPending("s");
    assert.equal(cp.getPending("s"), null);
    const refs = await git(repo, "for-each-ref", "--format=%(refname)", "refs/pi-webui-checkpoints");
    assert.deepEqual(refs.split("\n").sort(), [items[0]!.refName, items[2]!.refName].sort());
  });

  it("preserves CRLF and the real index and validates all conflicts before writing", async (t) => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pi-eol-"));
    t.after(() => fs.rm(tmp, { recursive: true, force: true }));
    const repo = path.join(tmp, "repo");
    await initTempRepoWithoutUser(repo);
    const cp = new CheckpointService(path.join(tmp, "agent"));
    const a = path.join(repo, "a.txt");
    const b = path.join(repo, "b.txt");
    const index = path.join(repo, ".git", "index");
    const original = await fs.readFile(index);
    await fs.writeFile(path.join(repo, ".gitattributes"), "a.txt text eol=crlf\n");
    await fs.writeFile(a, "one\r\ntwo\r\n");
    await cp.captureBeforePrompt("s", repo, null);
    await cp.bindPendingToEntry("s", "u");
    await fs.writeFile(a, "edited\r\n");
    await fs.unlink(b);
    await fs.symlink(a, b);
    await assert.rejects(cp.restoreCodeForEntry("s", repo, "u"), /符号链接/);
    assert.equal(await fs.readFile(a, "utf8"), "edited\r\n");
    await fs.unlink(b);
    await fs.mkdir(b);
    await fs.writeFile(path.join(b, "ignored.log"), "keep");
    await assert.rejects(cp.restoreCodeForEntry("s", repo, "u"), /冲突/);
    assert.equal(await fs.readFile(a, "utf8"), "edited\r\n");
    assert.equal(await fs.readFile(path.join(b, "ignored.log"), "utf8"), "keep");
    await fs.unlink(path.join(b, "ignored.log"));
    await fs.writeFile(path.join(b, "child"), "child");
    const backup = await cp.restoreCodeForEntry("s", repo, "u");
    assert.equal(await fs.readFile(a, "utf8"), "one\r\ntwo\r\n");
    assert.equal(await fs.readFile(b, "utf8"), "keep\n");
    await cp.restoreBackupTree(backup.repoRoot, repo, backup.backupTreeSha);
    assert.equal(await fs.readFile(path.join(b, "child"), "utf8"), "child");
    assert.deepEqual(await fs.readFile(index), original);
  });

  it("isolates subdirectory workspace from parent repo changes and degrades gracefully for non-git dir", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pi-cp-sub-"));
    const agentDir = path.join(tmp, "agent");
    const repoDir = path.join(tmp, "repo");
    const subDir = path.join(repoDir, "app");
    const plainDir = path.join(tmp, "plain");
    try {
      await initTempRepoWithoutUser(repoDir);
      await fs.mkdir(subDir, { recursive: true });
      await fs.mkdir(plainDir, { recursive: true });
      await fs.writeFile(path.join(subDir, "in.txt"), "orig\n", "utf8");
      await fs.writeFile(path.join(repoDir, "outside.txt"), "orig-out\n", "utf8");

      const cp = new CheckpointService(agentDir);
      assert.equal(await cp.captureBeforePrompt("s-plain", plainDir, null), null);
      const plainPreview = await cp.previewDiff("s-plain", plainDir, "u1");
      assert.equal(plainPreview.isGitRepo, false);
      assert.equal(plainPreview.hasCodeCheckpoint, false);

      await cp.captureBeforePrompt("s-sub", subDir, null);
      const rec = await cp.bindPendingToEntry("s-sub", "u1");
      assert.ok(rec);
      assert.equal(await git(repoDir, "ls-tree", "-r", "--name-only", rec.treeSha), "app/in.txt");
      await fs.writeFile(path.join(subDir, "in.txt"), "changed-in\n", "utf8");
      await fs.writeFile(path.join(repoDir, "outside.txt"), "changed-out\n", "utf8");

      const preview = await cp.previewDiff("s-sub", subDir, "u1");
      assert.deepEqual(preview.files, [{ path: "in.txt", status: "M" }]);

      await cp.restoreCodeForEntry("s-sub", subDir, "u1");
      assert.equal(await fs.readFile(path.join(subDir, "in.txt"), "utf8"), "orig\n");
      assert.equal(await fs.readFile(path.join(repoDir, "outside.txt"), "utf8"), "changed-out\n");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("Session rewind HTTP flow & pi RPC compatibility", () => {
  it("rewinds first and middle turns losslessly, preserves custom title, supports undo, and pi sees truncated branch", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pi-rw-"));
    const agentDir = path.join(tmp, "agent");
    const wsDir = path.join(tmp, "ws");
    await initTempRepoWithoutUser(wsDir);
    const srv = await createWebUiServer({
      host: "127.0.0.1",
      port: 0,
      agentDir,
      enableAutoUpdateTimer: false,
    });
    try {
      const wsRes = await fetch(`${srv.url}/api/workspaces`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: wsDir }),
      });
      assert.equal(wsRes.status, 201);

      const draft = await createDraftSessionFile(agentDir, wsDir, { title: "初始标题" });
      await fs.appendFile(
        draft.filePath,
        [
          JSON.stringify({
            type: "message",
            id: "u1",
            parentId: null,
            timestamp: "2026-12-29T00:00:01.000Z",
            message: { role: "user", content: "第一条提问", timestamp: 1 },
          }),
          JSON.stringify({
            type: "message",
            id: "a1",
            parentId: "u1",
            timestamp: "2026-12-29T00:00:02.000Z",
            message: { role: "assistant", content: [{ type: "text", text: "第一条回复" }], stopReason: "stop", timestamp: 2 },
          }),
          JSON.stringify({
            type: "session_info",
            id: "t1",
            parentId: "a1",
            timestamp: "2026-12-29T00:00:03.000Z",
            name: "自定义会话名",
          }),
          JSON.stringify({
            type: "message",
            id: "u2",
            parentId: "t1",
            timestamp: "2026-12-29T00:00:04.000Z",
            message: { role: "user", content: "第二条提问", timestamp: 4 },
          }),
          JSON.stringify({
            type: "message",
            id: "a2",
            parentId: "u2",
            timestamp: "2026-12-29T00:00:05.000Z",
            message: { role: "assistant", content: [{ type: "text", text: "第二条回复" }], stopReason: "stop", timestamp: 5 },
          }),
        ].join("\n") + "\n",
        "utf8",
      );

      // Re-index by calling sessions API after sync or directly reading
      const listRes = await fetch(`${srv.url}/api/sessions?cwd=${encodeURIComponent(wsDir)}`);
      const sessions = await listRes.json();
      assert.ok(Array.isArray(sessions));

      // Use session-reader directly for first-turn rewind (parentId: null) and title preservation
      const targetFirst = await readUserEntryForRewind(draft.filePath, "u1");
      assert.equal(targetFirst.parentId, null);
      assert.equal(targetFirst.removedMessageCount, 4);
      assert.equal(targetFirst.preserveTitle, "自定义会话名");

      await appendSessionRewind(draft.filePath, {
        parentId: targetFirst.parentId,
        targetEntryId: "u1",
        previousLeafId: targetFirst.previousLeafId,
        restoredCode: false,
        checkpointId: null,
        undoToken: "undo-1",
        preserveTitle: targetFirst.preserveTitle,
      });

      const afterFirst = await readSessionHistory(draft.filePath, draft.id);
      assert.equal(afterFirst.messages.length, 0);
      assert.equal(afterFirst.title, "自定义会话名");

      // Undo back to a2
      await appendSessionRewind(draft.filePath, {
        parentId: targetFirst.previousLeafId,
        targetEntryId: targetFirst.previousLeafId ?? "",
        previousLeafId: null,
        restoredCode: false,
        checkpointId: null,
        undoToken: "undo-1",
        isUndo: true,
      });
      const afterUndo = await readSessionHistory(draft.filePath, draft.id);
      assert.equal(afterUndo.messages.length, 4);
      assert.equal(afterUndo.title, "自定义会话名");

      // Rewind to u2 and verify real pi --mode rpc sees only u1 + a1
      const targetSecond = await readUserEntryForRewind(draft.filePath, "u2");
      assert.equal(targetSecond.removedMessageCount, 2);
      await appendSessionRewind(draft.filePath, {
        parentId: targetSecond.parentId,
        targetEntryId: "u2",
        previousLeafId: targetSecond.previousLeafId,
        restoredCode: false,
        checkpointId: null,
        undoToken: "undo-2",
      });

      const client = new PiRpcClient({ cwd: wsDir, sessionFile: draft.filePath, extraArgs: ["--no-extensions", "--no-mcp"] });
      client.start();
      try {
        const res = await client.sendCommand("get_messages", undefined, 8000);
        assert.equal(res.success, true);
        const msgs = (res.data as { messages: Array<{ role: string }> }).messages;
        assert.deepEqual(
          msgs.filter((m) => m.role === "user" || m.role === "assistant").map((m) => m.role),
          ["user", "assistant"],
        );
      } finally {
        await client.gracefulClose();
      }
    } finally {
      await srv.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("exposes /api/sessions/:id/rewind/preview, /rewind, and /rewind/undo with code restore confirmation", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pi-rw-http-"));
    const agentDir = path.join(tmp, "agent");
    const wsDir = path.join(tmp, "ws");
    await initTempRepoWithoutUser(wsDir);
    const srv = await createWebUiServer({
      host: "127.0.0.1",
      port: 0,
      agentDir,
      enableAutoUpdateTimer: false,
    });
    try {
      const created = await (
        await fetch(`${srv.url}/api/sessions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ cwd: wsDir, title: "回滚接口测试" }),
        })
      ).json();

      // Seed user turn + checkpoint directly
      const cp = new CheckpointService(agentDir);
      await cp.captureBeforePrompt(created.id, wsDir, null);
      await cp.bindPendingToEntry(created.id, "u-http-1");
      await fs.appendFile(
        created.filePath,
        [
          JSON.stringify({
            type: "message",
            id: "u-http-1",
            parentId: null,
            timestamp: "2026-12-29T00:00:01.000Z",
            message: { role: "user", content: "修改 a.txt", timestamp: 1 },
          }),
          JSON.stringify({
            type: "message",
            id: "a-http-1",
            parentId: "u-http-1",
            timestamp: "2026-12-29T00:00:02.000Z",
            message: { role: "assistant", content: [{ type: "text", text: "已修改" }], stopReason: "stop", timestamp: 2 },
          }),
        ].join("\n") + "\n",
        "utf8",
      );
      await fs.writeFile(path.join(wsDir, "a.txt"), "after-ai\n", "utf8");

      const histRes = await (await fetch(`${srv.url}/api/sessions/${created.id}/history`)).json();
      assert.deepEqual(histRes.checkpointEntryIds, ["u-http-1"]);

      const preview = await (
        await fetch(`${srv.url}/api/sessions/${created.id}/rewind/preview`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ entryId: "u-http-1" }),
        })
      ).json();
      assert.equal(preview.removedMessageCount, 2);
      assert.equal(preview.hasCodeCheckpoint, true);
      assert.deepEqual(preview.codeFiles, [{ path: "a.txt", status: "M" }]);

      const rewind = (mode: string) => fetch(`${srv.url}/api/sessions/${created.id}/rewind`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ entryId: "u-http-1", mode }),
      });
      assert.equal((await rewind("invalid")).status, 400);

      // Missing confirm header for code rewind must be rejected
      const denied = await fetch(`${srv.url}/api/sessions/${created.id}/rewind`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ entryId: "u-http-1", mode: "conversation_and_code" }),
      });
      assert.equal(denied.status, 400);

      const rwRes = await fetch(`${srv.url}/api/sessions/${created.id}/rewind`, {
        method: "POST",
        headers: { "content-type": "application/json", "X-Webui-Action": "confirm" },
        body: JSON.stringify({ entryId: "u-http-1", mode: "conversation_and_code" }),
      });
      assert.equal(rwRes.status, 200);
      const rwBody = await rwRes.json();
      assert.equal(rwBody.restoredText, "修改 a.txt");
      assert.equal(rwBody.restoredCode, true);
      assert.equal(await fs.readFile(path.join(wsDir, "a.txt"), "utf8"), "v1\n");

      const histAfter = await (await fetch(`${srv.url}/api/sessions/${created.id}/history`)).json();
      assert.equal(histAfter.messages.length, 0);

      const undo = (undoToken: string, confirm = true) => fetch(`${srv.url}/api/sessions/${created.id}/rewind/undo`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(confirm ? { "X-Webui-Action": "confirm" } : {}) },
        body: JSON.stringify({ undoToken }),
      });
      assert.equal((await undo(rwBody.undoToken, false)).status, 400);
      await fs.writeFile(path.join(wsDir, "a.txt"), "new edit\n");
      const conflict = await undo(rwBody.undoToken);
      assert.equal(conflict.status, 409);
      assert.match(await conflict.text(), /CONFLICT/);
      assert.equal(await fs.readFile(path.join(wsDir, "a.txt"), "utf8"), "new edit\n");
      await fs.writeFile(path.join(wsDir, "a.txt"), "v1\n");

      // Undo restores both conversation and code
      const undoRes = await undo(rwBody.undoToken);
      assert.equal(undoRes.status, 200);
      assert.equal(await fs.readFile(path.join(wsDir, "a.txt"), "utf8"), "after-ai\n");
      const histRestored = await (await fetch(`${srv.url}/api/sessions/${created.id}/history`)).json();
      assert.equal(histRestored.messages.length, 2);

      const second = await (await rewind("conversation_only")).json();
      await fs.appendFile(created.filePath, JSON.stringify({
        type: "message", id: "new-user", parentId: await getSessionLeafEntryId(created.filePath),
        timestamp: new Date().toISOString(), message: { role: "user", content: "新消息", timestamp: Date.now() },
      }) + "\n");
      const stale = await undo(second.undoToken);
      assert.equal(stale.status, 409);
      assert.match(await stale.text(), /CONFLICT/);
      assert.equal(await getSessionLeafEntryId(created.filePath), "new-user");
      assert.equal((await undo(second.undoToken)).status, 404);
    } finally {
      await srv.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
