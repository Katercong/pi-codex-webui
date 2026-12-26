import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { PiRpcClient, checkPiAvailability } from "../src/server/rpc-client.js";

describe("pi live RPC smoke", () => {
  it("performs real pi --mode rpc handshake and closes cleanly when pi CLI is available", async (t) => {
    const availability = await checkPiAvailability();
    if (!availability.piAvailable) {
      t.skip("pi CLI is not available; skipping live RPC smoke test");
      return;
    }

    t.diagnostic(`Detected pi CLI version: ${availability.piVersion ?? "unknown"}`);

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-webui-live-smoke-"));
    const client = new PiRpcClient({
      cwd: tempDir,
      noSession: true,
    });

    let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    const exitPromise = new Promise<void>((resolve) => {
      client.once("exit", (info: { code: number | null; signal: NodeJS.Signals | null }) => {
        exitInfo = info;
        resolve();
      });
    });

    try {
      client.start();
      assert.equal(client.isAlive(), true);

      const stateRes = await client.sendCommand("get_state", undefined, 15_000);
      assert.equal(stateRes.success, true);

      const levelsRes = await client.sendCommand(
        "get_available_thinking_levels",
        undefined,
        15_000,
      );
      assert.equal(levelsRes.success, true);

      await client.gracefulClose();
      await exitPromise;

      assert.equal(client.isAlive(), false);
      assert.ok(exitInfo !== null);
    } finally {
      if (client.isAlive()) {
        await client.gracefulClose().catch(() => undefined);
      }
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
