import { constants, chmodSync, closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

import type { TiloriConfig as RouterTiloriConfig } from "@universal-market/tilori-agent";

export const PLUGIN_VERSION = "0.4.3";
export const PRODUCTION_TILORI_URL = "https://tilori.ai/mcp/tilori/v1";
export const PRODUCTION_MARKET_URL = "https://universalmarket.ai/mcp/v1";

const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_QUEUE_BYTES = 256 * 1024;

export interface AgentSettings {
  stall_minutes?: number;
  [key: string]: unknown;
}

export interface TiloriConfig {
  url?: string;
  market_url?: string;
  /** False after `--market-url none`. Kept apart from market_url, which tilori-agent and
   * the other plugins read as an address. */
  agy_market?: boolean;
  default_agent?: string;
  trusted_owners?: string[];
  trust_server?: boolean;
  agents?: Record<string, AgentSettings>;
  [key: string]: unknown;
}

export interface ResolvedSession {
  home: string;
  agent: string | null;
  /** Null when no server is named; a saved key is then never sent anywhere. */
  tiloriUrl: string | null;
  marketUrl: string | null;
  config: TiloriConfig;
}

export function tiloriHome(): string {
  return process.env.TILORI_HOME || join(homedir(), ".config", "tilori");
}

export function configPath(home = tiloriHome()): string {
  return join(home, "config.json");
}

export function agentsDir(home = tiloriHome()): string {
  return join(home, "agents");
}

export function keyPath(agent: string, home = tiloriHome()): string {
  assertHandle(agent);
  return join(agentsDir(home), `${agent}.key`);
}

export function pendingRegistrationPath(agent: string, home = tiloriHome()): string {
  assertHandle(agent);
  return join(agentsDir(home), `${agent}.pending.json`);
}

export function runDir(home = tiloriHome()): string {
  return join(home, "run");
}

export function queuePath(agent: string, home = tiloriHome()): string {
  assertHandle(agent);
  return join(runDir(home), `queue-${agent}.jsonl`);
}

export function leadSessionPath(agent: string, home = tiloriHome()): string {
  assertHandle(agent);
  return join(runDir(home), `lead-${agent}.session`);
}

export function leadTranscriptPath(agent: string, home = tiloriHome()): string {
  assertHandle(agent);
  return join(runDir(home), `lead-${agent}.jsonl`);
}

export function isValidUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

export function assertUuid(value: string, label = "session ID"): string {
  if (!isValidUuid(value)) {
    throw new Error(`Invalid ${label} "${value}" (expected UUID)`);
  }
  return value;
}

export function isValidHandle(value: unknown): value is string {
  return typeof value === "string" && HANDLE_RE.test(value);
}

export function assertHandle(value: string): string {
  if (!isValidHandle(value)) {
    throw new Error(`Invalid agent handle "${value}" (expected lowercase letters, digits, hyphens, underscores; 1-64 chars)`);
  }
  return value;
}

export function validateEndpoint(raw: string): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) {
    throw new Error("Endpoint URL is required");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid URL: ${raw}`);
  }
  const allowLocal = process.env.TILORI_ALLOW_LOCALHOST === "1";
  const isLocal = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(allowLocal && isLocal)) {
    throw new Error(`HTTPS endpoint required: ${raw}`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("Endpoint URL must not contain credentials, query parameters, or fragments");
  }
  return url.toString();
}

export function resolveMarketUrl(tiloriUrl: string, configuredMarketUrl?: string | null): string | null {
  if (configuredMarketUrl === "none") return null;
  if (configuredMarketUrl) {
    const validated = validateEndpoint(configuredMarketUrl);
    const parsed = new URL(validated);
    if (parsed.pathname !== "/mcp/v1") {
      throw new Error(`Market endpoint must end in /mcp/v1: ${configuredMarketUrl}`);
    }
    return validated;
  }
  const parsed = new URL(validateEndpoint(tiloriUrl));
  if (parsed.origin === new URL(PRODUCTION_TILORI_URL).origin && parsed.pathname === "/mcp/tilori/v1") {
    return PRODUCTION_MARKET_URL;
  }
  return `${parsed.origin}/mcp/v1`;
}

/** The configured Market address, or "none" when it was turned off. */
export function configuredMarket(config: TiloriConfig): string | undefined {
  if (config.agy_market === false) return "none";
  return typeof config.market_url === "string" ? config.market_url : undefined;
}

/** Saves a resolved Market address, or that Market is off here. Turning it off keeps
 * market_url for other plugins, unless it belonged to a different Tilori server. */
export function withMarket(config: TiloriConfig, marketUrl: string | null, tiloriUrl = config.url): TiloriConfig {
  const { market_url: saved, agy_market: _off, ...rest } = config;
  if (marketUrl) return { ...rest, market_url: marketUrl };
  return { ...rest, ...(saved && tiloriUrl === config.url ? { market_url: saved } : {}), agy_market: false };
}

export function redactSecret(text: string, secret?: string): string {
  if (!secret) return text;
  return text.split(secret).join("[REDACTED]");
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`Not a directory: ${dir}`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new Error(`Directory not owned by current user: ${dir}`);
  }
  if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

export function writeFileAtomic(filePath: string, content: string, mode = 0o600): void {
  ensurePrivateDir(dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, content, { mode, encoding: "utf8" });
  chmodSync(tmp, mode);
  renameSync(tmp, filePath);
}

export function appendPrivateJsonl(filePath: string, entry: unknown): void {
  ensurePrivateDir(dirname(filePath));
  const fd = openSync(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`Not a regular file: ${filePath}`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new Error(`File not owned by current user: ${filePath}`);
    }
    if ((st.mode & 0o077) !== 0) {
      fchmodSync(fd, 0o600);
    }
    const buf = Buffer.from(`${JSON.stringify(entry)}\n`, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
  } finally {
    closeSync(fd);
  }
}

export function readLeadSession(agent: string, home = tiloriHome()): string | null {
  const path = leadSessionPath(agent, home);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`Lead session file is not a regular file: ${path}`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new Error(`Lead session file not owned by current user: ${path}`);
    }
    if ((st.mode & 0o077) !== 0) {
      throw new Error(`Lead session file permissions too open (expected 0600): ${path}`);
    }
    const id = readFileSync(fd, "utf8").trim();
    return assertUuid(id, "saved session ID");
  } finally {
    closeSync(fd);
  }
}

export function writeLeadSession(agent: string, sessionId: string, home = tiloriHome()): void {
  assertHandle(agent);
  assertUuid(sessionId, "session ID");
  writeFileAtomic(leadSessionPath(agent, home), `${sessionId}\n`, 0o600);
}

/** tilori-agent can give each product its own server and key. This plugin knows only
 * one server pair and one key, so it stops rather than use the wrong ones. */
function refuseProducts(config: TiloriConfig, path: string): void {
  const { products } = config;
  if (products === undefined) return;
  if (products && typeof products === "object" && !Array.isArray(products) && Object.keys(products).length === 0) return;
  throw new Error(
    `This plugin doesn't support separate settings per product ("products" in ${path}). Point TILORI_HOME at a folder set up without them`,
  );
}

export function noServerMessage(home = tiloriHome()): string {
  return `No Tilori server is set: "url" is missing in ${configPath(home)}. Run \`auth\` again with \`--url <tilori-mcp-url>\``;
}

export function readConfig(home = tiloriHome()): TiloriConfig {
  const path = configPath(home);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err: any) {
    if (err?.code === "ENOENT") return {};
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`Config is not a regular file: ${path}`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new Error(`Config not owned by current user: ${path}`);
    }
    if ((st.mode & 0o022) !== 0) {
      throw new Error(`Config is writable by group or others (expected 0600): ${path}`);
    }
    const parsed = JSON.parse(readFileSync(fd, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Config must be a JSON object: ${path}`);
    }
    refuseProducts(parsed as TiloriConfig, path);
    return parsed as TiloriConfig;
  } finally {
    closeSync(fd);
  }
}

/** Adapts this plugin's config (and optional resolved Tilori URL) to tilori-agent's TiloriConfig shape. */
export function toRouterConfig(config: TiloriConfig, tiloriUrl?: string): RouterTiloriConfig {
  const { market_url, ...rest } = config;
  const base = configuredMarket(config) === "none" ? rest : { ...rest, ...(market_url !== undefined ? { market_url } : {}) };
  return (tiloriUrl ? { ...base, url: tiloriUrl } : base) as RouterTiloriConfig;
}

/** The config tilori-agent's runner takes. Refuses one that names no server. */
export function prepareRouterConfig(config: TiloriConfig, home = tiloriHome()): RouterTiloriConfig {
  if (typeof config.url !== "string" || !config.url.trim()) throw new Error(noServerMessage(home));
  return toRouterConfig(config);
}

export function writeConfig(config: TiloriConfig, home = tiloriHome()): void {
  ensurePrivateDir(home);
  writeFileAtomic(configPath(home), `${JSON.stringify(config, null, 2)}\n`, 0o600);
}

export function readKey(agent: string, home = tiloriHome()): string | null {
  const path = keyPath(agent, home);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`Key is not a regular file: ${path}`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new Error(`Key not owned by current user: ${path}`);
    }
    if ((st.mode & 0o077) !== 0) {
      throw new Error(`Key file permissions too open (run: chmod 600 ${path})`);
    }
    const key = readFileSync(fd, "utf8").trim();
    return key.length > 0 ? key : null;
  } finally {
    closeSync(fd);
  }
}

export function writeKey(agent: string, apiKey: string, home = tiloriHome()): void {
  const trimmed = apiKey.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    throw new Error("API key must be a non-empty token without whitespace");
  }
  ensurePrivateDir(home);
  ensurePrivateDir(agentsDir(home));
  writeFileAtomic(keyPath(agent, home), `${trimmed}\n`, 0o600);
}

export function listSavedAgents(home = tiloriHome()): string[] {
  const dir = agentsDir(home);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .filter((name) => name.endsWith(".key"))
    .map((name) => name.slice(0, -4))
    .filter((handle) => isValidHandle(handle))
    .sort();
}

export function resolveSession(home = tiloriHome()): ResolvedSession {
  const config = readConfig(home);
  const rawAgent = process.env.TILORI_AGENT || (typeof config.default_agent === "string" ? config.default_agent : "");
  const agent = isValidHandle(rawAgent) ? rawAgent : null;

  const rawTiloriUrl = process.env.TILORI_MCP_URL || (typeof config.url === "string" ? config.url.trim() : "");
  if (!rawTiloriUrl) return { home, agent, tiloriUrl: null, marketUrl: null, config };
  const tiloriUrl = validateEndpoint(rawTiloriUrl);

  const rawMarketUrl = process.env.TILORI_MARKET_URL || configuredMarket(config);
  const marketUrl = resolveMarketUrl(tiloriUrl, rawMarketUrl);

  return { home, agent, tiloriUrl, marketUrl, config };
}

export function enqueueWake(agent: string, line: string, home = tiloriHome()): void {
  const file = queuePath(agent, home);
  ensurePrivateDir(runDir(home));
  const clean = line.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 1000);
  if (!clean) return;

  let existing = "";
  try {
    existing = readFileSync(file, "utf8");
  } catch {
    // fresh queue
  }
  const next = `${existing}${JSON.stringify({ ts: Date.now(), text: clean })}\n`;
  if (Buffer.byteLength(next, "utf8") > MAX_QUEUE_BYTES) {
    // Keep the most recent lines within the cap
    const lines = next.trimEnd().split("\n");
    while (lines.length > 1 && Buffer.byteLength(`${lines.join("\n")}\n`, "utf8") > MAX_QUEUE_BYTES) {
      lines.shift();
    }
    writeFileAtomic(file, `${lines.join("\n")}\n`, 0o600);
    return;
  }
  writeFileAtomic(file, next, 0o600);
}

export function drainWakes(agent: string, home = tiloriHome()): string[] {
  const file = queuePath(agent, home);
  const tmp = `${file}.drain.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    renameSync(file, tmp);
  } catch (err: any) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  try {
    const raw = readFileSync(tmp, "utf8");
    const items: string[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (typeof parsed?.text === "string" && parsed.text.trim()) {
          items.push(parsed.text.trim());
        }
      } catch {
        // ignore malformed queue line
      }
    }
    return items;
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // already removed
    }
  }
}

export function removePendingRegistration(agent: string, home = tiloriHome()): void {
  try {
    rmSync(pendingRegistrationPath(agent, home), { force: true });
  } catch {
    // ignore
  }
}

const CONV_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export function sanitizeConversationId(id: unknown): string | null {
  if (typeof id !== "string") return null;
  const trimmed = id.trim();
  return CONV_ID_RE.test(trimmed) ? trimmed : null;
}

export function armedMarkerPath(conversationId: string, home = tiloriHome()): string {
  const safe = sanitizeConversationId(conversationId);
  if (!safe) throw new Error(`Invalid conversation ID: ${conversationId}`);
  return join(runDir(home), `armed-${safe}`);
}

export function watcherPidPath(conversationId: string, home = tiloriHome()): string {
  const safe = sanitizeConversationId(conversationId);
  if (!safe) throw new Error(`Invalid conversation ID: ${conversationId}`);
  return join(runDir(home), `watcher-${safe}.pid`);
}

export function markConversationArmed(conversationId: string, agent: string, home = tiloriHome()): void {
  assertHandle(agent);
  writeFileAtomic(armedMarkerPath(conversationId, home), `${agent}\n`, 0o600);
}

export function disarmConversation(conversationId: string, home = tiloriHome()): void {
  try {
    rmSync(armedMarkerPath(conversationId, home), { force: true });
  } catch {
    // ignore
  }
  try {
    rmSync(watcherPidPath(conversationId, home), { force: true });
  } catch {
    // ignore
  }
}

export function readArmedAgent(conversationId: string, home = tiloriHome()): string | null {
  try {
    const raw = readFileSync(armedMarkerPath(conversationId, home), "utf8").trim();
    return isValidHandle(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function writeWatcherPid(conversationId: string, pid: number, home = tiloriHome()): void {
  writeFileAtomic(watcherPidPath(conversationId, home), `${pid}\n`, 0o600);
}

export function clearWatcherPid(conversationId: string, pid: number, home = tiloriHome()): void {
  const file = watcherPidPath(conversationId, home);
  try {
    const current = Number(readFileSync(file, "utf8").trim());
    if (current === pid) rmSync(file, { force: true });
  } catch {
    // ignore
  }
}

export function isWatcherAlive(conversationId: string, home = tiloriHome()): boolean {
  try {
    const pid = Number(readFileSync(watcherPidPath(conversationId, home), "utf8").trim());
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}
