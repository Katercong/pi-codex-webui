import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SwarmAgentExtensionSkip, SwarmDiscoveredExtension } from "../shared/swarm.js";
import { isWithinDirectory } from "./path-guard.js";
import { normalizeGitInput } from "./resources.js";

const EXTENSION_EXTS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);

function expandHome(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/")) return path.join(os.homedir(), input.slice(2));
  return input;
}

function hasUnsafePathSegment(name: string): boolean {
  return name.split("/").some((part) => !part || part === "." || part === "..");
}

function matchesPackageExtensionFilter(pkgRoot: string, relEntry: string, filters: string[]): boolean {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "");
  const target = norm(relEntry);
  const absTarget = path.resolve(pkgRoot, relEntry);
  const includes: string[] = [];
  const excludes: string[] = [];
  for (const raw of filters) {
    if (typeof raw !== "string") continue;
    const t = raw.trim();
    if (!t) continue;
    if (t.startsWith("!") || t.startsWith("-")) excludes.push(norm(t.slice(1).trim()));
    else includes.push(norm(t.startsWith("+") ? t.slice(1).trim() : t));
  }
  const matchRule = (rule: string) => {
    if (!rule) return false;
    if (rule === target) return true;
    const absRule = path.resolve(pkgRoot, rule);
    if (absRule === absTarget) return true;
    const prefix = rule.endsWith("/") ? rule : rule + "/";
    return target.startsWith(prefix);
  };
  if (includes.length > 0 && !includes.some(matchRule)) return false;
  if (excludes.some(matchRule)) return false;
  return true;
}

interface DiscoveredInternal extends SwarmDiscoveredExtension {
  aliases: Set<string>;
}

function pathsEqual(a: string, b: string): boolean {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function safeReadJson(file: string): Record<string, any> | null {
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function stableId(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function normalizeMatchToken(raw: string): string {
  return raw.trim().toLowerCase();
}

function stripPackageVersion(source: string): string | null {
  const s = source.trim();
  if (!s) return null;
  if (s.startsWith("git:")) {
    const git = normalizeGitInput(s);
    return git ? `git:${git.repo}` : null;
  }
  if (s.startsWith("npm:")) {
    const m = /^npm:((?:@[\w.-]+\/)?[\w.-]+)(?:@[^/\\]+)?$/.exec(s);
    return m ? `npm:${m[1]}` : null;
  }
  return null;
}

function isProjectTrustedSync(agentDir: string, cwd: string): boolean {
  const trust = safeReadJson(path.join(agentDir, "trust.json"));
  if (!trust) return false;
  const keys = Object.keys(trust);
  let cur = path.resolve(cwd);
  while (true) {
    for (const k of keys) {
      if (pathsEqual(k, cur)) {
        const val = trust[k];
        if (val === true) return true;
        if (val === false) return false;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

function safeRealpathWithin(baseDir: string, candidatePath: string): string | null {
  try {
    const baseReal = fs.realpathSync(baseDir);
    const candidateReal = fs.realpathSync(candidatePath);
    if (!isWithinDirectory(baseReal, candidateReal)) return null;
    return candidateReal;
  } catch {
    return null;
  }
}

function resolvePackageRootSync(
  folder: string,
  source: string,
  scope: "global" | "project",
  allowRoot: string,
): { root: string; allowRoot: string } | null {
  if (source.startsWith("git:")) {
    const git = normalizeGitInput(source);
    if (!git || hasUnsafePathSegment(git.repo)) return null;
    const base = path.join(folder, "git");
    const candidate = path.resolve(base, git.repo);
    if (!isWithinDirectory(base, candidate)) return null;
    const real = safeRealpathWithin(base, candidate);
    if (!real) return null;
    if (scope === "project" && !safeRealpathWithin(allowRoot, real)) return null;
    return { root: real, allowRoot: real };
  }
  if (source.startsWith("npm:")) {
    const m = /^npm:((?:@[\w.-]+\/)?[\w.-]+)(?:@[^/\\]+)?$/.exec(source);
    if (!m || hasUnsafePathSegment(m[1]!)) return null;
    const base = path.join(folder, "npm", "node_modules");
    const candidate = path.resolve(base, m[1]!);
    if (!isWithinDirectory(base, candidate)) return null;
    const real = safeRealpathWithin(base, candidate);
    if (!real) return null;
    if (scope === "project" && !safeRealpathWithin(allowRoot, real)) return null;
    return { root: real, allowRoot: real };
  }
  // Local path configured in settings.json packages
  try {
    const trimmed = source.trim();
    if (!trimmed || trimmed.includes("\0")) return null;
    if (scope === "project" && (trimmed === "~" || trimmed.startsWith("~/"))) return null;
    const expanded = scope === "global" ? expandHome(trimmed) : trimmed;
    const candidate = path.resolve(folder, expanded);
    const lstat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (!lstat || lstat.isSymbolicLink()) return null;
    if (scope === "project") {
      const real = safeRealpathWithin(allowRoot, candidate);
      return real ? { root: real, allowRoot: real } : null;
    }
    const real = fs.realpathSync(candidate);
    return { root: real, allowRoot: real };
  } catch {
    return null;
  }
}

function collectPackageEntryFiles(
  pkgRoot: string,
  extensionFilters?: string[],
): {
  packageName?: string;
  entries: string[];
} {
  const pkgJson = safeReadJson(path.join(pkgRoot, "package.json"));
  const packageName =
    typeof pkgJson?.name === "string" && pkgJson.name.trim() ? pkgJson.name.trim() : undefined;
  const rawEntries: string[] = [];

  const piField = pkgJson?.pi;
  if (piField && typeof piField === "object" && !Array.isArray(piField)) {
    if (Array.isArray(piField.extensions)) {
      for (const rel of piField.extensions) {
        if (typeof rel === "string" && rel.trim()) rawEntries.push(rel.trim());
      }
    }
  }
  if (rawEntries.length === 0) {
    for (const fallback of ["index.ts", "index.js", "index.mjs"]) {
      const candidate = path.join(pkgRoot, fallback);
      if (fs.lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) {
        rawEntries.push(fallback);
        break;
      }
    }
  }

  const resolved: string[] = [];
  for (const rel of rawEntries) {
    if (path.isAbsolute(rel) || rel.includes("\0")) continue;
    if (extensionFilters && extensionFilters.length > 0 && !matchesPackageExtensionFilter(pkgRoot, rel, extensionFilters)) {
      continue;
    }
    const candidate = path.resolve(pkgRoot, rel);
    const real = safeRealpathWithin(pkgRoot, candidate);
    if (!real) continue;
    const st = fs.statSync(real, { throwIfNoEntry: false });
    if (st?.isFile()) resolved.push(real);
  }
  return { packageName, entries: resolved };
}

function collectDirExtensionEntries(extDir: string, allowRoot: string): Array<{
  entryPath: string;
  name: string;
  packageName?: string;
  aliases: string[];
}> {
  const stat = fs.lstatSync(extDir, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return [];
  const results: Array<{ entryPath: string; name: string; packageName?: string; aliases: string[] }> = [];
  let children: fs.Dirent[];
  try {
    children = fs.readdirSync(extDir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(extDir, child.name);
    const lstat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!lstat || lstat.isSymbolicLink()) continue;
    if (lstat.isFile() && EXTENSION_EXTS.has(path.extname(child.name).toLowerCase())) {
      const real = safeRealpathWithin(allowRoot, full);
      if (!real) continue;
      const stem = path.basename(child.name, path.extname(child.name));
      results.push({
        entryPath: real,
        name: stem,
        aliases: [stem, child.name, real],
      });
    } else if (lstat.isDirectory()) {
      const realDir = safeRealpathWithin(allowRoot, full);
      if (!realDir) continue;
      const { packageName, entries } = collectPackageEntryFiles(realDir);
      for (const entry of entries) {
        results.push({
          entryPath: entry,
          name: packageName || child.name,
          packageName,
          aliases: [child.name, ...(packageName ? [packageName] : []), realDir, entry],
        });
      }
    }
  }
  return results;
}

function discoverScopeExtensions(
  folder: string,
  scope: "global" | "project",
  trusted: boolean,
  allowRoot: string,
): DiscoveredInternal[] {
  const folderStat = fs.lstatSync(folder, { throwIfNoEntry: false });
  if (!folderStat || folderStat.isSymbolicLink() || !folderStat.isDirectory()) return [];

  const settings = safeReadJson(path.join(folder, "settings.json")) ?? {};
  const customNames: Record<string, string> =
    settings.webuiPackageNames &&
    typeof settings.webuiPackageNames === "object" &&
    !Array.isArray(settings.webuiPackageNames)
      ? settings.webuiPackageNames
      : {};

  const discovered: DiscoveredInternal[] = [];
  const seenEntry = new Set<string>();

  const pushItem = (item: Omit<DiscoveredInternal, "id" | "aliases"> & { aliasList: string[] }) => {
    if (seenEntry.has(item.entryPath)) return;
    seenEntry.add(item.entryPath);
    const aliases = new Set<string>();
    const { aliasList, ...publicFields } = item;
    for (const a of aliasList) {
      if (a && a.trim()) aliases.add(normalizeMatchToken(a));
    }
    discovered.push({
      ...publicFields,
      id: stableId(`${scope}:${item.entryPath}`),
      aliases,
    });
  };

  // 1. settings.json -> packages
  if (Array.isArray(settings.packages)) {
    for (const rawPkg of settings.packages) {
      if (!rawPkg) continue;
      const isObj = typeof rawPkg === "object" && !Array.isArray(rawPkg);
      const source = typeof rawPkg === "string" ? rawPkg : typeof rawPkg.source === "string" ? rawPkg.source : "";
      if (!source.trim()) continue;
      if (isObj && rawPkg.webuiGroup === "skill") continue;
      const disabledByWebui = isObj && Boolean(rawPkg.webuiDisabled);
      const disabledByEmptyArray =
        isObj && Array.isArray(rawPkg.extensions) && rawPkg.extensions.length === 0 && !disabledByWebui;
      const enabled = !disabledByWebui && !disabledByEmptyArray;

      const resolved = resolvePackageRootSync(folder, source, scope, allowRoot);
      if (!resolved) continue;
      const extFilters =
        isObj && Array.isArray(rawPkg.extensions)
          ? rawPkg.extensions.filter((v: unknown): v is string => typeof v === "string")
          : undefined;
      const { packageName, entries } = collectPackageEntryFiles(resolved.root, enabled ? extFilters : undefined);
      const unpinned = stripPackageVersion(source);
      const custom = Object.hasOwn(customNames, source) ? customNames[source] : undefined;
      const displayName =
        (typeof custom === "string" && custom.trim()) ||
        packageName ||
        path.basename(resolved.root);
      const matchKey = packageName || unpinned || source;

      for (const entry of entries) {
        const aliasList = [
          source,
          ...(unpinned ? [unpinned] : []),
          ...(packageName ? [packageName] : []),
          ...(typeof custom === "string" && custom.trim() ? [custom.trim()] : []),
          path.basename(resolved.root),
          resolved.root,
          entry,
        ];
        pushItem({
          name: displayName,
          matchKey,
          ...(packageName ? { packageName } : {}),
          source,
          entryPath: entry,
          scope,
          enabled,
          trusted,
          aliasList,
        });
      }
    }
  }

  // 2. settings.json -> extensions (explicit local entries + collect !/- exclusion rules)
  const excludedTokens = new Set<string>();
  const excludedPaths = new Set<string>();
  if (Array.isArray(settings.extensions)) {
    for (const rawExt of settings.extensions) {
      if (typeof rawExt !== "string") continue;
      const trimmed = rawExt.trim();
      if (!trimmed || trimmed.startsWith("builtin:")) continue;
      if (trimmed.startsWith("!") || trimmed.startsWith("-")) {
        const rule = trimmed.slice(1).trim();
        if (!rule || rule.includes("\0")) continue;
        const expandedRule = scope === "global" ? expandHome(rule) : rule;
        const absRule = path.resolve(folder, expandedRule);
        excludedPaths.add(absRule);
        try {
          excludedPaths.add(fs.realpathSync(absRule));
        } catch {
          // Rule may point to a stem or non-existent file; fall back to token matching.
        }
        excludedTokens.add(normalizeMatchToken(rule));
        excludedTokens.add(normalizeMatchToken(path.basename(rule)));
        const stem = path.basename(rule, path.extname(rule));
        if (stem) excludedTokens.add(normalizeMatchToken(stem));
        continue;
      }
      const cleanPath = trimmed.startsWith("+") ? trimmed.slice(1).trim() : trimmed;
      if (!cleanPath || cleanPath.includes("\0")) continue;
      if (scope === "project" && (cleanPath === "~" || cleanPath.startsWith("~/"))) continue;
      const expandedExtPath = scope === "global" ? expandHome(cleanPath) : cleanPath;
      const candidate = path.resolve(folder, expandedExtPath);
      const lstat = fs.lstatSync(candidate, { throwIfNoEntry: false });
      if (!lstat || lstat.isSymbolicLink()) continue;
      const real = safeRealpathWithin(allowRoot, candidate);
      if (!real) continue;
      if (lstat.isFile()) {
        const stem = path.basename(real, path.extname(real));
        pushItem({
          name: stem,
          matchKey: real,
          source: cleanPath,
          entryPath: real,
          scope,
          enabled: true,
          trusted,
          aliasList: [stem, path.basename(real), cleanPath, real],
        });
      } else if (lstat.isDirectory()) {
        const { packageName, entries } = collectPackageEntryFiles(real);
        for (const entry of entries) {
          const dirName = path.basename(real);
          pushItem({
            name: packageName || dirName,
            matchKey: packageName || real,
            ...(packageName ? { packageName } : {}),
            source: cleanPath,
            entryPath: entry,
            scope,
            enabled: true,
            trusted,
            aliasList: [dirName, ...(packageName ? [packageName] : []), cleanPath, real, entry],
          });
        }
      }
    }
  }

  // 3. <folder>/extensions/ auto-discovered directory (honoring !/- exclusion rules)
  const extDir = path.join(folder, "extensions");
  for (const item of collectDirExtensionEntries(extDir, allowRoot)) {
    const isExcluded =
      excludedPaths.has(item.entryPath) ||
      excludedTokens.has(normalizeMatchToken(item.name)) ||
      excludedTokens.has(normalizeMatchToken(path.basename(item.entryPath))) ||
      excludedTokens.has(normalizeMatchToken(path.basename(item.entryPath, path.extname(item.entryPath)))) ||
      item.aliases.some((a) => excludedTokens.has(normalizeMatchToken(a)));
    pushItem({
      name: item.name,
      matchKey: item.packageName || item.name,
      ...(item.packageName ? { packageName: item.packageName } : {}),
      source: item.entryPath,
      entryPath: item.entryPath,
      scope,
      enabled: !isExcluded,
      trusted,
      aliasList: item.aliases,
    });
  }

  return discovered;
}

function discoverAllInternal(agentDir: string, cwd?: string): DiscoveredInternal[] {
  const globalRoot = path.resolve(agentDir);
  const all = discoverScopeExtensions(globalRoot, "global", true, globalRoot);
  if (cwd && cwd.trim()) {
    const projectRoot = path.resolve(cwd);
    const trusted = isProjectTrustedSync(globalRoot, projectRoot);
    const projectFolder = path.join(projectRoot, ".pi");
    const projectItems = discoverScopeExtensions(projectFolder, "project", trusted, projectRoot);
    const seen = new Set(all.map((i) => i.entryPath));
    for (const item of projectItems) {
      if (!seen.has(item.entryPath)) {
        seen.add(item.entryPath);
        all.push(item);
      }
    }
  }
  return all;
}

export function listSwarmAvailableExtensions(agentDir: string, cwd?: string): SwarmDiscoveredExtension[] {
  return discoverAllInternal(agentDir, cwd).map(({ aliases: _aliases, ...pub }) => pub);
}

export interface ResolvedSwarmExtensions {
  entryPaths: string[];
  loadedNames: string[];
  skipped: SwarmAgentExtensionSkip[];
}

export function resolveSwarmAllowedExtensions(
  agentDir: string,
  allowedExtensions: readonly string[],
  cwd?: string,
): ResolvedSwarmExtensions {
  const entryPaths: string[] = [];
  const loadedNames: string[] = [];
  const skipped: SwarmAgentExtensionSkip[] = [];
  if (!allowedExtensions.length) return { entryPaths, loadedNames, skipped };

  const candidates = discoverAllInternal(agentDir, cwd);
  const seenPaths = new Set<string>();
  const globalRoot = path.resolve(agentDir);
  const projectRoot = cwd && cwd.trim() ? path.resolve(cwd) : null;
  const projectTrusted = projectRoot ? isProjectTrustedSync(globalRoot, projectRoot) : false;

  for (const rawEntry of allowedExtensions) {
    const entry = rawEntry.trim();
    if (!entry) continue;

    // Optional explicit scope prefix ("global:..." or "project:...") for disambiguation
    let explicitScope: "global" | "project" | null = null;
    let query = entry;
    const scopePrefix = /^(global|project):(.+)$/i.exec(entry);
    if (scopePrefix) {
      explicitScope = scopePrefix[1]!.toLowerCase() as "global" | "project";
      query = scopePrefix[2]!.trim();
    }

    const token = normalizeMatchToken(query);
    const unpinnedToken = stripPackageVersion(query);
    const normalizedUnpinned = unpinnedToken ? normalizeMatchToken(unpinnedToken) : null;

    let matched = candidates.filter(
      (c) =>
        (!explicitScope || c.scope === explicitScope) &&
        (c.aliases.has(token) || (normalizedUnpinned !== null && c.aliases.has(normalizedUnpinned))),
    );

    // Prevent cross-scope mis-authorization: when an unqualified name matches both global and
    // project extensions, only authorize the global copy (never silently run a same-named project copy).
    if (!explicitScope && matched.some((m) => m.scope === "global") && matched.some((m) => m.scope === "project")) {
      matched = matched.filter((m) => m.scope === "global");
    }

    if (matched.length > 0) {
      const enabledMatches = matched.filter(
        (item) => (item.scope !== "project" || item.trusted) && item.enabled,
      );
      if (enabledMatches.length === 0) {
        const hasUntrusted = matched.some((m) => m.scope === "project" && !m.trusted);
        const hasDisabled = matched.some((m) => !m.enabled);
        skipped.push({
          entry,
          reason: hasUntrusted ? "项目尚未信任" : hasDisabled ? "扩展已停用" : "不可用",
        });
        continue;
      }
      // If multiple distinct package roots/files share the same alias within one scope, require disambiguation.
      const distinctPackages = new Set(enabledMatches.map((m) => `${m.scope}:${m.source ?? m.entryPath}`));
      if (distinctPackages.size > 1) {
        skipped.push({ entry, reason: "存在同名扩展冲突，请指定作用域或完整路径" });
        continue;
      }
      for (const item of enabledMatches) {
        if (!seenPaths.has(item.entryPath)) {
          seenPaths.add(item.entryPath);
          entryPaths.push(item.entryPath);
          loadedNames.push(item.packageName || item.name);
        }
      }
      continue;
    }

    // Direct explicit absolute path fallback: only allow regular files/dirs strictly within
    // global agentDir or trusted project cwd (no symlinks / traversal escape).
    if (path.isAbsolute(entry) && !entry.includes("\0")) {
      const lstat = fs.lstatSync(entry, { throwIfNoEntry: false });
      if (!lstat) {
        skipped.push({ entry, reason: "路径不存在" });
        continue;
      }
      if (lstat.isSymbolicLink()) {
        skipped.push({ entry, reason: "禁止通过符号链接加载扩展" });
        continue;
      }
      const inGlobal = safeRealpathWithin(globalRoot, entry);
      const inProject = projectRoot ? safeRealpathWithin(projectRoot, entry) : null;
      const real = inGlobal || (projectTrusted ? inProject : null);
      if (!real) {
        skipped.push({
          entry,
          reason: inProject && !projectTrusted ? "项目尚未信任" : "路径超出允许目录范围",
        });
        continue;
      }
      if (lstat.isFile()) {
        if (!EXTENSION_EXTS.has(path.extname(real).toLowerCase())) {
          skipped.push({ entry, reason: "不支持的扩展文件类型" });
          continue;
        }
        if (!seenPaths.has(real)) {
          seenPaths.add(real);
          entryPaths.push(real);
          loadedNames.push(path.basename(real, path.extname(real)));
        }
        continue;
      }
      if (lstat.isDirectory()) {
        const { packageName, entries } = collectPackageEntryFiles(real);
        if (entries.length === 0) {
          skipped.push({ entry, reason: "目录缺少扩展入口文件" });
          continue;
        }
        for (const e of entries) {
          if (!seenPaths.has(e)) {
            seenPaths.add(e);
            entryPaths.push(e);
            loadedNames.push(packageName || path.basename(real));
          }
        }
        continue;
      }
    }

    skipped.push({ entry, reason: "未找到已安装的匹配扩展" });
  }

  return { entryPaths, loadedNames, skipped };
}
