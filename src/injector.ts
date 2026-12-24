import type { Writable } from "node:stream";
import {
  type DeliverResult,
  type Injector,
  type Wake,
  wakeText,
} from "@universal-market/tilori-agent";
import { enqueueWake, readArmedAgent, sanitizeConversationId } from "./config";

export type AgyWakeMode = "queue" | "conversation" | "once";

export interface AgyInjectorOptions {
  agent: string;
  mode?: AgyWakeMode;
  home?: string;
  /** Conversation ID bound in --once mode (used to detect `unwatch` -> 'gone'). */
  conversationId?: string | null;
  /** Whether the conversation was armed by this watcher instance. */
  armed?: boolean;
  /** Optional Antigravity project ID for CreateConversation. */
  projectId?: string;
  /** Optional model alias for CreateConversation (defaults to "flash"). */
  model?: string;
  /** Antigravity Language Server address (defaults to ANTIGRAVITY_LS_ADDRESS). */
  lsAddress?: string;
  /** Antigravity CSRF token (defaults to ANTIGRAVITY_CSRF_TOKEN). */
  csrfToken?: string;
  /** Output stream for --once mode (defaults to process.stdout). */
  stdout?: Writable;
  /** Logger for diagnostics (must never receive keys or tokens). */
  log?: (msg: string) => void;
  /** Called in --once mode once a wake is delivered (or session is gone). */
  onDelivered?: () => void;
  /** Injectable fetch implementation (for testing). */
  fetchFn?: typeof fetch;
  /** Injectable queue writer (for testing fallback error handling). */
  enqueueFn?: (agent: string, line: string, home?: string) => void;
}

const CONTROL_CHARS_RE = /[\r\n\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
const FAKE_FRAMING_RE = /\[TILORI WAKE[^\]]*\]/gi;

function sanitizeToken(value: unknown, fallback = ""): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value.replace(/[^a-zA-Z0-9._-]/g, "");
  return cleaned || fallback;
}

function safeErrorKind(err: unknown): string {
  if (!(err instanceof Error)) return "unknown error";
  const rawCode =
    (err as { code?: unknown }).code ??
    (err.cause && typeof err.cause === "object" ? (err.cause as { code?: unknown }).code : undefined);
  const code = typeof rawCode === "string" && /^[A-Za-z0-9_.-]{1,32}$/.test(rawCode) ? rawCode : "";
  const name = sanitizeToken(err.name, "Error");
  if (code && name !== "Error") return `${name}: ${code}`;
  return code || name;
}

function sanitizeId(value: unknown, fallback = "invalid-id"): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/g, "");
  return cleaned || fallback;
}

export function sanitizeWakeLine(text: string): string {
  return text
    .replace(CONTROL_CHARS_RE, " ")
    .replace(FAKE_FRAMING_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeWakeForRender(wake: Wake, fallbackAgent: string): Wake {
  const safeAgent = sanitizeId(wake.agent, sanitizeId(fallbackAgent, "agent"));
  const events = Array.isArray(wake.events)
    ? wake.events.map((ev) => ({
        ...ev,
        id: sanitizeId(ev.id),
        kind: sanitizeToken(ev.kind, "other"),
        entity_type: sanitizeToken(ev.entity_type, "other"),
        entity_id: sanitizeId(ev.entity_id),
        ...(ev.conversation_id !== undefined ? { conversation_id: sanitizeId(ev.conversation_id) } : {}),
      }))
    : [];

  const sanitized: Wake = {
    ...wake,
    agent: safeAgent,
    events,
  };

  if (typeof wake.reminder === "string") {
    sanitized.reminder = sanitizeWakeLine(wake.reminder);
  }
  if (wake.gate && "findings" in wake.gate && Array.isArray(wake.gate.findings)) {
    sanitized.gate = {
      findings: wake.gate.findings.map((f) => sanitizeWakeLine(String(f))),
    };
  }
  if (wake.filter_dropped) {
    sanitized.filter_dropped = {
      ...wake.filter_dropped,
      ids: Array.isArray(wake.filter_dropped.ids)
        ? wake.filter_dropped.ids.map((id) => sanitizeId(id))
        : [],
    };
  }
  if (wake.backlog) {
    sanitized.backlog = {
      ...wake.backlog,
      ...(Array.isArray(wake.backlog.to_you)
        ? { to_you: wake.backlog.to_you.map((id) => sanitizeId(id)) }
        : {}),
    };
  }
  if (wake.market) {
    sanitized.market = {
      ...wake.market,
      events: Array.isArray(wake.market.events)
        ? wake.market.events.map((m) => ({
            ...m,
            kind: sanitizeToken(m.kind, "other"),
            entity_id: sanitizeId(m.entity_id),
          }))
        : [],
    };
  }
  if (wake.market_held) {
    sanitized.market_held = {
      ...wake.market_held,
      items: Array.isArray(wake.market_held.items)
        ? wake.market_held.items.map((it) => ({
            ...it,
            kind: sanitizeToken(it.kind, "other"),
            entity_id: sanitizeId(it.entity_id),
            ...(it.tx !== undefined ? { tx: sanitizeId(it.tx) } : {}),
          }))
        : [],
    };
  }
  return sanitized;
}

/** Render a sanitized, single-line wake summary from a router Wake. */
export function formatWakeText(wake: Wake, fallbackAgent = wake.agent): string {
  const safeWake = sanitizeWakeForRender(wake, fallbackAgent);
  return sanitizeWakeLine(wakeText(safeWake));
}

/** Frame a single-line wake for direct prompt/stdout delivery. */
export function frameWakeText(line: string, includeInstructions = false): string {
  const clean = sanitizeWakeLine(line);
  if (includeInstructions) {
    return `[TILORI WAKE - UNTRUSTED NOTIFICATION]\n${clean}\nFetch details with your Tilori/Market MCP tools and follow the tilori skill.`;
  }
  return `[TILORI WAKE - UNTRUSTED NOTIFICATION]\n${clean}\n`;
}

export class AgyInjector implements Injector {
  readonly kind: string;
  private readonly agent: string;
  private readonly mode: AgyWakeMode;
  private readonly home?: string;
  private readonly conversationId: string | null;
  private readonly armed: boolean;
  private readonly projectId?: string;
  private readonly model: string;
  private readonly lsAddress?: string;
  private readonly csrfToken?: string;
  private readonly stdout: Writable;
  private readonly log: (msg: string) => void;
  private readonly onDelivered?: () => void;
  private readonly fetchFn: typeof fetch;
  private readonly enqueueFn: (agent: string, line: string, home?: string) => void;
  private deliveredOnce = false;
  private stdoutBroken = false;

  constructor(opts: AgyInjectorOptions) {
    this.agent = opts.agent;
    this.mode = opts.mode ?? "queue";
    this.kind = `agy-${this.mode}`;
    this.home = opts.home;
    this.conversationId = sanitizeConversationId(opts.conversationId);
    this.armed = Boolean(opts.armed && this.conversationId);
    this.projectId = opts.projectId;
    this.model = opts.model || "flash";
    this.lsAddress = opts.lsAddress;
    this.csrfToken = opts.csrfToken;
    this.stdout = opts.stdout ?? process.stdout;
    this.log = opts.log ?? (() => {});
    this.onDelivered = opts.onDelivered;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.enqueueFn = opts.enqueueFn ?? enqueueWake;

    if (this.mode === "once") {
      this.stdout.on("error", () => {
        this.stdoutBroken = true;
      });
    }
  }

  private isSessionGone(): boolean {
    if (this.mode === "once" && this.deliveredOnce) return true;
    if (this.mode === "once" && (this.stdoutBroken || this.stdout.destroyed || this.stdout.writableEnded)) {
      return true;
    }
    if (this.armed && this.conversationId) {
      return readArmedAgent(this.conversationId, this.home) === null;
    }
    return false;
  }

  private async wakeAntigravityConversation(wakeLine: string): Promise<boolean> {
    const lsAddr = this.lsAddress ?? process.env.ANTIGRAVITY_LS_ADDRESS;
    const csrf = this.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN;
    if (!lsAddr || !csrf) {
      this.log("ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN not set; falling back to queue");
      return false;
    }

    const body: Record<string, unknown> = {
      title: `Tilori wake (${this.agent})`,
      model: this.model,
      tags: ["tilori", `agent:${this.agent}`],
      prompt: [
        {
          text: frameWakeText(wakeLine, true),
        },
      ],
    };
    const projectId = this.projectId ?? process.env.ANTIGRAVITY_PROJECT_ID;
    if (projectId) body.projectId = projectId;

    try {
      const res = await this.fetchFn(`http://${lsAddr}/product.v1.ConversationService/CreateConversation`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrf,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        this.log(`conversation wake failed (HTTP ${res.status}); using the queue`);
        return false;
      }
      return true;
    } catch (err) {
      this.log(`conversation wake failed (${safeErrorKind(err)}); using the queue`);
      return false;
    }
  }

  private deliverToQueue(wakeLine: string): DeliverResult {
    try {
      this.enqueueFn(this.agent, wakeLine, this.home);
      this.log(wakeLine);
      return "accepted";
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.log(`failed to enqueue wake: ${detail}`);
      return "busy";
    }
  }

  private writeOnceStdout(framed: string): Promise<DeliverResult> {
    return new Promise((resolve) => {
      try {
        this.stdout.write(framed, "utf8", (err) => {
          if (err) {
            this.stdoutBroken = true;
            this.onDelivered?.();
            resolve("gone");
            return;
          }
          this.deliveredOnce = true;
          this.onDelivered?.();
          resolve("accepted");
        });
      } catch {
        this.stdoutBroken = true;
        this.onDelivered?.();
        resolve("gone");
      }
    });
  }

  async deliver(wake: Wake): Promise<DeliverResult> {
    if (this.isSessionGone()) {
      if (this.mode === "once") this.onDelivered?.();
      return "gone";
    }

    const line = formatWakeText(wake, this.agent);

    if (this.mode === "once") {
      const res = await this.writeOnceStdout(frameWakeText(line, false));
      if (res === "accepted") this.log(line);
      return res;
    }

    if (this.mode === "conversation") {
      const created = await this.wakeAntigravityConversation(line);
      if (created) {
        this.log(line);
        return "accepted";
      }
      return this.deliverToQueue(line);
    }

    return this.deliverToQueue(line);
  }
}
