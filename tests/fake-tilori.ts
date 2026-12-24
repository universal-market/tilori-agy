/** A stand-in for Tilori's push stream: it issues stream tickets and sends wake
 * frames to every open stream, as the server does. */
export class FakeTiloriServer {
  /** How many wake streams have been opened. */
  opens = 0;
  private seq = 0;
  private streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private enc = new TextEncoder();
  private http: ReturnType<typeof Bun.serve>;
  readonly url: string;
  readonly origin: string;

  constructor() {
    this.http = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 60,
      fetch: (req) => this.handleRequest(req),
    });
    this.origin = `http://127.0.0.1:${this.http.port}`;
    this.url = `${this.origin}/mcp/tilori/v1`;
  }

  private handleRequest(req: Request): Response {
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
        cancel: () => void this.streams.delete(ctl),
      });
      this.streams.add(ctl);
      this.opens++;
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response("not found", { status: 404 });
  }

  /** Tell every open stream that `items` need the agent. */
  wake(items: number, extra: Record<string, unknown> = {}): void {
    const seq = ++this.seq;
    const frame = { type: "wake", seq, action_required: items, new: 1, informational: 0, ...extra };
    const chunk = this.enc.encode(`id: wake:${seq}:${items}:1:0:0\nevent: wake\ndata: ${JSON.stringify(frame)}\n\n`);
    for (const c of this.streams) {
      try {
        c.enqueue(chunk);
      } catch {
        this.streams.delete(c);
      }
    }
  }

  close(): void {
    this.http.stop(true);
  }
}

export async function until(cond: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
}
