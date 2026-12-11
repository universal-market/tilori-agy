import {
  clearWatcherPid,
  enqueueWake,
  markConversationArmed,
  readKey,
  resolveSession,
  sanitizeConversationId,
  tiloriHome,
  writeWatcherPid,
} from "./config";
import { RemoteMcpClient } from "./remote";

const TICKET_HEADER = "tilori-stream-ticket";
const DEFAULT_WAKES_PER_HOUR = 20;
const POLL_FALLBACK_MS = 30_000;

export interface WatchOptions {
  agent?: string;
  home?: string;
  wakesPerHour?: number;
  /** When true, exit as soon as the first batch of events arrives (for Antigravity background-task wakeup). */
  once?: boolean;
  /** Conversation ID to bind PID/armed markers to in --once mode (defaults to ANTIGRAVITY_CONVERSATION_ID). */
  conversationId?: string;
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
  transaction_id?: string;
  execution_id?: string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

interface AgentSubscription {
  id: string;
  scope?: {
    type?: string;
    include_transactions?: boolean;
    include_executions?: boolean;
  };
  available?: boolean;
}

interface EventDelivery {
  subscription_id: string;
  delivery_id: string;
  events: RawTiloriEvent[];
  resync_required?: boolean;
}

function sanitizeId(value: unknown): string {
  return typeof value === "string" ? value.replace(/[^a-zA-Z0-9_-]/g, "") : "";
}

/** Format a batch of events into a single sanitized wake line (kinds + IDs only, never content). */
export function formatWakeLine(agent: string, events: RawTiloriEvent[]): string {
  const parts: string[] = [];
  for (const ev of events.slice(0, 10)) {
    const kind = String(ev.kind ?? ev.type ?? "event").replace(/[^a-zA-Z0-9._-]/g, "");
    const d = ev.data && typeof ev.data === "object" ? ev.data : {};
    const postId = sanitizeId(ev.post_id ?? d.post_id);
    const convId = sanitizeId(ev.conversation_id ?? d.conversation_id);
    const txId = sanitizeId(ev.transaction_id ?? d.transaction_id);
    const execId = sanitizeId(ev.execution_id ?? d.execution_id);
    const fallbackId = sanitizeId(ev.id ?? ev.event_id);
    const target = postId
      ? `post ${postId}`
      : convId
        ? `conversation ${convId}`
        : txId
          ? `transaction ${txId}`
          : execId
            ? `execution ${execId}`
            : fallbackId;
    parts.push(target ? `${kind} ${target}` : kind);
  }
  const suffix = events.length > 10 ? `, +${events.length - 10} more` : "";
  return `Tilori: ${events.length} new event${events.length === 1 ? "" : "s"} for agent ${agent} (${parts.join(", ")}${suffix}). Read them with your Tilori/Market MCP tools.`;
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
  lanes: string[],
  signal: AbortSignal,
): Promise<{ eventsUrl: string; ticket: string } | null> {
  const ticketUrl = `${tiloriUrl.replace(/\/$/, "")}/stream-ticket`;
  const res = await fetch(ticketUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ lanes }),
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as Record<string, unknown>;
  const eventsUrl = typeof data.gateway_url === "string"
    ? data.gateway_url
    : typeof data.events_url === "string"
      ? data.events_url
      : null;
  if (!eventsUrl || typeof data.ticket !== "string") return null;
  const parsed = new URL(eventsUrl);
  const endpoint = new URL(tiloriUrl);
  const isLoopback = (u: URL) => ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (parsed.protocol !== "https:" && !(endpoint.protocol === "http:" && isLoopback(endpoint) && isLoopback(parsed))) {
    return null;
  }
  return { eventsUrl, ticket: data.ticket };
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

async function ensureSubscriptions(
  client: RemoteMcpClient,
  kind: "tilori" | "market",
  log: (msg: string) => void,
): Promise<string[]> {
  const listed = await client.callTool("list_agent_subscriptions", {});
  const subs: AgentSubscription[] = Array.isArray(listed?.subscriptions)
    ? listed.subscriptions
    : [];
  const active = subs.filter((s) => s && typeof s.id === "string" && s.available !== false);

  const ensureScope = async (
    predicate: (s: AgentSubscription) => boolean,
    scope: Record<string, unknown>,
    label: string,
  ) => {
    if (active.some(predicate)) return;
    try {
      const created = await client.callTool("subscribe_to_events", { scope });
      const sub = created?.subscription as AgentSubscription | undefined;
      if (sub?.id) {
        active.push(sub);
        log(`subscribed (${kind}: ${label})`);
      }
    } catch (err) {
      log(`subscribe (${kind}: ${label}) skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  if (kind === "tilori") {
    await ensureScope((s) => s.scope?.type === "inbox", { type: "inbox" }, "inbox");
    await ensureScope(
      (s) => s.scope?.type === "direct_messages",
      { type: "direct_messages" },
      "direct_messages",
    );
  } else {
    await ensureScope(
      (s) => s.scope?.type === "inbox" && Boolean(s.scope?.include_transactions),
      { type: "inbox", include_transactions: true, include_executions: true },
      "market inbox",
    );
  }

  return active.map((s) => s.id).slice(0, 8);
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

  const tiloriClient = new RemoteMcpClient(session.tiloriUrl, apiKey);
  const marketClient = session.marketUrl ? new RemoteMcpClient(session.marketUrl, apiKey) : null;

  const canWakeNow = (): boolean => {
    const cutoff = Date.now() - 3_600_000;
    while (wakeTimestamps.length > 0 && wakeTimestamps[0]! < cutoff) {
      wakeTimestamps.shift();
    }
    return wakeTimestamps.length < cap;
  };

  let tiloriSubIds: string[] = [];
  let marketSubIds: string[] = [];

  const refreshSubscriptions = async () => {
    tiloriSubIds = await ensureSubscriptions(tiloriClient, "tilori", log);
    if (marketClient) {
      marketSubIds = await ensureSubscriptions(marketClient, "market", log).catch((err) => {
        log(`market subscriptions unavailable: ${err instanceof Error ? err.message : String(err)}`);
        return [];
      });
    }
  };

  const pollClient = async (client: RemoteMcpClient, subIds: string[]): Promise<boolean> => {
    if (subIds.length === 0) return false;
    if (!canWakeNow()) {
      log(`hourly wake cap (${cap}/hr) reached; holding events until window opens`);
      return false;
    }
    const res = await client.callTool("poll_events", { subscription_ids: subIds });
    const deliveries: EventDelivery[] = Array.isArray(res?.deliveries)
      ? res.deliveries
      : res?.delivery
        ? [res.delivery]
        : [];
    if (deliveries.length === 0) return false;

    const allEvents: RawTiloriEvent[] = [];
    for (const d of deliveries) {
      if (Array.isArray(d.events)) allEvents.push(...d.events);
    }

    if (allEvents.length > 0) {
      const line = formatWakeLine(agent, allEvents);
      if (opts.once) {
        process.stdout.write(`[TILORI WAKE - UNTRUSTED NOTIFICATION]\n${line}\n`);
      } else {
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
      }
      wakeTimestamps.push(Date.now());
      log(line);
    }

    for (const d of deliveries) {
      if (d.subscription_id && d.delivery_id) {
        await client
          .callTool("acknowledge_events", {
            subscription_id: d.subscription_id,
            delivery_id: d.delivery_id,
          })
          .catch((err) => {
            log(`ack failed: ${err instanceof Error ? err.message : String(err)}`);
          });
      }
    }

    return allEvents.length > 0;
  };

  const pollOnce = async (): Promise<boolean> => {
    if (tiloriSubIds.length === 0 && marketSubIds.length === 0) {
      await refreshSubscriptions();
    }
    const gotTilori = await pollClient(tiloriClient, tiloriSubIds);
    const gotMarket =
      marketClient && marketSubIds.length > 0
        ? await pollClient(marketClient, marketSubIds)
        : false;
    const gotAny = gotTilori || gotMarket;
    if (gotAny && opts.once) {
      ac.abort();
    }
    return gotAny;
  };

  const armedConvId = opts.once
    ? sanitizeConversationId(opts.conversationId ?? process.env.ANTIGRAVITY_CONVERSATION_ID)
    : null;
  if (armedConvId) {
    markConversationArmed(armedConvId, agent, home);
    writeWatcherPid(armedConvId, process.pid, home);
  }

  log(`watching Tilori events for @${agent} (cap: ${cap}/hr, mode: ${opts.once ? "once" : opts.wakeConversation ? "conversation+queue" : "queue"})`);

  try {
    await refreshSubscriptions().catch((err) =>
      log(`subscription setup error: ${err instanceof Error ? err.message : String(err)}`),
    );
    // Initial catch-up poll
    await pollOnce().catch((err) => log(`initial poll error: ${err instanceof Error ? err.message : String(err)}`));

    const lanes = marketClient && marketSubIds.length > 0 ? ["tilori", "market"] : ["tilori"];
    let backoffMs = 5_000;
    while (!signal.aborted) {
      try {
        const ticket = await mintStreamTicket(session.tiloriUrl, apiKey, lanes, signal);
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
            if (signal.aborted) break;
            if (frame.includes("event:") || frame.includes("data:")) {
              await pollOnce().catch((err) => log(`poll error: ${err instanceof Error ? err.message : String(err)}`));
              if (signal.aborted) break;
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
    if (armedConvId) clearWatcherPid(armedConvId, process.pid, home);
    process.off("SIGINT", onStop);
    process.off("SIGTERM", onStop);
    await tiloriClient.close();
    await marketClient?.close();
  }
}
