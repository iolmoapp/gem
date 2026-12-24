// Zero-dependency Agent Skills scanner & prompt formatter for Gem CLI (MIT)
// Copyright (c) 2026 Olmo Pallaroni

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative } from "node:path";

const MAX_SCAN_DEPTH = 3;
const SKIP_DIR_NAMES = new Set(["node_modules", ".git", ".hg", ".svn", "__pycache__"]);

function unquoteYaml(raw) {
  const t = String(raw || "").trim();
  if (
    (t.startsWith('"') && t.endsWith('"') && t.length >= 2) ||
    (t.startsWith("'") && t.endsWith("'") && t.length >= 2)
  ) {
    return t.slice(1, -1).trim();
  }
  return t;
}

export function parseSkillFrontmatter(markdown) {
  const match = String(markdown || "").match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return {};
  const yaml = match[1] || "";
  const lines = yaml.split(/\r?\n/);

  let name;
  let description;
  let disableModelInvocation = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const rawVal = kv[2].trim();

    if (key === "disable-model-invocation") {
      disableModelInvocation = rawVal.toLowerCase() === "true";
      continue;
    }
    if (key !== "name" && key !== "description") continue;

    if (rawVal === ">" || rawVal === "|-" || rawVal === "|" || rawVal === ">-") {
      const collected = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1].trim() === "")) {
        i += 1;
        const part = lines[i].trim();
        if (part) collected.push(part);
      }
      const joined = collected.join(" ").replace(/\s+/g, " ").trim();
      if (key === "name" && joined) name = joined;
      if (key === "description" && joined) description = joined;
    } else if (rawVal) {
      const cleaned = unquoteYaml(rawVal).replace(/\s+/g, " ").trim();
      if (key === "name" && cleaned) name = cleaned;
      if (key === "description" && cleaned) description = cleaned;
    }
  }

  return { name, description, disableModelInvocation };
}

function sanitizeSkillName(raw, fallback) {
  const cleaned = String(raw || "").trim().replace(/[\\/]/g, "-");
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  return cleaned;
}

function scanSkillsInRoot(rootDir, sourceLabel, byName, seenRealDirs) {
  if (!rootDir || !existsSync(rootDir)) return;

  const walk = (dir, depth, topPack) => {
    if (depth > MAX_SCAN_DEPTH) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || SKIP_DIR_NAMES.has(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      let isDir = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        try {
          isDir = statSync(fullPath).isDirectory();
        } catch {
          continue;
        }
      }
      if (!isDir) continue;

      const skillFile = join(fullPath, "SKILL.md");
      if (existsSync(skillFile)) {
        let realDir = fullPath;
        try {
          realDir = realpathSync(fullPath);
        } catch {
          // Keep fullPath if realpath fails.
        }
        if (seenRealDirs.has(realDir)) continue;
        seenRealDirs.add(realDir);

        let meta = {};
        try {
          meta = parseSkillFrontmatter(readFileSync(skillFile, "utf8"));
        } catch {
          // Index by directory name if unreadable.
        }

        const name = sanitizeSkillName(meta.name || entry.name, entry.name);
        if (byName.has(name)) continue;
        byName.set(name, {
          name,
          description: meta.description || "",
          disableModelInvocation: Boolean(meta.disableModelInvocation),
          pack: topPack || undefined,
          dirPath: fullPath,
          skillFile,
          relPath: relative(rootDir, fullPath).replace(/\\/g, "/"),
          source: sourceLabel,
          enabled: true,
        });
      } else {
        walk(fullPath, depth + 1, depth === 0 ? entry.name : topPack);
      }
    }
  };

  walk(rootDir, 0, "");
}

/**
 * Discovers skills across:
 * 1. Explicit GEM_SKILLS_DIR / SKILLSLY_SKILLS_DIR env override
 * 2. Project skills: <cwd>/.gem/skills and <cwd>/.agents/skills (highest precedence)
 * 3. User skills: ~/.gem/skills (or fallback to Antigravitly's SKILLsly dir, then ~/.agents/skills)
 */
export function loadGemSkills({
  gemHome = process.env.GEM_HOME?.trim() || join(homedir(), ".gem"),
  paseoHome = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo"),
  cwd = process.cwd(),
  disabledSkills = [],
  env = process.env,
} = {}) {
  const byName = new Map();
  const seenRealDirs = new Set();
  const sources = [];
  const disabledSet = new Set(Array.isArray(disabledSkills) ? disabledSkills : []);

  const envDir = env.GEM_SKILLS_DIR?.trim() || env.SKILLSLY_SKILLS_DIR?.trim() || "";
  if (envDir) {
    sources.push(envDir);
    scanSkillsInRoot(envDir, "env", byName, seenRealDirs);
  } else {
    if (cwd) {
      for (const [sub, label] of [
        [join(cwd, ".gem", "skills"), "project"],
        [join(cwd, ".agents", "skills"), "project"],
      ]) {
        if (existsSync(sub)) {
          sources.push(sub);
          scanSkillsInRoot(sub, label, byName, seenRealDirs);
        }
      }
    }

    const gemSkills = join(gemHome, "skills");
    const antigravitlySkills = join(paseoHome, "plugin-data", "antigravitly", "skills");
    const canonicalSkills = join(homedir(), ".agents", "skills");

    const userDir = existsSync(gemSkills)
      ? gemSkills
      : existsSync(antigravitlySkills)
        ? antigravitlySkills
        : existsSync(canonicalSkills)
          ? canonicalSkills
          : null;

    if (userDir) {
      sources.push(userDir);
      scanSkillsInRoot(userDir, basename(userDir) === "skills" ? "user" : userDir, byName, seenRealDirs);
    }
  }

  const list = [...byName.values()]
    .map((s) => ({ ...s, enabled: !disabledSet.has(s.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return {
    sources,
    skillsDir: join(gemHome, "skills"),
    skills: list,
  };
}

export function formatSkillsForPrompt(skills) {
  const active = (skills || []).filter((s) => s.enabled && !s.disableModelInvocation);
  if (active.length === 0) return "";
  const lines = active.map(
    (s) =>
      `- ${s.name} (${s.skillFile}): ${s.description || "Read SKILL.md for instructions."}`,
  );
  return [
    "<available_skills>",
    "If a skill matches the user's request, read its SKILL.md via read_file before proceeding:",
    ...lines,
    "</available_skills>",
  ].join("\n");
}

export function buildSkillInvocationPrompt(skill, userArgs = "") {
  let content = "";
  try {
    content = readFileSync(skill.skillFile, "utf8").trim();
  } catch (err) {
    throw new Error(`Could not read skill "${skill.name}" (${skill.skillFile}): ${err instanceof Error ? err.message : String(err)}`);
  }
  const trimmedArgs = String(userArgs || "").trim();
  const blocks = [
    `<skill name="${skill.name}" location="${skill.skillFile}">`,
    `References are relative to ${skill.dirPath}.`,
    "",
    content,
    "</skill>",
  ];
  if (trimmedArgs) {
    blocks.push("", trimmedArgs);
  }
  return blocks.join("\n");
}
