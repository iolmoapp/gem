// Gem — Zero-dependency native Chromium cookie extractor (MIT)
// Copyright (c) 2026 Olmo Pallaroni

import { execFile } from "node:child_process";
import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { access, copyFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const GEM_CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

const CORE_COOKIES = [
  "__Secure-1PSID",
  "__Secure-3PSID",
  "__Secure-1PSIDTS",
  "__Secure-1PSIDCC",
];

function getMacBrowserSpec(browser, home) {
  const appSupport = join(home, "Library", "Application Support");
  switch (browser) {
    case "chrome":
      return { userDataDir: join(appSupport, "Google", "Chrome"), keychainEntries: [["Chrome Safe Storage", "Chrome"]] };
    case "canary":
      return { userDataDir: join(appSupport, "Google", "Chrome Canary"), keychainEntries: [["Chrome Safe Storage", "Chrome"]] };
    case "chromium":
      return { userDataDir: join(appSupport, "Chromium"), keychainEntries: [["Chromium Safe Storage", "Chromium"]] };
    case "brave":
      return { userDataDir: join(appSupport, "BraveSoftware", "Brave-Browser"), keychainEntries: [["Brave Safe Storage", "Brave"]] };
    case "edge":
      return { userDataDir: join(appSupport, "Microsoft Edge"), keychainEntries: [["Microsoft Edge Safe Storage", "Microsoft Edge"]] };
    case "arc":
      return { userDataDir: join(appSupport, "Arc", "User Data"), keychainEntries: [["Arc Safe Storage", "Arc"]] };
    case "vivaldi":
      return { userDataDir: join(appSupport, "Vivaldi"), keychainEntries: [["Vivaldi Safe Storage", "Vivaldi"]] };
    case "opera":
      return { userDataDir: join(appSupport, "com.operasoftware.Opera"), keychainEntries: [["Opera Safe Storage", "Opera"]] };
    case "comet":
      return {
        userDataDir: join(appSupport, "Comet"),
        keychainEntries: [["Comet Safe Storage", "Comet"], ["Chrome Safe Storage", "Chrome"]],
      };
    default:
      return null;
  }
}

function getLinuxBrowserUserDataDir(browser, home) {
  const cfg = process.env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  switch (browser) {
    case "chrome": return join(cfg, "google-chrome");
    case "chromium": return join(cfg, "chromium");
    case "brave": return join(cfg, "BraveSoftware", "Brave-Browser");
    case "edge": return join(cfg, "microsoft-edge");
    case "vivaldi": return join(cfg, "vivaldi");
    case "opera": return join(cfg, "opera");
    default: return null;
  }
}

const derivedKeyCache = new Map();

async function getDerivedChromiumKeys(browser) {
  const cacheKey = `${process.platform}:${browser}`;
  const cached = derivedKeyCache.get(cacheKey);
  if (cached) return cached;

  if (process.platform === "darwin") {
    const spec = getMacBrowserSpec(browser, homedir());
    if (!spec) return {};
    for (const [service, account] of spec.keychainEntries) {
      try {
        const { stdout } = await execFileAsync(
          "/usr/bin/security",
          ["find-generic-password", "-w", "-s", service, "-a", account],
          { timeout: 10_000 },
        );
        const secret = stdout.trim();
        if (secret) {
          const v10 = pbkdf2Sync(Buffer.from(secret, "utf8"), Buffer.from("saltysalt", "utf8"), 1003, 16, "sha1");
          const keys = { v10 };
          derivedKeyCache.set(cacheKey, keys);
          return keys;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/user canceled|denied|not allowed|interaction is not allowed/i.test(msg)) {
          throw new Error(`macOS Keychain denied access to "${service}". Allow access or import cookies via cURL.`);
        }
      }
    }
    return {};
  }

  if (process.platform === "linux") {
    const v10 = pbkdf2Sync(Buffer.from("peanuts", "utf8"), Buffer.from("saltysalt", "utf8"), 1, 16, "sha1");
    const keys = { v10 };
    const appNames =
      browser === "brave" ? ["brave", "Brave"]
        : browser === "edge" ? ["microsoft-edge", "edge"]
          : browser === "chromium" ? ["chromium", "Chromium"]
            : ["chrome", "Chrome"];
    for (const app of appNames) {
      try {
        const { stdout } = await execFileAsync("secret-tool", ["lookup", "application", app], { timeout: 3000 });
        const secret = stdout.trim();
        if (secret) {
          keys.v11 = pbkdf2Sync(Buffer.from(secret, "utf8"), Buffer.from("saltysalt", "utf8"), 1, 16, "sha1");
          break;
        }
      } catch {
        // Fallback to peanuts v10 key.
      }
    }
    derivedKeyCache.set(cacheKey, keys);
    return keys;
  }

  return {};
}

export function decryptChromiumCookieValue(encryptedValue, hostKey, keys) {
  const buf = Buffer.isBuffer(encryptedValue) ? encryptedValue : Buffer.from(encryptedValue);
  if (buf.length < 4) return null;
  const prefix = buf.subarray(0, 3).toString("ascii");
  const key = prefix === "v11" ? keys.v11 ?? keys.v10 : prefix === "v10" ? keys.v10 : undefined;
  if (!key) return null;

  try {
    const iv = Buffer.alloc(16, 0x20);
    const decipher = createDecipheriv("aes-128-cbc", key, iv);
    const plain = Buffer.concat([decipher.update(buf.subarray(3)), decipher.final()]);
    let valueBuf = plain;
    if (plain.length > 32) {
      const expectedHash = createHash("sha256").update(hostKey, "utf8").digest();
      if (plain.subarray(0, 32).equals(expectedHash)) {
        valueBuf = plain.subarray(32);
      } else {
        const headNonAscii = plain.subarray(0, 32).some((b) => b < 0x20 || b > 0x7e);
        const tailAscii = plain.subarray(32).every((b) => b >= 0x20 && b <= 0x7e);
        if (headNonAscii && tailAscii) valueBuf = plain.subarray(32);
      }
    }
    const decoded = valueBuf.toString("utf8").trim();
    if (!decoded || /[\r\n\0]/.test(decoded)) return null;
    return decoded;
  } catch {
    return null;
  }
}

async function queryCookieRowsSqlite(dbPath) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    // Omit last_access_utc from SELECT: WebKit microsecond timestamps exceed Number.MAX_SAFE_INTEGER.
    return db.prepare(`
      SELECT host_key, name, value, encrypted_value
      FROM cookies
      WHERE host_key IN ('.google.com', 'google.com', 'gemini.google.com', '.gemini.google.com')
      ORDER BY
        CASE
          WHEN host_key = 'gemini.google.com' THEN 0
          WHEN host_key = '.gemini.google.com' THEN 1
          WHEN host_key = '.google.com' THEN 2
          ELSE 3
        END ASC,
        last_access_utc DESC
    `).all();
  } finally {
    db.close();
  }
}

export function parseCookieHeader(cookieHeader) {
  const jar = new Map();
  for (const part of String(cookieHeader || "").split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (name && val) jar.set(name, val);
  }
  return jar;
}

export function checkCookieHealth(cookieHeader) {
  const jar = parseCookieHeader(cookieHeader);
  const missingCore = CORE_COOKIES.filter((k) => !jar.has(k));
  const signingOk = Boolean(
    jar.get("SAPISID") || jar.get("__Secure-3PAPISID") || jar.get("__Secure-1PAPISID"),
  );
  return {
    totalKeys: jar.size,
    coreOk: missingCore.length === 0,
    missingCore,
    signingOk,
  };
}

/**
 * Accepts either a raw `Cookie:` header string or a full `Copy as cURL` command copied from
 * Chrome/Firefox/Safari DevTools and extracts the normalized cookie header string.
 */
export function extractCookieHeaderFromInput(rawInput) {
  const raw = String(rawInput || "").trim();
  if (!raw) return "";

  // Match `-H 'cookie: ...'`, `-H "Cookie: ..."`, or `-b '...'` / `--cookie '...'` from cURL.
  const curlHeader = /(?:-H|--header)\s+(['"])\s*cookie:\s*([\s\S]*?)\1/i.exec(raw);
  if (curlHeader?.[2]) {
    return curlHeader[2].replace(/\r?\n/g, " ").trim();
  }
  const curlCookieFlag = /(?:-b|--cookie)\s+(['"])([\s\S]*?)\1/i.exec(raw);
  if (curlCookieFlag?.[2]) {
    return curlCookieFlag[2].replace(/\r?\n/g, " ").trim();
  }
  return raw.replace(/^cookie:\s*/i, "").replace(/\r?\n/g, " ").trim();
}

const AUTO_DISCOVERY_BROWSERS = ["chrome", "arc", "brave", "edge", "chromium", "vivaldi", "canary", "opera", "comet"];

/**
 * Discovers installed Chromium browsers and profile directories on macOS and Linux for
 * zero-config standalone `gem login` (no Paseo or Antigravitly required).
 */
export async function discoverInstalledChromiumProfiles() {
  if (process.platform === "win32") return [];
  const home = homedir();
  const found = [];

  for (const browser of AUTO_DISCOVERY_BROWSERS) {
    const userDataDir =
      process.platform === "darwin"
        ? getMacBrowserSpec(browser, home)?.userDataDir ?? null
        : process.platform === "linux"
          ? getLinuxBrowserUserDataDir(browser, home)
          : null;
    if (!userDataDir || !existsSync(userDataDir)) continue;

    let profileNames = new Map();
    try {
      const localState = JSON.parse(await readFile(join(userDataDir, "Local State"), "utf8"));
      const cache = localState?.profile?.info_cache;
      if (cache && typeof cache === "object") {
        for (const [dir, meta] of Object.entries(cache)) {
          if (meta && typeof meta === "object") {
            profileNames.set(dir, String(meta.name || dir));
          }
        }
      }
    } catch {
      // Ignore unreadable Local State.
    }

    let entries = [];
    try {
      entries = await readdir(userDataDir, { withFileTypes: true });
    } catch {
      continue;
    }

    const dirs = entries
      .filter((e) => e.isDirectory() && (e.name === "Default" || /^Profile \d+$/.test(e.name) || profileNames.has(e.name)))
      .map((e) => e.name)
      .sort((a, b) => (a === "Default" ? -1 : b === "Default" ? 1 : a.localeCompare(b)));

    for (const profileDir of dirs) {
      const hasDb =
        existsSync(join(userDataDir, profileDir, "Cookies")) ||
        existsSync(join(userDataDir, profileDir, "Network", "Cookies"));
      if (!hasDb) continue;
      found.push({
        browser,
        profileDir,
        profileName: profileNames.get(profileDir) || profileDir,
      });
    }
  }
  return found;
}

export async function extractChromiumGoogleCookies(browser = "chrome", profileDir = "Default") {
  if (process.platform === "win32") {
    throw new Error(
      "Automatic Chromium cookie decryption is blocked on Windows (Chrome v127+ App-Bound Encryption). Import cookies via Copy as cURL instead.",
    );
  }

  const home = homedir();
  const userDataDir =
    process.platform === "darwin"
      ? getMacBrowserSpec(browser, home)?.userDataDir ?? null
      : process.platform === "linux"
        ? getLinuxBrowserUserDataDir(browser, home)
        : null;
  if (!userDataDir) {
    throw new Error(`Unsupported browser "${browser}" on ${process.platform}.`);
  }

  let dbPath = null;
  for (const candidate of [
    join(userDataDir, profileDir, "Cookies"),
    join(userDataDir, profileDir, "Network", "Cookies"),
  ]) {
    try {
      await access(candidate, constants.R_OK);
      dbPath = candidate;
      break;
    } catch {
      // Try next path.
    }
  }
  if (!dbPath) {
    throw new Error(`Could not locate Cookies DB for ${browser} profile "${profileDir}".`);
  }

  const keys = await getDerivedChromiumKeys(browser);
  if (!keys.v10 && !keys.v11) {
    throw new Error(`Could not unlock ${browser} Safe Storage key from OS keychain.`);
  }

  const tempDir = await mkdtemp(join(tmpdir(), "gem-cookies-"));
  try {
    const tempDb = join(tempDir, "Cookies");
    await copyFile(dbPath, tempDb);
    await copyFile(`${dbPath}-wal`, `${tempDb}-wal`).catch(() => {});
    await copyFile(`${dbPath}-shm`, `${tempDb}-shm`).catch(() => {});

    const rows = await queryCookieRowsSqlite(tempDb);
    const jar = new Map();
    for (const row of rows) {
      if (!row.name || jar.has(row.name)) continue;
      let val = typeof row.value === "string" && row.value.trim() ? row.value.trim() : "";
      if (!val && row.encrypted_value && row.encrypted_value.length > 0) {
        val = decryptChromiumCookieValue(row.encrypted_value, row.host_key, keys) ?? "";
      }
      if (val && !/[\r\n\0]/.test(val)) jar.set(row.name, val);
    }

    const cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    const health = checkCookieHealth(cookie);
    if (!cookie || !health.signingOk) {
      throw new Error(`No active Google session cookies found in ${browser} profile "${profileDir}".`);
    }
    return { cookie, health };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
