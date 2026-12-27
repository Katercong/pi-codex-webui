import { Readable } from "node:stream";
import { UploadsService, sanitizeUploadName } from "../src/server/uploads-service.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { promisify } from "node:util";
import {
  MAX_PREVIEW_BYTES,
  listFsTree,
  readFsFile,
  searchFs,
  writeRawFileResponse,
} from "../src/server/fs-service.js";
import { GitService } from "../src/server/git-service.js";
import { ModelsService, maskApiKey, validateApiKey } from "../src/server/models-service.js";
import { PathGuard, ServerApiError } from "../src/server/path-guard.js";
import { SessionIndex } from "../src/server/session-index.js";
import {
  cloneSessionFile,
  createDraftSessionFile,
  encodeCwdDirName,
  readSessionHistory,
  readSessionIndexEntry,
} from "../src/server/session-reader.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("PathGuard", () => {
  it("allows valid workspace files and blocks traversal, null bytes, and symlink escapes", async () => {
    const base = await makeTempDir("pi-webui-guard-");
    const workspace = path.join(base, "workspace");
    const outside = path.join(base, "outside");
    await fs.mkdir(path.join(workspace, "src"), { recursive: true });
    await fs.mkdir(outside, { recursive: true });

    const validFile = path.join(workspace, "src", "app.ts");
    const outsideFile = path.join(outside, "secret.txt");
    await fs.writeFile(validFile, "export const ok = true;\n", "utf8");
    await fs.writeFile(outsideFile, "TOP_SECRET", "utf8");

    const guard = new PathGuard();
    const realWorkspace = await guard.allowRoot(workspace);

    const resolvedValid = await guard.resolveSafePath(workspace, "src/app.ts");
    assert.equal(resolvedValid, await fs.realpath(validFile));

    await assert.rejects(
      () => guard.resolveSafePath(workspace, "../outside/secret.txt"),
      (err: unknown) =>
        err instanceof ServerApiError && err.code === "FORBIDDEN_PATH" && err.statusCode === 403,
    );

    await assert.rejects(
      () => guard.resolveSafePath(workspace, "src/../../outside/secret.txt"),
      (err: unknown) =>
        err instanceof ServerApiError && err.code === "FORBIDDEN_PATH" && err.statusCode === 403,
    );

    await assert.rejects(
      () => guard.resolveSafePath(workspace, "src/app.ts\0.txt"),
      (err: unknown) =>
        err instanceof ServerApiError && err.code === "FORBIDDEN_PATH" && err.statusCode === 403,
    );

    await assert.rejects(
      () => guard.assertAllowedWorkspace(`${workspace}\0`),
      (err: unknown) =>
        err instanceof ServerApiError && err.code === "FORBIDDEN_PATH" && err.statusCode === 403,
    );

    const linkFile = path.join(workspace, "escape-file.txt");
    let linkRelTarget = "escape-file.txt";
    try {
      await fs.symlink(outsideFile, linkFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") {
        const linkDir = path.join(workspace, "escape-dir");
        await fs.symlink(outside, linkDir, "junction");
        linkRelTarget = "escape-dir/secret.txt";
      } else {
        throw err;
      }
    }

    await assert.rejects(
      () => guard.resolveSafePath(realWorkspace, linkRelTarget),
      (err: unknown) =>
        err instanceof ServerApiError && err.code === "FORBIDDEN_PATH" && err.statusCode === 403,
    );
  });
});

describe("fs-service", () => {
  it("lists tree without skipped dirs, searches files, detects kinds/truncation, and sandboxes SVG", async () => {
    const workspace = await makeTempDir("pi-webui-fs-");
    await fs.mkdir(path.join(workspace, "node_modules", "pkg"), { recursive: true });
    await fs.mkdir(path.join(workspace, ".git"), { recursive: true });
    await fs.mkdir(path.join(workspace, "src"), { recursive: true });
    await fs.mkdir(path.join(workspace, "assets"), { recursive: true });

    await fs.writeFile(path.join(workspace, "node_modules", "pkg", "index.js"), "module.exports={};");
    await fs.writeFile(path.join(workspace, ".git", "HEAD"), "ref: refs/heads/main\n");
    await fs.writeFile(path.join(workspace, "src", "hello.ts"), "export const greeting = 'hi';\n");
    await fs.writeFile(
      path.join(workspace, "assets", "dot.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    const svgText =
      '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="6"/></svg>';
    await fs.writeFile(path.join(workspace, "assets", "icon.svg"), svgText, "utf8");
    await fs.writeFile(path.join(workspace, "assets", "blob.bin"), Buffer.from([1, 2, 0, 3, 4]));
    await fs.writeFile(path.join(workspace, "src", "huge.txt"), Buffer.alloc(MAX_PREVIEW_BYTES + 2048, 0x61));

    const guard = new PathGuard([workspace]);

    const tree = await listFsTree(guard, workspace, "");
    const topNames = tree.entries.map((entry) => entry.name);
    assert.ok(!topNames.includes("node_modules"));
    assert.ok(!topNames.includes(".git"));
    assert.deepEqual(topNames, ["assets", "src"]);

    const searchRes = await searchFs(guard, workspace, "hello");
    assert.equal(searchRes.hits[0]?.rel, "src/hello.ts");

    const skippedSearch = await searchFs(guard, workspace, "pkg");
    assert.equal(
      skippedSearch.hits.some((h) => h.rel.includes("node_modules")),
      false,
    );

    const textPreview = await readFsFile(guard, workspace, "src/hello.ts");
    assert.equal(textPreview.kind, "text");
    assert.equal(textPreview.language, "typescript");
    assert.equal(textPreview.truncated, false);
    assert.equal(textPreview.content, "export const greeting = 'hi';\n");

    const imagePreview = await readFsFile(guard, workspace, "assets/dot.png");
    assert.equal(imagePreview.kind, "image");
    assert.equal(imagePreview.mimeType, "image/png");
    assert.equal(imagePreview.content, null);

    const binaryPreview = await readFsFile(guard, workspace, "assets/blob.bin");
    assert.equal(binaryPreview.kind, "binary");
    assert.equal(binaryPreview.content, null);

    const hugePreview = await readFsFile(guard, workspace, "src/huge.txt");
    assert.equal(hugePreview.kind, "text");
    assert.equal(hugePreview.truncated, true);
    assert.equal(hugePreview.sizeBytes, MAX_PREVIEW_BYTES + 2048);
    assert.equal(Buffer.byteLength(hugePreview.content ?? "", "utf8"), MAX_PREVIEW_BYTES);

    const server = http.createServer((_req, res) => {
      void writeRawFileResponse(guard, workspace, "assets/icon.svg", res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const addr = server.address() as { port: number };
      const response = await fetch(`http://127.0.0.1:${addr.port}/`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-security-policy"), "sandbox");
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      assert.equal(response.headers.get("content-type"), "image/svg+xml");
      assert.equal(await response.text(), svgText);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("models-service", () => {
  it("preserves unknown fields, masks keys strictly, handles blank/clear/invalid keys, and mocks probe/discover", async () => {
    const agentDir = await makeTempDir("pi-webui-models-");
    const modelsPath = path.join(agentDir, "models.json");
    const initialSecret = "sk-super-secret-value-9876";

    await fs.writeFile(
      modelsPath,
      JSON.stringify(
        {
          $schema: "https://example.com/models.schema.json",
          customMeta: { keep: true },
          defaultProviderId: "demo",
          defaultModelId: "demo-1",
          providers: {
            demo: {
              name: "Demo Provider",
              api: "openai-completions",
              baseUrl: "https://api.example.com/v1",
              apiKey: initialSecret,
              compat: { supportsDeveloperRole: false },
              models: [
                {
                  id: "demo-1",
                  name: "Demo One",
                  contextWindow: 128000,
                  maxTokens: 4096,
                  reasoning: false,
                  input: ["text"],
                  compatModelTag: "preserve-me",
                },
              ],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    assert.equal(maskApiKey(initialSecret), "sk-****9876");
    assert.equal(maskApiKey("abcd"), "****");
    assert.equal(maskApiKey(""), null);
    assert.ok(validateApiKey("sk-with space") !== null);
    assert.ok(validateApiKey('sk-"quoted"') !== null);
    assert.ok(validateApiKey("OPENAI_API_KEY=sk-123456") !== null);

    const fetchCalls: Array<{ url: string; auth: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      fetchCalls.push({ url, auth: headers.get("authorization") });

      if (url.endsWith("/v1/models")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "model-alpha",
                display_name: "Model Alpha",
                context_window: 64000,
                max_output_tokens: 32768,
              },
              { id: "model-beta", name: "Model Beta", contextWindow: 128000 },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("unauthorized", { status: 401 });
    };

    const service = new ModelsService({ agentDir, fetchImpl: mockFetch });

    const listed = await service.listProviders();
    assert.equal(listed.providers.length, 1);
    assert.equal(listed.providers[0]?.hasKey, true);
    assert.equal(listed.providers[0]?.maskedKey, "sk-****9876");
    assert.equal(JSON.stringify(listed).includes(initialSecret), false);

    // Blank apiKey preserves existing key and unknown fields
    const afterBlankUpdate = await service.upsertProvider("demo", {
      id: "demo",
      name: "Demo Updated",
      protocol: "openai-compatible",
      baseUrl: "https://api.example.com/v1",
      apiKey: "",
      models: [
        {
          id: "demo-1",
          name: "Demo One",
          contextWindow: 128000,
          maxTokens: 8192,
          reasoning: true,
          input: ["text", "image"],
        },
      ],
    });
    assert.equal(afterBlankUpdate.providers[0]?.hasKey, true);
    assert.equal(afterBlankUpdate.providers[0]?.maskedKey, "sk-****9876");

    const rawAfterBlank = JSON.parse(await fs.readFile(modelsPath, "utf8")) as Record<string, any>;
    assert.equal(rawAfterBlank.$schema, "https://example.com/models.schema.json");
    assert.deepEqual(rawAfterBlank.customMeta, { keep: true });
    assert.deepEqual(rawAfterBlank.providers.demo.compat, { supportsDeveloperRole: false });
    assert.equal(rawAfterBlank.providers.demo.models[0].compatModelTag, "preserve-me");
    assert.equal(rawAfterBlank.providers.demo.apiKey, initialSecret);

    const leftovers = (await fs.readdir(agentDir)).filter((name) => name.includes(".tmp"));
    assert.deepEqual(leftovers, []);

    // Rejects invalid keys
    for (const badKey of ["sk-bad key", "sk-line\nbreak", 'sk-"quote"', "sk-'quote'", "API_KEY=sk-123"]) {
      await assert.rejects(() =>
        service.upsertProvider("demo", {
          id: "demo",
          name: "Demo",
          protocol: "openai-compatible",
          baseUrl: "https://api.example.com/v1",
          apiKey: badKey,
          models: [],
        }),
      );
    }

    // Mocked probeProvider & discoverModels use stored key when apiKey omitted
    const probeOk = await service.probeProvider({
      providerId: "demo",
      protocol: "openai-compatible",
      baseUrl: "https://api.example.com/v1",
    });
    assert.equal(probeOk.ok, true);
    assert.equal(probeOk.statusCode, 200);
    assert.equal(fetchCalls[0]?.auth, `Bearer ${initialSecret}`);

    const discovered = await service.discoverModels({
      providerId: "demo",
      protocol: "openai-compatible",
      baseUrl: "https://api.example.com/v1",
    });
    assert.equal(discovered.ok, true);
    assert.equal(discovered.models.length, 2);
    assert.equal(discovered.models[0]?.id, "model-alpha");
    assert.equal(discovered.models[0]?.contextWindow, 64000);
    assert.equal(discovered.models[0]?.maxTokens, 32768);
    assert.equal(discovered.models[1]?.maxTokens, null);

    const probeFail = await service.probeProvider({
      protocol: "openai-compatible",
      baseUrl: "https://api.example.com/other",
      apiKey: "sk-explicit-override-1111",
    });
    assert.equal(probeFail.ok, false);
    assert.equal(probeFail.statusCode, 401);

    // clearApiKey: true removes key
    const afterClear = await service.upsertProvider("demo", {
      id: "demo",
      name: "Demo Updated",
      protocol: "openai-compatible",
      baseUrl: "https://api.example.com/v1",
      clearApiKey: true,
      models: [],
    });
    assert.equal(afterClear.providers[0]?.hasKey, false);
    assert.equal(afterClear.providers[0]?.maskedKey, null);

    const rawAfterClear = JSON.parse(await fs.readFile(modelsPath, "utf8")) as Record<string, any>;
    assert.equal("apiKey" in rawAfterClear.providers.demo, false);
  });
});

describe("session-reader & session-index", () => {
  it("parses LF JSONL with U+2028/U+2029, projects v3 branches, and rebuilds SQLite WAL after deletion", async () => {
    const agentDir = await makeTempDir("pi-webui-sessions-");
    const workspaceDir = await makeTempDir("pi-webui-ws-");
    const sessionDir = path.join(agentDir, "sessions", encodeCwdDirName(workspaceDir));
    await fs.mkdir(sessionDir, { recursive: true });

    const sessionId = "sess-v3-branch-test";
    const sessionFile = path.join(sessionDir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
    const u2028Text = "LineA\u2028LineB\u2029End";

    const records = [
      {
        type: "session",
        version: 3,
        id: sessionId,
        timestamp: "2026-01-01T00:00:00.000Z",
        cwd: workspaceDir,
      },
      {
        type: "model_change",
        id: "m1",
        parentId: null,
        timestamp: "2026-01-01T00:00:01.000Z",
        provider: "openai",
        modelId: "gpt-4o",
      },
      {
        type: "thinking_level_change",
        id: "t1",
        parentId: "m1",
        timestamp: "2026-01-01T00:00:02.000Z",
        thinkingLevel: "high",
      },
      {
        type: "message",
        id: "u1",
        parentId: "t1",
        timestamp: "2026-01-01T00:00:03.000Z",
        message: { role: "user", content: u2028Text },
      },
      {
        type: "message",
        id: "a-abandoned",
        parentId: "u1",
        timestamp: "2026-01-01T00:00:04.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "ABANDONED_BRANCH" }] },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-01-01T00:00:05.000Z",
        message: {
          role: "assistant",
          provider: "openai",
          model: "gpt-4o",
          content: [
            { type: "thinking", thinking: "think\u2028step" },
            {
              type: "toolCall",
              id: "tc-edit-1",
              name: "edit",
              arguments: { path: "file.ts", oldText: "a", newText: "b" },
            },
            { type: "text", text: "answer\u2029done" },
          ],
          usage: { totalTokens: 150, cost: { total: 0.002 } },
        },
      },
      {
        type: "message",
        id: "tr1",
        parentId: "a1",
        timestamp: "2026-01-01T00:00:06.000Z",
        message: {
          role: "toolResult",
          toolCallId: "tc-edit-1",
          content: [{ type: "text", text: "edited\u2028ok" }],
          isError: false,
        },
      },
    ];

    // Write raw JSONL containing literal U+2028 / U+2029 characters inside JSON strings with LF line endings
    const jsonlRaw = `${records.map((r) => JSON.stringify(r)).join("\n")}\n`
      .replace(/\\u2028/g, "\u2028")
      .replace(/\\u2029/g, "\u2029");
    await fs.writeFile(sessionFile, jsonlRaw, "utf8");

    const entry = await readSessionIndexEntry(sessionFile);
    assert.ok(entry !== null);
    assert.equal(entry.id, sessionId);
    assert.equal(entry.messageCount, 2);
    assert.equal(entry.lastModel, "gpt-4o");
    assert.equal(entry.lastThinkingLevel, "high");

    const history = await readSessionHistory(sessionFile);
    assert.equal(history.messages.length, 2);
    assert.equal(history.messages[0]?.role, "user");
    assert.equal((history.messages[0] as any).text, u2028Text);
    assert.equal(history.messages[1]?.role, "assistant");
    const assistant = history.messages[1] as any;
    assert.equal(assistant.thinking, "think\u2028step");
    assert.equal(assistant.text, "answer\u2029done");
    assert.equal(assistant.tools.length, 1);
    assert.equal(assistant.tools[0].status, "done");
    assert.equal(assistant.tools[0].output, "edited\u2028ok");
    assert.ok(Array.isArray(assistant.tools[0].miniDiff));
    assert.equal(JSON.stringify(history).includes("ABANDONED_BRANCH"), false);

    // Also confirm direct createDraftSessionFile + cloneSessionFile helpers work
    const draftHelper = await createDraftSessionFile(agentDir, workspaceDir, { title: "Helper Draft" });
    const clonedHelper = await cloneSessionFile(draftHelper.filePath, agentDir, workspaceDir);
    assert.equal(clonedHelper.title, "Helper Draft（副本）");

    // SessionIndex sync + WAL + rename/fork/clone/delete + delete sqlite rebuild
    const index = new SessionIndex(agentDir);
    await index.syncFromDisk();

    const dbPath = path.join(agentDir, "pi-codex-webui.sqlite");
    assert.equal(fsSync.existsSync(dbPath), true);
    const probeDb = new DatabaseSync(dbPath);
    const walRow = probeDb.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
    assert.equal(walRow.journal_mode.toLowerCase(), "wal");
    probeDb.close();

    const created = await index.createSessionDraft({
      cwd: workspaceDir,
      title: "Draft Session",
      model: "openai/gpt-4o",
      thinkingLevel: "low",
    });
    assert.equal(created.title, "Draft Session");

    const renamed = await index.renameSession(sessionId, "Renamed Active Session");
    assert.equal(renamed?.title, "Renamed Active Session");

    const forked = await index.forkSession(sessionId, "a1");
    assert.ok(forked !== null);
    assert.equal(forked.parentSession, sessionId);

    const cloned = await index.cloneSession(sessionId);
    assert.ok(cloned !== null);
    assert.equal(cloned.title, "Renamed Active Session（副本）");

    const deleted = await index.deleteSession(cloned.id);
    assert.equal(deleted, true);
    assert.equal(index.getSession(cloned.id), null);
    assert.equal(fsSync.existsSync(cloned.filePath), false);

    index.close();

    // Delete SQLite database & WAL sidecars, then verify automatic rebuild on next syncFromDisk
    await fs.rm(dbPath, { force: true });
    await fs.rm(`${dbPath}-wal`, { force: true });
    await fs.rm(`${dbPath}-shm`, { force: true });

    const rebuiltIndex = new SessionIndex(agentDir);
    await rebuiltIndex.syncFromDisk();
    try {
      const restoredMain = rebuiltIndex.getSession(sessionId);
      const restoredFork = rebuiltIndex.getSession(forked.id);
      const restoredDraft = rebuiltIndex.getSession(created.id);
      assert.equal(restoredMain?.title, "Renamed Active Session");
      assert.equal(restoredFork?.parentSession, sessionId);
      assert.equal(restoredDraft?.title, "Draft Session");
      assert.equal(rebuiltIndex.getSession(cloned.id), null);
    } finally {
      rebuiltIndex.close();
    }
  });
});

describe("GitService", () => {
  it("reports status, unified/untracked diffs, discard + undoDiscard, and non-git directories gracefully", async () => {
    const nonGitDir = await makeTempDir("pi-webui-nongit-");
    const repoDir = await makeTempDir("pi-webui-git-");

    const guard = new PathGuard([nonGitDir, repoDir]);
    const gitService = new GitService(guard);

    const nonGitStatus = await gitService.getStatus(nonGitDir);
    assert.equal(nonGitStatus.isRepo, false);
    assert.equal(nonGitStatus.branch, null);
    assert.deepEqual(nonGitStatus.files, []);

    await execFileAsync("git", ["init"], { cwd: repoDir });
    await execFileAsync("git", ["config", "core.autocrlf", "false"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Test Runner"], { cwd: repoDir });

    const trackedPath = path.join(repoDir, "tracked.txt");
    const untrackedPath = path.join(repoDir, "untracked.txt");
    await fs.writeFile(trackedPath, "line1\nline2\n", "utf8");
    await execFileAsync("git", ["add", "tracked.txt"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "initial commit"], { cwd: repoDir });

    const modifiedContent = "line1\nline2-edited\nline3\n";
    const untrackedContent = "fresh1\nfresh2\n";
    await fs.writeFile(trackedPath, modifiedContent, "utf8");
    await fs.writeFile(untrackedPath, untrackedContent, "utf8");

    const status = await gitService.getStatus(repoDir);
    assert.equal(status.isRepo, true);
    assert.ok(status.files.some((f) => f.path === "tracked.txt" && f.status === "M"));
    assert.ok(status.files.some((f) => f.path === "untracked.txt" && f.status === "U"));

    const trackedDiff = await gitService.getDiff(repoDir, "tracked.txt");
    assert.equal(trackedDiff.status, "M");
    assert.ok(trackedDiff.lines.some((l) => l.kind === "hunk"));
    assert.ok(trackedDiff.lines.some((l) => l.kind === "del" && l.text === "line2"));
    assert.ok(trackedDiff.lines.some((l) => l.kind === "add" && l.text === "line2-edited"));
    assert.ok(trackedDiff.additions >= 2);
    assert.ok(trackedDiff.deletions >= 1);

    const untrackedDiff = await gitService.getDiff(repoDir, "untracked.txt");
    assert.equal(untrackedDiff.status, "U");
    assert.equal(untrackedDiff.additions, 2);
    assert.ok(untrackedDiff.lines.some((l) => l.kind === "hunk"));
    assert.ok(untrackedDiff.lines.some((l) => l.kind === "add" && l.text === "fresh1"));

    // Untracked discard requires untracked: true
    await assert.rejects(
      () => gitService.discardChange(repoDir, "untracked.txt"),
      (err: unknown) => err instanceof ServerApiError && err.code === "BAD_REQUEST",
    );

    const trackedBackup = await gitService.discardChange(repoDir, "tracked.txt");
    assert.equal(await fs.readFile(trackedPath, "utf8"), "line1\nline2\n");

    const undoTracked = await gitService.undoDiscard(repoDir, trackedBackup.backupId);
    assert.equal(undoTracked.restored, true);
    assert.equal(await fs.readFile(trackedPath, "utf8"), modifiedContent);

    const untrackedBackup = await gitService.discardChange(repoDir, "untracked.txt", true);
    assert.equal(fsSync.existsSync(untrackedPath), false);

    const undoUntracked = await gitService.undoDiscard(repoDir, untrackedBackup.backupId);
    assert.equal(undoUntracked.restored, true);
    assert.equal(await fs.readFile(untrackedPath, "utf8"), untrackedContent);
  });
});

it("失败的助手消息可见且不泄漏原始错误", async () => {
  const file = path.join(await makeTempDir("failure-"), "chat.jsonl");
  await fs.writeFile(
    file,
    JSON.stringify({
      type: "message",
      id: "a",
      message: {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "403 secret-value",
      },
    }) + "\n",
  );
  const { messages } = await readSessionHistory(file, "session");
  assert.match(JSON.stringify(messages), /模型权限/);
  assert.doesNotMatch(JSON.stringify(messages), /secret-value/);
});

it("refreshes message counts and searches assistant text without restarting", async () => {
  const dir = await makeTempDir("index-message-");
  const db = new SessionIndex(dir);
  try {
    const s = await db.createSessionDraft({ cwd: dir });
    await fs.appendFile(
      s.filePath,
      JSON.stringify({
        type: "message",
        id: "a",
        message: { role: "assistant", content: [{ type: "text", text: "Unique条目" }], model: "real" },
      }) + "\n",
    );
    assert.equal((await db.refreshSession(s.id))?.messageCount, 1);
    assert.equal(db.listSessions({ q: "unique条目" })[0].lastModel, "real");
  } finally {
    db.close();
  }
});

it("requires project trust and consumes resource confirmations exactly once", async () => {
  const { Resources } = await import("../src/server/resources.js");
  const root = await fs.realpath(await makeTempDir("resource-"));
  const cwd = path.join(root, "project");
  await fs.mkdir(cwd);
  const guard = new PathGuard();
  await guard.allowRoot(cwd);
  const r = new Resources(root, guard);
  const body = {
    action: "install",
    group: "mcp",
    name: "fixture",
    source: "https://example.invalid/mcp",
    cwd,
    tokenEnv: "QA_TOKEN",
  } as const;
  await assert.rejects(r.prepare(body), /trust/);
  await fs.writeFile(path.join(root, "trust.json"), JSON.stringify({ [cwd]: true }));
  const { ticket } = await r.prepare(body);
  await r.apply(ticket);
  await assert.rejects(r.apply(ticket));
  assert.equal((await r.list(cwd))[0]?.name, "fixture");
  assert.equal((await r.list()).length, 0);
  const file = await fs.readFile(path.join(cwd, ".pi/mcp.json"), "utf8");
  assert.ok(file.includes("Bearer ${QA_TOKEN}"));
});

it("schedules in Beijing time and claims one slot exactly once", async () => {
  const { computeNextRunAt } = await import("../src/server/session-index.js");
  const dir = await makeTempDir("scheduler-");
  const db = new SessionIndex(dir);
  const daily = {
    frequency: "daily" as const,
    timeOfDay: "09:00",
    enabled: true,
    weekday: null,
    intervalMinutes: null,
    runAt: null,
  };
  assert.equal(computeNextRunAt(daily, new Date("2026-12-27T00:00Z")), "2026-12-27T01:00:00.000Z");
  const [task] = db.createSchedule({
    ...daily,
    name: "test",
    prompt: "test",
    workspacePath: dir,
    frequency: "once",
    runAt: new Date(Date.now() - 1000).toISOString(),
  });
  assert.equal(task.writable, false);
  assert.equal(db.claim(task), task.runAt);
  assert.equal(db.claim(task), null);
  assert.equal(db.listSchedules()[0].enabled, false);
  db.close();
  const restored = new SessionIndex(dir);
  assert.equal(restored.listSchedules()[0].runs?.[0].status, "已中断");
  restored.close();
});

it("unregisters a workspace without touching its chat files", async () => {
  const dir = await makeTempDir("hide-");
  const db = new SessionIndex(dir);
  try {
    const session = await db.createSessionDraft({ cwd: dir });
    db.hideWorkspace(dir);
    assert.equal(db.listWorkspaces().length, 0);
    assert.equal(db.listSessions().length, 0);
    await fs.access(session.filePath);
    db.registerWorkspace(dir);
    assert.equal(db.listSessions()[0].id, session.id);
  } finally {
    db.close();
  }
});

it("normalizes GitHub and Git package URLs and rejects invalid inputs", async () => {
  const { normalizeGitInput } = await import("../src/server/resources.js");
  assert.deepEqual(normalizeGitInput("https://github.com/Katercong/pi-gemini-purge"), {
    repo: "github.com/Katercong/pi-gemini-purge",
    ref: "HEAD",
  });
  assert.deepEqual(normalizeGitInput("https://github.com/Katercong/pi-gemini-purge/"), {
    repo: "github.com/Katercong/pi-gemini-purge",
    ref: "HEAD",
  });
  assert.deepEqual(normalizeGitInput("https://github.com/Katercong/pi-gemini-purge.git"), {
    repo: "github.com/Katercong/pi-gemini-purge",
    ref: "HEAD",
  });
  assert.deepEqual(normalizeGitInput("https://github.com/Katercong/pi-gemini-purge/tree/main"), {
    repo: "github.com/Katercong/pi-gemini-purge",
    ref: "main",
  });
  const sha = "78258d7da18918e9f636a3ab988456db2b58cfe2";
  assert.deepEqual(
    normalizeGitInput(`https://github.com/Katercong/pi-gemini-purge/commit/${sha.toUpperCase()}`),
    { repo: "github.com/Katercong/pi-gemini-purge", ref: sha },
  );
  assert.deepEqual(normalizeGitInput(`git:github.com/Katercong/pi-gemini-purge@${sha}`), {
    repo: "github.com/Katercong/pi-gemini-purge",
    ref: sha,
  });
  assert.deepEqual(normalizeGitInput("github.com/Katercong/pi-gemini-purge@v1.0.0"), {
    repo: "github.com/Katercong/pi-gemini-purge",
    ref: "v1.0.0",
  });
  assert.equal(normalizeGitInput("https://github.com/owner/../repo"), null);
  assert.equal(normalizeGitInput("https://github.com/owner/repo@-bad"), null);
  assert.equal(normalizeGitInput("https://user:pass@github.com/owner/repo"), null);
  assert.equal(normalizeGitInput("not-a-git-url"), null);
  assert.equal(normalizeGitInput("npm:@scope/pkg@1.2.3"), null);
});

it("manages project trust state including parent inheritance and structured untrusted error", async () => {
  const { Resources } = await import("../src/server/resources.js");
  const root = await fs.realpath(await makeTempDir("trust-state-"));
  const parent = path.join(root, "parent");
  const child = path.join(parent, "child");
  await fs.mkdir(child, { recursive: true });
  const guard = new PathGuard();
  await guard.allowRoot(parent);
  await guard.allowRoot(child);
  const r = new Resources(root, guard);

  assert.deepEqual(await r.getTrust(child), {
    cwd: child,
    trusted: false,
    decision: null,
    inherited: false,
  });

  await assert.rejects(
    () =>
      r.prepare({
        action: "install",
        group: "mcp",
        name: "demo",
        source: "https://example.invalid/mcp",
        cwd: child,
      }),
    (err: unknown) =>
      err instanceof ServerApiError &&
      err.statusCode === 403 &&
      err.details?.reason === "untrusted" &&
      err.details?.cwd === child &&
      /trust/.test(err.message),
  );

  // Trust parent -> child inherits
  assert.deepEqual(await r.setTrust(parent, true), {
    cwd: parent,
    trusted: true,
    decision: true,
    inherited: false,
  });
  assert.deepEqual(await r.getTrust(child), {
    cwd: child,
    trusted: true,
    decision: true,
    inherited: true,
  });

  // Explicitly untrust child overrides parent
  assert.deepEqual(await r.setTrust(child, false), {
    cwd: child,
    trusted: false,
    decision: false,
    inherited: false,
  });

  // Clear child decision (null) falls back to parent inheritance
  assert.deepEqual(await r.setTrust(child, null), {
    cwd: child,
    trusted: true,
    decision: true,
    inherited: true,
  });

  const savedTrust = JSON.parse(await fs.readFile(path.join(root, "trust.json"), "utf8")) as Record<
    string,
    boolean
  >;
  assert.deepEqual(Object.keys(savedTrust), [parent]);

  // Symlink .pi rejected
  const symProject = path.join(root, "sym-project");
  const outsidePi = path.join(root, "outside-pi");
  await fs.mkdir(symProject);
  await fs.mkdir(outsidePi);
  await fs.symlink(outsidePi, path.join(symProject, ".pi"));
  await guard.allowRoot(symProject);
  await assert.rejects(() => r.setTrust(symProject, true), /符号链接/);
});

it("renames global git packages cleanly via webuiPackageNames and renames MCP servers", async () => {
  const { Resources } = await import("../src/server/resources.js");
  const root = await fs.realpath(await makeTempDir("rename-pkg-"));
  const guard = new PathGuard();
  const r = new Resources(root, guard);
  const pkgSrc = "git:github.com/Katercong/pi-gemini-purge@78258d7da18918e9f636a3ab988456db2b58cfe2";
  const settingsPath = path.join(root, "settings.json");
  await fs.writeFile(settingsPath, JSON.stringify({ packages: [pkgSrc] }, null, 2));

  const initial = await r.list();
  assert.equal(initial.length, 1);
  assert.equal(initial[0]!.name, pkgSrc);
  assert.equal(initial[0]!.source, pkgSrc);

  // Rename global package
  const renamePreview = await r.prepare({
    action: "rename",
    group: "ext",
    id: initial[0]!.id,
    name: "  pi-gemini-purge  ",
    source: "",
  });
  assert.equal(renamePreview.name, "pi-gemini-purge");
  assert.equal(renamePreview.source, pkgSrc);
  assert.equal(await r.apply(renamePreview.ticket), "名称已更新");

  const afterRename = await r.list();
  assert.equal(afterRename[0]!.name, "pi-gemini-purge");
  assert.equal(afterRename[0]!.source, pkgSrc);
  const rawSettings = JSON.parse(await fs.readFile(settingsPath, "utf8")) as Record<string, any>;
  // Package entry stays a plain string so pi doesn't treat it as filtered
  assert.equal(typeof rawSettings.packages[0], "string");
  assert.equal(rawSettings.packages[0], pkgSrc);
  assert.equal(rawSettings.webuiPackageNames[pkgSrc], "pi-gemini-purge");

  // Clear custom name back to default
  const clearPreview = await r.prepare({
    action: "rename",
    group: "ext",
    id: afterRename[0]!.id,
    name: "",
    source: "",
  });
  await r.apply(clearPreview.ticket);
  assert.equal((await r.list())[0]!.name, pkgSrc);
  const clearedSettings = JSON.parse(await fs.readFile(settingsPath, "utf8")) as Record<string, any>;
  assert.equal("webuiPackageNames" in clearedSettings, false);

  // MCP rename + preserve enabled + collision check
  const mcpPath = path.join(root, "mcp.json");
  await fs.writeFile(
    mcpPath,
    JSON.stringify(
      {
        mcpServers: {
          alpha: { url: "https://example.invalid/a", enabled: false },
          beta: { url: "https://example.invalid/b", enabled: true },
        },
      },
      null,
      2,
    ),
  );
  await assert.rejects(
    () => r.prepare({ action: "rename", group: "mcp", id: "mcp:alpha", name: "beta", source: "" }),
    /已存在/,
  );
  const mcpRename = await r.prepare({
    action: "rename",
    group: "mcp",
    id: "mcp:alpha",
    name: "alpha-renamed",
    source: "",
  });
  await r.apply(mcpRename.ticket);
  const mcpAfter = (await r.list()).find((item) => item.id === "mcp:alpha-renamed");
  assert.ok(mcpAfter);
  assert.equal(mcpAfter.enabled, false);
  assert.equal((await r.list()).some((item) => item.id === "mcp:alpha"), false);
});

describe("UploadsService", () => {
  function request(chunks: Iterable<Buffer>) {
    return Object.assign(Readable.from(chunks), { headers: {} }) as http.IncomingMessage;
  }

  it("sanitizes portable names and preserves UTF-8 extensions", () => {
    assert.equal(sanitizeUploadName("../a\\.- 报告\0?  二...csv"), "报告_ 二.csv");
    assert.equal(sanitizeUploadName(".."), "file");
    const long = sanitizeUploadName("数".repeat(100) + ".xlsx");
    assert.match(long, /^数+\.xlsx$/);
    assert.ok(Buffer.byteLength(long) <= 120);
  });

  it("stores, sorts, previews and removes session files", async () => {
    const service = new UploadsService(await makeTempDir("uploads-"));
    const save = (name: string, data: string) => service.saveUploadStream(request([Buffer.from(data)]), "s", name);
    assert.deepEqual(await service.listSessionUploads("s"), []);
    const text = await save("文档?.csv", "甲,乙");
    await fs.utimes(text.path, 1, 1);
    const image = await save("a.png", "png");
    await fs.utimes(image.path, 2, 2);
    const binary = await save("b.zip", "a\0b");
    assert.deepEqual((await service.listSessionUploads("s")).map(i => i.name), ["b.zip", "a.png", "文档_.csv"]);
    const preview = await service.previewUpload("s", text.id);
    assert.equal(preview.kind, "text");
    assert.equal(preview.content, "甲,乙");
    assert.equal(preview.rel, text.path);
    assert.equal((await service.previewUpload("s", image.id)).kind, "image");
    assert.equal((await service.previewUpload("s", binary.id)).kind, "binary");
    assert.equal(await service.deleteUpload("s", image.id), true);
    assert.equal(await service.deleteUpload("s", image.id), false);
    await service.deleteSessionUploads("s");
    assert.deepEqual(await service.listSessionUploads("s"), []);
  });

  it("cleans up oversized and interrupted streams", async () => {
    const service = new UploadsService(await makeTempDir("uploads-"));
    const chunks = Array(51).fill(Buffer.alloc(1024 * 1024));
    await assert.rejects(service.saveUploadStream(request(chunks), "s", "large"), { statusCode: 413 });
    function* interrupted() {
      yield Buffer.from("partial");
      throw new Error("interrupted");
    }
    await assert.rejects(service.saveUploadStream(request(interrupted()), "s", "partial"), /interrupted/);
    assert.deepEqual(await fs.readdir(path.join(service.uploadsRoot, "s")), []);
  });

  it("rejects traversal and symlinks at all upload levels", async () => {
    const base = await makeTempDir("uploads-");
    const service = new UploadsService(base);
    const denied = { statusCode: 403 };
    await assert.rejects(service.listSessionUploads(".."), denied);
    await assert.rejects(service.previewUpload("s", "..\\bad"), denied);
    await assert.rejects(service.deleteUpload("s", "../bad"), denied);
    const item = await service.saveUploadStream(request([]), "s", "empty");
    await fs.symlink(item.path, path.join(path.dirname(item.path), "link"));
    await assert.rejects(service.previewUpload("s", "link"), denied);
    await assert.rejects(service.deleteUpload("s", "link"), denied);
    assert.equal((await service.listSessionUploads("s")).length, 1);
    await fs.symlink(base, path.join(service.uploadsRoot, "alias"), "dir");
    await assert.rejects(service.deleteSessionUploads("alias"), denied);
    await fs.rename(service.uploadsRoot, path.join(base, "old"));
    await fs.symlink(base, service.uploadsRoot, "dir");
    await assert.rejects(service.saveUploadStream(request([]), "s", "bad"), denied);
  });
});
