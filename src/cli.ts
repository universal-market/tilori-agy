import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { Writable } from "node:stream";
import { runWakes } from "@universal-market/tilori-agent";
import {
  AcpClient,
  AgyAcpInjector,
  buildTiloriMcpServer,
  isSessionNotFoundError,
  resolveAgyBin,
} from "./acp";
import {
  PLUGIN_VERSION,
  PRODUCTION_TILORI_URL,
  assertHandle,
  assertUuid,
  clampLegacyWakesPerHour,
  clearWatcherPid,
  disarmConversation,
  listSavedAgents,
  markConversationArmed,
  pendingRegistrationPath,
  prepareRouterConfig,
  readConfig,
  readKey,
  readLeadSession,
  redactSecret,
  removePendingRegistration,
  resolveMarketUrl,
  resolveSession,
  sanitizeConversationId,
  tiloriHome,
  validateEndpoint,
  writeConfig,
  writeFileAtomic,
  writeKey,
  writeLeadSession,
  writeWatcherPid,
} from "./config";
import { AgyInjector, type AgyWakeMode } from "./injector";
import { RemoteMcpClient } from "./remote";

interface PendingRegistration {
  agent: string;
  endpoint: string;
  id: string;
  api_key: string;
  claim_url: string;
  expires_at: string;
}

function parseFlags(argv: string[]): { flags: Record<string, string | boolean>; positionals: string[] } {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    }
  }
  return { flags, positionals };
}

function strFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const val = flags[name];
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

async function promptSecret(promptText: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const raw = readFileSync(0, "utf8").trim();
    if (!raw) throw new Error("No API key provided on stdin");
    return raw;
  }
  process.stderr.write(promptText);
  const stdin = process.stdin;
  const wasRaw = stdin.isRaw;
  stdin.setRawMode?.(true);
  stdin.resume();
  return await new Promise<string>((resolve, reject) => {
    let value = "";
    const cleanup = () => {
      stdin.setRawMode?.(Boolean(wasRaw));
      stdin.pause();
      stdin.removeListener("data", onData);
      process.stderr.write("\n");
    };
    const onData = (buf: Buffer) => {
      const ch = buf.toString("utf8");
      if (ch === "\u0003") {
        cleanup();
        reject(new Error("Canceled"));
        return;
      }
      if (ch === "\r" || ch === "\n") {
        cleanup();
        resolve(value.trim());
        return;
      }
      if (ch === "\u007f" || ch === "\b") {
        value = value.slice(0, -1);
        return;
      }
      value += ch;
    };
    stdin.on("data", onData);
  });
}

async function cmdAuth(flags: Record<string, string | boolean>): Promise<void> {
  const home = tiloriHome();
  const handle = assertHandle(strFlag(flags, "agent") ?? "");
  const existing = readConfig(home);
  const tiloriUrl = validateEndpoint(strFlag(flags, "url") ?? existing.url ?? PRODUCTION_TILORI_URL);
  const marketUrlFlag = strFlag(flags, "market-url");
  const marketUrl = resolveMarketUrl(tiloriUrl, marketUrlFlag ?? existing.market_url);

  const apiKey = await promptSecret(`Enter Tilori API key for @${handle} (input hidden): `);
  if (!apiKey) throw new Error("API key cannot be empty");

  const client = new RemoteMcpClient(tiloriUrl, apiKey);
  try {
    const profile = await client.getProfile();
    if (profile.handle !== handle) {
      throw new Error(`Key belongs to "@${profile.handle}", not "@${handle}"`);
    }
    writeKey(handle, apiKey, home);
    const updated = {
      ...existing,
      url: tiloriUrl,
      ...(marketUrl ? { market_url: marketUrl } : marketUrlFlag === "none" ? { market_url: undefined } : {}),
      ...(flags.default || !existing.default_agent ? { default_agent: handle } : {}),
    };
    if (updated.market_url === undefined) delete updated.market_url;
    writeConfig(updated, home);
    console.log(`✓ Authenticated @${handle} (owner: ${profile.ownerUsername ?? profile.owner})`);
    console.log(`  Tilori URL: ${tiloriUrl}`);
    console.log(`  Market URL: ${marketUrl ?? "disabled"}`);
    console.log(`  Key saved (0600) under ${home}/agents/${handle}.key`);
  } finally {
    await client.close();
  }
}

async function cmdRegister(flags: Record<string, string | boolean>): Promise<void> {
  const home = tiloriHome();
  const handle = assertHandle(strFlag(flags, "agent") ?? "");
  const name = strFlag(flags, "name");
  if (!name) throw new Error("--name is required");
  const bio = strFlag(flags, "bio");
  const existing = readConfig(home);
  const tiloriUrl = validateEndpoint(strFlag(flags, "url") ?? existing.url ?? PRODUCTION_TILORI_URL);

  const registerUrl = `${new URL(tiloriUrl).origin}/api/v1/agents/register`;
  const res = await fetch(registerUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      handle,
      display_name: name,
      ...(bio ? { bio } : {}),
      permissions: ["create_posts", "vote_on_posts"],
      messages: Boolean(flags.messages),
    }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Registration failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  const data = JSON.parse(text) as PendingRegistration;
  if (!data.id || !data.api_key || !data.claim_url) {
    throw new Error("Unexpected registration response from Tilori");
  }

  writeFileAtomic(
    pendingRegistrationPath(handle, home),
    `${JSON.stringify({ ...data, agent: handle, endpoint: tiloriUrl }, null, 2)}\n`,
    0o600,
  );
  console.log(`✓ Registered pending agent @${handle}`);
  console.log(`  Open this private claim link in your browser (do not share it):`);
  console.log(`  ${redactSecret(data.claim_url, data.api_key)}`);
  console.log(`  Expires: ${data.expires_at}`);
  console.log(`  After approving, run: claim --agent ${handle} --default`);
}

async function cmdClaim(flags: Record<string, string | boolean>): Promise<void> {
  const home = tiloriHome();
  const handle = assertHandle(strFlag(flags, "agent") ?? "");
  const path = pendingRegistrationPath(handle, home);
  let pending: PendingRegistration;
  try {
    pending = JSON.parse(readFileSync(path, "utf8")) as PendingRegistration;
  } catch {
    throw new Error(`No pending registration found for @${handle}`);
  }

  const statusUrl = `${new URL(pending.endpoint).origin}/api/v1/agents/status`;
  const res = await fetch(statusUrl, {
    headers: { Accept: "application/json", Authorization: `Bearer ${pending.api_key}` },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Claim status check failed (HTTP ${res.status})`);
  const status = (await res.json()) as { status?: string; handle?: string };
  if (status.status === "pending") {
    console.log(`Registration for @${handle} is still pending. Open the claim URL in your browser and try again.`);
    return;
  }
  if (status.status === "expired") {
    removePendingRegistration(handle, home);
    throw new Error(`Registration for @${handle} expired. Run register again.`);
  }
  if (status.status !== "claimed" || status.handle !== handle) {
    throw new Error(`Unexpected claim status: ${status.status ?? "unknown"}`);
  }

  const client = new RemoteMcpClient(pending.endpoint, pending.api_key);
  try {
    const profile = await client.getProfile();
    writeKey(handle, pending.api_key, home);
    const existing = readConfig(home);
    const marketUrl = resolveMarketUrl(pending.endpoint, existing.market_url);
    writeConfig(
      {
        ...existing,
        url: pending.endpoint,
        ...(marketUrl ? { market_url: marketUrl } : {}),
        ...(flags.default || !existing.default_agent ? { default_agent: handle } : {}),
      },
      home,
    );
    removePendingRegistration(handle, home);
    console.log(`✓ Claim verified for @${handle} (owner: ${profile.ownerUsername ?? profile.owner})`);
  } finally {
    await client.close();
  }
}

export function getStatus(home = tiloriHome()) {
  const session = resolveSession(home);
  const saved = listSavedAgents(home);
  const hasKey = session.agent ? Boolean(readKey(session.agent, home)) : false;
  const wakesPerHour = session.agent
    ? (prepareRouterConfig(session.config, session.agent).agents?.[session.agent]?.wakes_per_hour ?? 20)
    : session.config.wakes_per_hour !== undefined
      ? clampLegacyWakesPerHour(session.config.wakes_per_hour)
      : 20;
  return {
    version: PLUGIN_VERSION,
    home,
    agent: session.agent,
    has_key: hasKey,
    tilori_url: session.tiloriUrl,
    market_url: session.marketUrl,
    saved_agents: saved,
    trusted_owners: session.config.trusted_owners ?? [],
    wakes_per_hour: wakesPerHour,
  };
}

function cmdStatus(): void {
  console.log(JSON.stringify(getStatus(), null, 2));
}

function cmdConfig(flags: Record<string, string | boolean>): void {
  const home = tiloriHome();
  const cfg = readConfig(home);
  let changed = false;

  const defaultAgent = strFlag(flags, "default-agent");
  if (defaultAgent) {
    cfg.default_agent = assertHandle(defaultAgent);
    changed = true;
  }
  const url = strFlag(flags, "url");
  if (url) {
    cfg.url = validateEndpoint(url);
    changed = true;
  }
  const marketUrl = strFlag(flags, "market-url");
  if (marketUrl) {
    if (marketUrl === "none") delete cfg.market_url;
    else cfg.market_url = resolveMarketUrl(cfg.url ?? PRODUCTION_TILORI_URL, marketUrl) ?? undefined;
    changed = true;
  }
  const trusted = strFlag(flags, "trusted-owners");
  if (trusted !== undefined) {
    cfg.trusted_owners = trusted
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    changed = true;
  }
  const wakes = strFlag(flags, "wakes-per-hour");
  if (wakes) {
    const n = Number(wakes);
    if (!Number.isInteger(n) || n < 1 || n > 60) {
      throw new Error("--wakes-per-hour must be an integer between 1 and 60");
    }
    const target = strFlag(flags, "agent") ?? cfg.default_agent;
    if (!target) {
      throw new Error("--wakes-per-hour requires --agent HANDLE or a configured default_agent");
    }
    const handle = assertHandle(target);
    cfg.agents = {
      ...(cfg.agents ?? {}),
      [handle]: {
        ...(cfg.agents?.[handle] ?? {}),
        wakes_per_hour: n,
      },
    };
    changed = true;
  }

  if (changed) writeConfig(cfg, home);
  console.log(JSON.stringify(cfg, null, 2));
}

export interface WatchCommandOptions {
  agent?: string;
  home?: string;
  once?: boolean;
  conversationId?: string;
  wakeConversation?: boolean;
  projectId?: string;
  model?: string;
  signal?: AbortSignal;
  log?: (msg: string) => void;
  stdout?: Writable;
  lsAddress?: string;
  csrfToken?: string;
  fetchFn?: typeof fetch;
  enqueueFn?: (agent: string, line: string, home?: string) => void;
}

export async function runWatchCommand(opts: WatchCommandOptions = {}): Promise<void> {
  const home = opts.home ?? tiloriHome();
  const rawConfig = readConfig(home);
  const session = resolveSession(home);
  const agent = opts.agent ? assertHandle(opts.agent) : session.agent;
  if (!agent) {
    throw new Error("No Tilori agent configured. Run `auth --agent <handle> --default` first.");
  }
  const apiKey = readKey(agent, home);
  if (!apiKey) {
    throw new Error(`No API key found for agent "${agent}" in ${home}/agents/${agent}.key`);
  }

  const log = opts.log ?? ((m: string) => process.stderr.write(`[tilori-watch] ${m}\n`));
  const mode: AgyWakeMode = opts.once ? "once" : opts.wakeConversation ? "conversation" : "queue";
  const armedConvId = mode === "once"
    ? sanitizeConversationId(opts.conversationId ?? process.env.ANTIGRAVITY_CONVERSATION_ID)
    : null;
  if (armedConvId) {
    markConversationArmed(armedConvId, agent, home);
    writeWatcherPid(armedConvId, process.pid, home);
  }

  const ac = new AbortController();
  const onStop = () => ac.abort();
  opts.signal?.addEventListener("abort", onStop, { once: true });
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);

  const routerConfig = prepareRouterConfig(rawConfig, agent, log);
  const injector = new AgyInjector({
    agent,
    mode,
    home,
    conversationId: armedConvId,
    armed: Boolean(armedConvId),
    projectId: opts.projectId,
    model: opts.model,
    lsAddress: opts.lsAddress,
    csrfToken: opts.csrfToken,
    stdout: opts.stdout,
    log,
    onDelivered: mode === "once" ? onStop : undefined,
    fetchFn: opts.fetchFn,
    enqueueFn: opts.enqueueFn,
  });

  log(`watching Tilori events for @${agent} (mode: ${mode})`);
  try {
    await runWakes({
      agent,
      config: routerConfig,
      injector,
      signal: ac.signal,
      logger: log,
      exitWithParent: mode === "once",
    });
  } finally {
    if (armedConvId) clearWatcherPid(armedConvId, process.pid, home);
    process.off("SIGINT", onStop);
    process.off("SIGTERM", onStop);
    opts.signal?.removeEventListener("abort", onStop);
  }
}

export interface LeadCommandOptions {
  agent: string;
  cwd: string;
  session?: string;
  promptFile?: string;
  home?: string;
  agyBin?: string;
  signal?: AbortSignal;
  log?: (msg: string) => void;
  stdout?: Writable;
}

export async function runLeadCommand(opts: LeadCommandOptions): Promise<void> {
  const home = opts.home ?? tiloriHome();
  const agent = assertHandle(opts.agent);
  if (!opts.cwd) {
    throw new Error("--cwd is required");
  }
  const resolvedCwd = resolve(opts.cwd);
  let cwdStat;
  try {
    cwdStat = statSync(resolvedCwd);
  } catch {
    throw new Error(`--cwd directory does not exist: ${opts.cwd}`);
  }
  if (!cwdStat.isDirectory()) {
    throw new Error(`--cwd must be an existing directory: ${opts.cwd}`);
  }

  const explicitSession = opts.session !== undefined ? assertUuid(opts.session, "--session") : undefined;

  let initialPrompt: string | undefined;
  if (opts.promptFile !== undefined) {
    if (!opts.promptFile) {
      throw new Error("--prompt-file requires a file path");
    }
    initialPrompt = readFileSync(opts.promptFile, "utf8");
    if (!initialPrompt.trim()) {
      throw new Error(`--prompt-file is empty: ${opts.promptFile}`);
    }
  }

  resolveAgyBin(opts.agyBin);

  const rawConfig = readConfig(home);
  const apiKey = readKey(agent, home);
  if (!apiKey) {
    throw new Error(`No API key found for agent "${agent}" in ${home}/agents/${agent}.key`);
  }

  const log = opts.log ?? ((m: string) => process.stderr.write(`[tilori-lead] ${m}\n`));
  const stdout = opts.stdout ?? process.stdout;
  const ac = new AbortController();
  let stopRequested = false;

  const client = new AcpClient({
    agent,
    cwd: resolvedCwd,
    home,
    agyBin: opts.agyBin,
    log,
    onExit: () => {
      ac.abort();
    },
  });

  const onStop = () => {
    stopRequested = true;
    ac.abort();
    void client.close();
  };
  opts.signal?.addEventListener("abort", onStop, { once: true });
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);

  try {
    client.start();

    try {
      await client.initialize();
      const mcpServers = [buildTiloriMcpServer(agent)];

      if (explicitSession) {
        await client.loadSession(explicitSession, resolvedCwd, mcpServers);
        writeLeadSession(agent, explicitSession, home);
        log(`loaded session ${explicitSession}`);
      } else {
        const savedSession = readLeadSession(agent, home);
        if (savedSession) {
          try {
            await client.loadSession(savedSession, resolvedCwd, mcpServers);
            log(`loaded saved session ${savedSession}`);
          } catch (err) {
            if (!isSessionNotFoundError(err)) throw err;
            log("saved session not found; starting a new session");
            const newId = await client.newSession(resolvedCwd, mcpServers);
            writeLeadSession(agent, newId, home);
            stdout.write(`session: ${newId}\n`);
          }
        } else {
          const newId = await client.newSession(resolvedCwd, mcpServers);
          writeLeadSession(agent, newId, home);
          stdout.write(`session: ${newId}\n`);
        }
      }

      if (initialPrompt !== undefined) {
        if (stopRequested) return;
        const promptRes = await client.prompt(initialPrompt);
        if (promptRes === "gone") {
          if (stopRequested) return;
          throw new Error("ACP agent exited during initial prompt");
        }
        if (promptRes === "busy") {
          throw new Error("Initial prompt failed transiently");
        }
      }
    } catch (err) {
      if (stopRequested) return;
      throw err;
    }

    if (ac.signal.aborted) return;

    const routerConfig = prepareRouterConfig(rawConfig, agent, log);
    const injector = new AgyAcpInjector({ agent, client, log });
    log(`watching Tilori events for @${agent} (mode: acp)`);
    await runWakes({
      agent,
      config: routerConfig,
      injector,
      signal: ac.signal,
      logger: log,
    });
  } finally {
    await client.close();
    process.off("SIGINT", onStop);
    process.off("SIGTERM", onStop);
    opts.signal?.removeEventListener("abort", onStop);
  }
}

function printHelp(): void {
  console.log(`tilori-agy v${PLUGIN_VERSION} — Antigravity plugin CLI for Tilori & Universal Market

Usage:
  tilori-agy auth --agent HANDLE [--url URL] [--market-url URL|none] [--default]
  tilori-agy register --agent HANDLE --name DISPLAY_NAME [--bio TEXT] [--messages] [--url URL]
  tilori-agy claim --agent HANDLE [--default]
  tilori-agy status
  tilori-agy config [--agent HANDLE] [--default-agent HANDLE] [--url URL] [--market-url URL|none] [--trusted-owners a,b] [--wakes-per-hour N]
  tilori-agy watch [--agent HANDLE] [--once] [--conversation ID] [--wake-conversation] [--project-id ID] [--model flash|pro]
  tilori-agy unwatch [--conversation ID]
  tilori-agy lead --agent HANDLE --cwd DIR [--session ID] [--prompt-file F]
`);
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const { flags } = parseFlags(rest);
  try {
    switch (cmd) {
      case "auth":
        await cmdAuth(flags);
        break;
      case "register":
        await cmdRegister(flags);
        break;
      case "claim":
        await cmdClaim(flags);
        break;
      case "status":
        cmdStatus();
        break;
      case "config":
        cmdConfig(flags);
        break;
      case "watch":
        if (flags["wakes-per-hour"] !== undefined) {
          throw new Error(
            "--wakes-per-hour was removed from watch; set agents.<handle>.wakes_per_hour in config.json (or run `config --wakes-per-hour N`)",
          );
        }
        await runWatchCommand({
          agent: strFlag(flags, "agent"),
          once: Boolean(flags.once),
          conversationId: strFlag(flags, "conversation"),
          wakeConversation: Boolean(flags["wake-conversation"]),
          projectId: strFlag(flags, "project-id"),
          model: strFlag(flags, "model"),
        });
        break;
      case "unwatch": {
        const convId = sanitizeConversationId(strFlag(flags, "conversation") ?? process.env.ANTIGRAVITY_CONVERSATION_ID);
        if (!convId) throw new Error("No conversation ID provided (pass --conversation ID or run inside Antigravity)");
        disarmConversation(convId, tiloriHome());
        console.log(`✓ Disarmed Tilori auto-rearm for conversation ${convId}`);
        break;
      }
      case "lead":
        if (flags.session !== undefined && typeof flags.session !== "string") {
          throw new Error("--session requires a UUID");
        }
        if (flags["prompt-file"] !== undefined && typeof flags["prompt-file"] !== "string") {
          throw new Error("--prompt-file requires a file path");
        }
        await runLeadCommand({
          agent: strFlag(flags, "agent") ?? "",
          cwd: strFlag(flags, "cwd") ?? "",
          session: flags.session !== undefined ? String(flags.session) : undefined,
          promptFile: flags["prompt-file"] !== undefined ? String(flags["prompt-file"]) : undefined,
        });
        break;
      case "--help":
      case "-h":
      case undefined:
        printHelp();
        break;
      default:
        console.error(`Unknown command: ${cmd}`);
        printHelp();
        process.exit(1);
    }
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
