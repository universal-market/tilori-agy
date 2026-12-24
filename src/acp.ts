import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { dirname, isAbsolute, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import type { DeliverResult, Injector, Wake } from "@universal-market/tilori-agent";
import { appendPrivateJsonl, assertHandle, leadTranscriptPath } from "./config";
import { formatWakeText, frameWakeText } from "./injector";

export interface AcpEnvVariable {
  name: string;
  value: string;
}

export interface AcpMcpServer {
  name: string;
  command: string;
  args: string[];
  env: AcpEnvVariable[];
}

export type AcpTranscriptRecord =
  | { ts: string; type: "user_prompt"; sessionId: string; text: string }
  | { ts: string; type: "agent_text"; sessionId: string; text: string }
  | {
      ts: string;
      type: "tool_call";
      sessionId: string;
      toolCallId?: string;
      title?: string;
      status?: string;
      kind?: string;
    }
  | { ts: string; type: "stop"; sessionId: string; stopReason: string };

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "AcpRpcError";
    this.code = code;
    this.data = data;
  }
}

export function isSessionNotFoundError(err: unknown): boolean {
  if (!(err instanceof AcpRpcError)) return false;
  if (err.code === -32002) return true;
  if (err.code === -32601) return false;
  return /\b(session\s+)?not\s*found\b|unknown\s+session|no\s+such\s+session|does\s+not\s+exist/i.test(err.message);
}

export function resolveAgyBin(override?: string): string {
  const raw = override !== undefined ? override : process.env.TILORI_AGY_BIN;
  if (raw === undefined) return "agy";
  if (!raw || !isAbsolute(raw) || /[\r\n\0]/.test(raw)) {
    throw new Error("TILORI_AGY_BIN must be an absolute path");
  }
  return raw;
}

export function resolveTiloriMcpPath(): string {
  const pluginRoot = process.env.PLUGIN_ROOT || dirname(dirname(fileURLToPath(import.meta.url)));
  return resolve(pluginRoot, "bin", "tilori-mcp.js");
}

export function buildTiloriMcpServer(agent: string): AcpMcpServer {
  assertHandle(agent);
  return {
    name: "tilori",
    command: process.execPath,
    args: [resolveTiloriMcpPath()],
    env: [{ name: "TILORI_AGENT", value: agent }],
  };
}

export interface AcpClientOptions {
  agent: string;
  cwd: string;
  home?: string;
  agyBin?: string;
  transcriptPath?: string;
  log?: (msg: string) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

const EXIT_CLOSE_GRACE_MS = 1500;

export class AcpClient {
  private readonly agent: string;
  private readonly cwd: string;
  private readonly agyBin: string;
  private readonly transcriptPath: string;
  private readonly log: (msg: string) => void;
  private readonly onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;

  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 0;
  private pending = new Map<number | string, PendingRpc>();
  private sessionId: string | null = null;
  private inFlight = false;
  private exited = false;
  private closed = false;
  private suppressUpdates = false;
  private exitCode: number | null = null;
  private exitSignal: NodeJS.Signals | null = null;
  private closePromise: Promise<void> | null = null;
  private resolveClosed: (() => void) | null = null;
  private exitGraceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: AcpClientOptions) {
    this.agent = assertHandle(opts.agent);
    this.cwd = opts.cwd;
    this.agyBin = resolveAgyBin(opts.agyBin);
    this.transcriptPath = opts.transcriptPath ?? leadTranscriptPath(this.agent, opts.home);
    this.log = opts.log ?? (() => {});
    this.onExit = opts.onExit;
  }

  start(): void {
    if (this.proc) return;
    const child = spawn(this.agyBin, ["acp", "--dangerously-skip-permissions"], {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    this.proc = child;
    this.closePromise = new Promise<void>((res) => {
      this.resolveClosed = res;
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE when child exits while a write is in flight.
    });

    const stdoutDecoder = new StringDecoder("utf8");
    let stdoutBuf = "";
    child.stdout.on("data", (chunk: Buffer | string) => {
      stdoutBuf += typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
      let idx: number;
      while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
        const raw = stdoutBuf.slice(0, idx).replace(/\r$/, "");
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (raw.trim()) this.handleLine(raw);
      }
    });

    const stderrDecoder = new StringDecoder("utf8");
    let stderrBuf = "";
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderrBuf += typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
      let idx: number;
      while ((idx = stderrBuf.indexOf("\n")) >= 0) {
        const line = stderrBuf.slice(0, idx).replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim();
        stderrBuf = stderrBuf.slice(idx + 1);
        if (line) this.log(`agy stderr: ${line.slice(0, 200)}`);
      }
    });

    child.on("error", (err) => {
      this.clearExitGraceTimer();
      this.markExited(null, null, err);
    });

    child.on("exit", (code, signal) => {
      this.exited = true;
      this.inFlight = false;
      this.exitCode = code;
      this.exitSignal = signal;
      this.clearExitGraceTimer();
      if (!this.closed) {
        this.exitGraceTimer = setTimeout(() => {
          this.exitGraceTimer = null;
          this.markExited(code, signal);
        }, EXIT_CLOSE_GRACE_MS);
        this.exitGraceTimer.unref();
      }
    });

    child.on("close", (code, signal) => {
      this.clearExitGraceTimer();
      const remOut = (stdoutBuf + stdoutDecoder.end()).trim();
      if (remOut) {
        for (const line of remOut.split("\n")) {
          if (line.trim()) this.handleLine(line.replace(/\r$/, ""));
        }
      }
      const remErr = (stderrBuf + stderrDecoder.end()).replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim();
      if (remErr) this.log(`agy stderr: ${remErr.slice(0, 200)}`);
      this.markExited(code, signal);
    });
  }

  private clearExitGraceTimer(): void {
    if (this.exitGraceTimer) {
      clearTimeout(this.exitGraceTimer);
      this.exitGraceTimer = null;
    }
  }

  private markExited(code: number | null, signal: NodeJS.Signals | null, cause?: Error): void {
    this.clearExitGraceTimer();
    this.exited = true;
    this.inFlight = false;
    if (!this.closed) {
      this.closed = true;
      this.exitCode = code;
      this.exitSignal = signal;
      const err =
        cause ??
        new Error(
          signal ? `ACP agent process exited with signal ${signal}` : `ACP agent process exited with code ${code ?? "unknown"}`,
        );
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      this.resolveClosed?.();
      this.onExit?.(code, signal);
    }
  }

  private writeMessage(msg: unknown): void {
    if (!this.proc || this.exited || this.closed || !this.proc.stdin.writable) {
      throw new Error("ACP agent process is not writable");
    }
    this.proc.stdin.write(`${JSON.stringify(msg)}\n`, "utf8");
  }

  private handleLine(line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      this.log("agy emitted non-JSON line on stdout");
      return;
    }
    if (!msg || typeof msg !== "object") return;

    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && this.pending.has(msg.id) && (msg.result !== undefined || msg.error !== undefined)) {
      const entry = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      if (msg.error !== undefined) {
        const code = typeof msg.error?.code === "number" ? msg.error.code : -32000;
        const message = typeof msg.error?.message === "string" ? msg.error.message : "ACP RPC error";
        entry.reject(new AcpRpcError(code, message, msg.error?.data));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.method === "session/update") {
      this.handleSessionUpdate(msg.params?.update);
      return;
    }

    if (msg.method === "session/request_permission") {
      if (hasId) {
        try {
          this.writeMessage({
            jsonrpc: "2.0",
            id: msg.id,
            result: { outcome: { outcome: "cancelled" } },
          });
        } catch {
          // ignore if process already exiting
        }
      }
      return;
    }

    if (typeof msg.method === "string" && hasId) {
      try {
        this.writeMessage({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: "Method not found" },
        });
      } catch {
        // ignore if process already exiting
      }
    }
  }

  private handleSessionUpdate(update: any): void {
    if (this.suppressUpdates || !this.sessionId || !update || typeof update !== "object") return;
    const kind = update.sessionUpdate;
    if (kind === "agent_message_chunk") {
      const text =
        typeof update.content?.text === "string"
          ? update.content.text
          : Array.isArray(update.content)
            ? update.content
                .filter((c: any) => c && c.type === "text" && typeof c.text === "string")
                .map((c: any) => c.text)
                .join("")
            : undefined;
      if (typeof text === "string" && text.length > 0) {
        this.recordTranscript({
          ts: new Date().toISOString(),
          type: "agent_text",
          sessionId: this.sessionId,
          text,
        });
      }
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
      const title = typeof update.title === "string" ? update.title : undefined;
      const status = typeof update.status === "string" ? update.status : undefined;
      const toolKind = typeof update.kind === "string" ? update.kind : undefined;
      if (title || status) {
        this.recordTranscript({
          ts: new Date().toISOString(),
          type: "tool_call",
          sessionId: this.sessionId,
          ...(toolCallId ? { toolCallId } : {}),
          ...(title ? { title } : {}),
          ...(status ? { status } : {}),
          ...(toolKind ? { kind: toolKind } : {}),
        });
      }
    }
  }

  private recordTranscript(entry: AcpTranscriptRecord): void {
    try {
      appendPrivateJsonl(this.transcriptPath, entry);
    } catch (err) {
      this.log(`failed to write lead transcript (${err instanceof Error ? err.message : "error"})`);
    }
  }

  private call(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.proc || this.exited || this.closed) {
      return Promise.reject(new Error("ACP agent process is not running"));
    }
    const id = ++this.nextId;
    return new Promise((resolvePromise, rejectPromise) => {
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      try {
        this.writeMessage({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        this.pending.delete(id);
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async initialize(): Promise<Record<string, unknown>> {
    const res = await this.call("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    });
    return (res && typeof res === "object" ? res : {}) as Record<string, unknown>;
  }

  async newSession(cwd: string, mcpServers: AcpMcpServer[]): Promise<string> {
    const res = (await this.call("session/new", { cwd, mcpServers })) as { sessionId?: unknown } | null;
    if (typeof res?.sessionId !== "string" || !res.sessionId.trim()) {
      throw new Error("ACP session/new did not return a sessionId");
    }
    this.sessionId = res.sessionId.trim();
    this.suppressUpdates = false;
    return this.sessionId;
  }

  async loadSession(sessionId: string, cwd: string, mcpServers: AcpMcpServer[]): Promise<void> {
    this.suppressUpdates = true;
    try {
      await this.call("session/load", { sessionId, cwd, mcpServers });
      this.sessionId = sessionId;
    } finally {
      this.suppressUpdates = false;
    }
  }

  isInFlight(): boolean {
    return this.inFlight;
  }

  isExited(): boolean {
    return this.exited || this.closed;
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  getExitInfo(): { code: number | null; signal: NodeJS.Signals | null } {
    return { code: this.exitCode, signal: this.exitSignal };
  }

  async prompt(text: string): Promise<{ stopReason: string } | "busy" | "gone"> {
    if (this.isExited() || !this.sessionId) return "gone";
    if (this.inFlight) return "busy";

    this.inFlight = true;
    const sessionId = this.sessionId;
    try {
      this.recordTranscript({
        ts: new Date().toISOString(),
        type: "user_prompt",
        sessionId,
        text,
      });
      const res = (await this.call("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text }],
      })) as { stopReason?: unknown } | null;
      const stopReason = typeof res?.stopReason === "string" && res.stopReason.length > 0 ? res.stopReason : null;
      if (!stopReason) {
        return "busy";
      }
      this.recordTranscript({
        ts: new Date().toISOString(),
        type: "stop",
        sessionId,
        stopReason,
      });
      return { stopReason };
    } catch (err) {
      if (this.isExited()) return "gone";
      this.log(`ACP session/prompt failed (${err instanceof Error ? err.message : "error"})`);
      return "busy";
    } finally {
      this.inFlight = false;
    }
  }

  async close(): Promise<void> {
    if (!this.proc) return;
    if (this.closed) {
      this.clearExitGraceTimer();
      await this.closePromise;
      return;
    }
    try {
      this.proc.stdin.end();
    } catch {
      // ignore
    }
    if (!this.exited) {
      try {
        this.proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    const timer = setTimeout(() => {
      if (!this.exited && this.proc) {
        try {
          this.proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }, 2000);
    timer.unref();
    try {
      await this.closePromise;
    } finally {
      clearTimeout(timer);
      this.clearExitGraceTimer();
    }
  }
}

export interface AgyAcpInjectorOptions {
  agent: string;
  client: AcpClient;
  log?: (msg: string) => void;
}

export class AgyAcpInjector implements Injector {
  readonly kind = "agy-acp";
  private readonly agent: string;
  private readonly client: AcpClient;
  private readonly log: (msg: string) => void;

  constructor(opts: AgyAcpInjectorOptions) {
    this.agent = assertHandle(opts.agent);
    this.client = opts.client;
    this.log = opts.log ?? (() => {});
  }

  async deliver(wake: Wake): Promise<DeliverResult> {
    if (this.client.isExited()) return "gone";
    if (this.client.isInFlight()) return "busy";

    const line = formatWakeText(wake, this.agent);
    if (line === null) return "busy";
    const framed = frameWakeText(line, true);
    const result = await this.client.prompt(framed);
    if (result === "gone") return "gone";
    if (result === "busy") return "busy";
    this.log(line);
    return "accepted";
  }
}
