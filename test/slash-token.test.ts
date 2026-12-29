import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyAtomicTokenDelete,
  detectLeadingSlashCommand,
  extractKnownLeadingToken,
  insertSlashToken,
  reconcileSlashTokens,
} from "../src/web/components/composer/slashToken.js";

describe("slashToken", () => {
  it("inserts a protected command token without duplicating trailing space", () => {
    const first = insertSlashToken("/pl", 0, 3, "plan", []);
    assert.equal(first.text, "/plan ");
    assert.equal(first.caret, 6);
    assert.deepEqual(first.tokens, [{ start: 0, end: 5, name: "plan", raw: "/plan" }]);

    const second = insertSlashToken("/pl 重构登录", 0, 3, "plan", []);
    assert.equal(second.text, "/plan 重构登录");
    assert.equal(second.caret, 6);
    assert.deepEqual(second.tokens, [{ start: 0, end: 5, name: "plan", raw: "/plan" }]);
  });

  it("reconciles edits before, after, at boundary, and inside a token", () => {
    const base = insertSlashToken("/pl", 0, 3, "plan", []);

    // Edit strictly after token preserves protection
    const afterEdit = reconcileSlashTokens(base.text, "/plan 你好世界", base.tokens);
    assert.deepEqual(afterEdit, base.tokens);

    // Removing the trailing space and gluing text immediately degrades protection
    const glued = reconcileSlashTokens("/plan 你好", "/plan你好", base.tokens);
    assert.deepEqual(glued, []);

    // Edit inside token degrades immediately to plain text
    const interior = reconcileSlashTokens(base.text, "/pan ", base.tokens);
    assert.deepEqual(interior, []);

    // Edit strictly before token shifts range
    const shifted = reconcileSlashTokens(" " + base.text, "你好 " + base.text, [
      { start: 1, end: 6, name: "plan", raw: "/plan" },
    ]);
    assert.deepEqual(shifted, [{ start: 3, end: 8, name: "plan", raw: "/plan" }]);
  });

  it("deletes token atomically on tail Backspace or head Delete and returns null inside token", () => {
    const inserted = insertSlashToken("/gr", 0, 3, "grill-me", []);
    const withBody = "/grill-me 对齐需求";

    // Tail Backspace deletes entire token and single trailing space
    const bs = applyAtomicTokenDelete(withBody, 9, 9, "Backspace", inserted.tokens);
    assert.ok(bs);
    assert.equal(bs.text, "对齐需求");
    assert.equal(bs.caret, 0);
    assert.deepEqual(bs.tokens, []);

    // Head Delete deletes entire token and single trailing space
    const del = applyAtomicTokenDelete(withBody, 0, 0, "Delete", inserted.tokens);
    assert.ok(del);
    assert.equal(del.text, "对齐需求");
    assert.equal(del.caret, 0);
    assert.deepEqual(del.tokens, []);

    // Middle Backspace returns null (lets native edit run and degrade)
    assert.equal(applyAtomicTokenDelete(withBody, 5, 5, "Backspace", inserted.tokens), null);

    // Non-collapsed selection returns null
    assert.equal(applyAtomicTokenDelete(withBody, 7, 9, "Backspace", inserted.tokens), null);

    // Non-leading token surrounded by spaces collapses duplicate space
    const midTokens = [{ start: 3, end: 8, name: "plan", raw: "/plan" }];
    const midDel = applyAtomicTokenDelete("hi /plan world", 8, 8, "Backspace", midTokens);
    assert.ok(midDel);
    assert.equal(midDel.text, "hi world");
    assert.equal(midDel.caret, 3);
  });

  it("detects valid leading slash commands and ignores filesystem or API paths", () => {
    assert.deepEqual(detectLeadingSlashCommand("/plan 重构登录"), {
      prefix: "",
      command: "/plan",
      rest: " 重构登录",
    });
    assert.deepEqual(detectLeadingSlashCommand("  /skill:foo bar"), {
      prefix: "  ",
      command: "/skill:foo",
      rest: " bar",
    });
    assert.equal(detectLeadingSlashCommand("/Users/dev/app.ts 查看路径"), null);
    assert.equal(detectLeadingSlashCommand("/api/health"), null);
    assert.equal(detectLeadingSlashCommand("foo /plan"), null);
    assert.equal(detectLeadingSlashCommand("/123"), null);

    const known = new Set(["plan", "grill-me"]);
    assert.deepEqual(extractKnownLeadingToken("/plan 恢复内容", known), [
      { start: 0, end: 5, name: "plan", raw: "/plan" },
    ]);
    assert.deepEqual(extractKnownLeadingToken("/unknown 文本", known), []);
  });
});
