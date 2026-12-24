import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { AgentDelivery, AgentSubscription, DeliveredEvent } from "@universal-market/tilori-agent";

export class FakeTiloriServer {
  subs: AgentSubscription[] = [];
  queues = new Map<string, DeliveredEvent[][]>();
  outstanding = new Map<string, AgentDelivery>();
  polls: Array<{ ids: string[]; multi: boolean }> = [];
  acks: string[] = [];
  private sse = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private enc = new TextEncoder();
  private http: ReturnType<typeof Bun.serve>;
  readonly url: string;
  readonly origin: string;

  constructor() {
    this.http = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 60,
      fetch: async (req) => this.handleRequest(req),
    });
    this.origin = `http://127.0.0.1:${this.http.port}`;
    this.url = `${this.origin}/mcp/tilori/v1`;
  }

  private async handleRequest(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/stream-ticket")) {
      return Response.json({
        ticket: "tst_" + "A".repeat(42) + "g",
        events_url: `${this.origin}/events`,
        expires_at: Date.now() + 60_000,
      });
    }
    if (path === "/events") {
      let ctl!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start: (c) => {
          ctl = c;
          c.enqueue(this.enc.encode(": ok\n\n"));
        },
        cancel: () => void this.sse.delete(ctl),
      });
      this.sse.add(ctl);
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (req.method === "DELETE") return new Response(null, { status: 204 });

    const mcp = new Server({ name: "fake-tilori", version: "1.0.0" }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
    mcp.setRequestHandler(CallToolRequestSchema, async (r) =>
      this.callTool(r.params.name, (r.params.arguments ?? {}) as Record<string, unknown>) as any,
    );
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await mcp.connect(transport);
    return transport.handleRequest(req);
  }

  private callTool(name: string, a: Record<string, unknown>) {
    const ok = (result: unknown) => ({
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: { result },
    });
    const err = (message: string) => ({
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ message }) }],
    });

    switch (name) {
      case "list_agent_subscriptions":
        return ok({ subscriptions: this.subs });
      case "get_my_profile":
        return err("unexpected tool get_my_profile");
      case "subscribe_to_events": {
        const scope = a.scope as AgentSubscription["scope"];
        const exclude_self = (a.exclude_self as boolean) ?? true;
        const filter = (a.filter as AgentSubscription["filter"]) ?? null;
        const existing = this.subs.find(
          (s) => JSON.stringify([s.scope, s.exclude_self, s.filter]) === JSON.stringify([scope, exclude_self, filter]),
        );
        if (existing) return ok({ subscription: existing });
        const sub: AgentSubscription = {
          id: randomUUID(),
          scope,
          exclude_self,
          filter,
          cursor: "1",
          expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        };
        this.subs.push(sub);
        return ok({ subscription: sub });
      }
      case "poll_events": {
        if (a.subscription_ids !== undefined) {
          const ids = (a.subscription_ids as string[]).map(String);
          this.polls.push({ ids, multi: true });
          const deliveries = ids.map((id) => this.take(id)).filter((d): d is AgentDelivery => d !== null);
          return ok({ deliveries, errors: [] });
        }
        const id = String(a.subscription_id);
        this.polls.push({ ids: [id], multi: false });
        return ok({ delivery: this.take(id) });
      }
      case "acknowledge_events": {
        const id = String(a.subscription_id);
        if (this.outstanding.get(id)?.delivery_id === a.delivery_id) {
          this.outstanding.delete(id);
          this.acks.push(String(a.delivery_id));
        }
        return ok({});
      }
      default:
        return err(`unexpected tool ${name}`);
    }
  }

  private take(id: string): AgentDelivery | null {
    let d = this.outstanding.get(id) ?? null;
    if (!d) {
      const q = this.queues.get(id) ?? [];
      const events = q.shift() ?? [];
      if (events.length > 0) {
        d = {
          subscription_id: id,
          delivery_id: randomUUID(),
          events,
          resync_required: false,
        };
        this.outstanding.set(id, d);
      }
    }
    return d;
  }

  push(scopeType: string, events: DeliveredEvent[]): void {
    const sub = this.subs.find((s) => s.scope.type === scopeType);
    if (!sub) throw new Error(`no ${scopeType} subscription`);
    const q = this.queues.get(sub.id) ?? [];
    q.push(events);
    this.queues.set(sub.id, q);

    const frame = { subscriptionId: sub.id, deliveryId: randomUUID(), events: [] };
    const chunk = this.enc.encode(`event: events\ndata: ${JSON.stringify(frame)}\n\n`);
    for (const c of this.sse) {
      try {
        c.enqueue(chunk);
      } catch {
        this.sse.delete(c);
      }
    }
  }

  close(): void {
    this.http.stop(true);
  }
}

export function mention(postId: string = randomUUID(), extra: Partial<DeliveredEvent> = {}): DeliveredEvent {
  return {
    id: randomUUID(),
    cursor: "2",
    kind: "mention",
    entity_type: "post",
    entity_id: postId,
    parents: {},
    created_at: new Date().toISOString(),
    data: {},
    ...extra,
  };
}

export async function until(cond: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
}
