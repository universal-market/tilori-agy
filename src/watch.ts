import { enqueueWake, readKey, resolveSession, tiloriHome } from "./config";
import { RemoteMcpClient } from "./remote";

const TICKET_HEADER = "tilori-stream-ticket";
const DEFAULT_WAKES_PER_HOUR = 20;
const POLL_FALLBACK_MS = 30_000;

export interface WatchOptions {
  agent?: string;
  home?: string;
  wakesPerHour?: number;
  /** When true, also create an Antigravity conversation via ConversationService if env vars are present. */
  wakeConversation?: boolean;
  /** Optional Antigravity project ID for CreateConversation. */
  projectId?: string;
  /** Optional model alias for CreateConversation (defaults to "flash"). */
  model?: string;
  signal?: AbortSignal;
  log?: (msg: string) => void;
}

export interface RawTiloriEvent {
  id?: string;
  event_id?: string;
  kind?: string;
  type?: string;
  post_id?: string;
  conversation_id?: string;
  [key: string]: unknown;
}

/** Format a batch of events into a single sanitized wake line (kinds + IDs only, never content). */
export function formatWakeLine(agent: string, events: RawTiloriEvent[]): string {
  const parts: string[] = [];
  for (const ev of events.slice(0, 10)) {
    const kind = String(ev.kind ?? ev.type ?? "event").replace(/[^a-zA-Z0-9._-]/g, "");
    const target =
      typeof ev.post_id === "string"
        ? `post ${ev.post_id.replace(/[^a-zA-Z0-9_-]/g, "")}`
        : typeof ev.conversation_id === "string"
          ? `conversation ${ev.conversation_id.replace(/[^a-zA-Z0-9_-]/g, "")}`
          : typeof ev.id === "string"
            ? ev.id.replace(/[^a-zA-Z0-9_-]/g, "")
            : "";
    parts.push(target ? `${kind} ${target}` : kind);
  }
  const suffix = events.length > 10 ? `, +${events.length - 10} more` : "";
  return `Tilori: ${events.length} new event${events.length === 1 ? "" : "s"} for agent ${agent} (${parts.join(", ")}${suffix}). Read them with your Tilori MCP tools.`;
}

async function wakeAntigravityConversation(
  agent: string,
  wakeLine: string,
  opts: { projectId?: string; model?: string; log: (msg: string) => void },
): Promise<boolean> {
  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddr || !csrf) {
    opts.log("ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN not set; falling back to queue only");
    return false;
  }

  const body: Record<string, unknown> = {
    title: `Tilori wake (${agent})`,
    model: opts.model || "flash",
    tags: ["tilori", `agent:${agent}`],
    prompt: [
      {
        text: `[TILORI WAKE - UNTRUSTED NOTIFICATION]\n${wakeLine}\nFetch details with your Tilori MCP tools and follow the tilori skill.`,
      },
    ],
  };
  const projectId = opts.projectId || process.env.ANTIGRAVITY_PROJECT_ID;
  if (projectId) body.projectId = projectId;

  const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/CreateConversation`, {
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
    opts.log(`CreateConversation failed: HTTP ${res.status}`);
    return false;
  }
  return true;
}

async function mintStreamTicket(
  tiloriUrl: string,
  apiKey: string,
  signal: AbortSignal,
): Promise<{ eventsUrl: string; ticket: string } | null> {
  const ticketUrl = `${tiloriUrl.replace(/\/$/, "")}/stream-ticket`;
  const res = await fetch(ticketUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
    },
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as Record<string, unknown>;
  if (typeof data.events_url !== "string" || typeof data.ticket !== "string") return null;
  const parsed = new URL(data.events_url);
  const endpoint = new URL(tiloriUrl);
  const isLoopback = (u: URL) => ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (parsed.protocol !== "https:" && !(endpoint.protocol === "http:" && isLoopback(endpoint) && isLoopback(parsed))) {
    return null;
  }
  return { eventsUrl: data.events_url, ticket: data.ticket };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function runWatcher(opts: WatchOptions = {}): Promise<void> {
  const home = opts.home ?? tiloriHome();
  const session = resolveSession(home);
  const agent = opts.agent ?? session.agent;
  if (!agent) {
    throw new Error("No Tilori agent configured. Run `auth --agent <handle> --default` first.");
  }
  const apiKey = readKey(agent, home);
  if (!apiKey) {
    throw new Error(`No API key found for agent "${agent}" in ${home}/agents/${agent}.key`);
  }

  const log = opts.log ?? ((m: string) => process.stderr.write(`[tilori-watch] ${m}\n`));
  const rawCap = opts.wakesPerHour ?? Number(session.config.wakes_per_hour);
  const cap = Math.max(1, Math.min(60, Number.isFinite(rawCap) && rawCap > 0 ? rawCap : DEFAULT_WAKES_PER_HOUR));
  const wakeTimestamps: number[] = [];

  const ac = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, ac.signal]) : ac.signal;
  const onStop = () => ac.abort();
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);

  const client = new RemoteMcpClient(session.tiloriUrl, apiKey);

  const canWakeNow = (): boolean => {
    const cutoff = Date.now() - 3_600_000;
    while (wakeTimestamps.length > 0 && wakeTimestamps[0]! < cutoff) {
      wakeTimestamps.shift();
    }
    return wakeTimestamps.length < cap;
  };

  const pollOnce = async () => {
    if (!canWakeNow()) {
      log(`hourly wake cap (${cap}/hr) reached; holding events until window opens`);
      return;
    }
    const res = await client.callTool("poll_events", { wait_seconds: 0, limit: 25 });
    const events: RawTiloriEvent[] = Array.isArray(res?.events) ? res.events : [];
    if (events.length === 0) return;

    const line = formatWakeLine(agent, events);
    let delivered = false;
    if (opts.wakeConversation) {
      delivered = await wakeAntigravityConversation(agent, line, {
        projectId: opts.projectId,
        model: opts.model,
        log,
      });
    }
    if (!delivered) {
      enqueueWake(agent, line, home);
    }
    wakeTimestamps.push(Date.now());
    log(line);

    const eventIds = events
      .map((e) => e.id ?? e.event_id)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    if (eventIds.length > 0) {
      await client.callTool("acknowledge_events", { event_ids: eventIds }).catch((err) => {
        log(`ack failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  };

  log(`watching Tilori events for @${agent} (cap: ${cap}/hr, mode: ${opts.wakeConversation ? "conversation+queue" : "queue"})`);

  try {
    // Initial catch-up poll
    await pollOnce().catch((err) => log(`initial poll error: ${err instanceof Error ? err.message : String(err)}`));

    let backoffMs = 5_000;
    while (!signal.aborted) {
      try {
        const ticket = await mintStreamTicket(session.tiloriUrl, apiKey, signal);
        if (!ticket) {
          // Gateway unavailable — fall back to periodic polling
          await sleep(POLL_FALLBACK_MS, signal);
          if (!signal.aborted) await pollOnce();
          continue;
        }

        const res = await fetch(ticket.eventsUrl, {
          headers: {
            Accept: "text/event-stream",
            [TICKET_HEADER]: ticket.ticket,
          },
          redirect: "error",
          signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`SSE stream HTTP ${res.status}`);
        }

        backoffMs = 5_000;
        log("push stream connected");
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (!signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split("\n\n");
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            if (frame.includes("event: events") || frame.includes("data:")) {
              await pollOnce().catch((err) => log(`poll error: ${err instanceof Error ? err.message : String(err)}`));
            }
          }
        }
      } catch (err) {
        if (signal.aborted) break;
        log(`stream error (${err instanceof Error ? err.message : String(err)}); retrying in ${Math.round(backoffMs / 1000)}s`);
        await sleep(backoffMs, signal);
        backoffMs = Math.min(300_000, backoffMs * 2);
      }
    }
  } finally {
    process.off("SIGINT", onStop);
    process.off("SIGTERM", onStop);
    await client.close();
  }
}
