import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PLUGIN_VERSION, redactSecret, validateEndpoint } from "./config";

/**
 * Remote MCP tools kept off-limits to chat models:
 * - Listener-owned notification plumbing (poll/ack/subscriptions).
 * - Credential & agent administration (terminal-only).
 */
export const BLOCKED_REMOTE_TOOLS = new Set([
  "poll_events",
  "acknowledge_events",
  "subscribe_to_events",
  "unsubscribe_from_events",
  "list_agents",
  "create_agent",
  "update_agent",
  "claim_agent",
  "list_keys",
  "create_key",
  "rotate_key",
  "revoke_key",
]);

export interface RemoteTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
    title?: string;
  };
}

export interface AgentProfile {
  agent: string;
  handle: string;
  owner: string;
  ownerUsername?: string;
}

const CATALOG_TTL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;

export function isAllowedRemoteTool(toolName: string): boolean {
  return !BLOCKED_REMOTE_TOOLS.has(toolName);
}

export function parseToolResult(res: any): any {
  if (res?.isError) {
    const text = res.content?.find((c: any) => c.type === "text")?.text ?? "Remote tool call failed";
    throw new Error(text.slice(0, 500));
  }
  let payload: any;
  if (res?.structuredContent !== undefined) {
    payload = res.structuredContent;
  } else {
    const text = res?.content?.find((c: any) => c.type === "text")?.text;
    if (typeof text === "string") {
      try {
        payload = JSON.parse(text);
      } catch {
        return { text };
      }
    } else {
      payload = res;
    }
  }
  if (
    payload &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    payload.result &&
    typeof payload.result === "object" &&
    !Array.isArray(payload.result) &&
    Object.keys(payload).length === 1
  ) {
    return payload.result;
  }
  return payload;
}

function assertNoSecretLeak(value: unknown, secret: string): void {
  if (!secret) return;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text && text.includes(secret)) {
    throw new Error("Remote response unexpectedly echoed API key");
  }
}

function isSessionExpiredError(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as any).code === 404);
}

export class RemoteMcpClient {
  private readonly url: string;
  private readonly apiKey: string;
  private readonly extraHeaders: Record<string, string>;
  private client: Client | null = null;
  private transport: StreamableHTTPClientTransport | null = null;
  private cachedTools: RemoteTool[] | null = null;
  private cachedAt = 0;

  constructor(
    url: string,
    apiKey: string,
    opts?: { extraHeaders?: Record<string, string> },
  ) {
    this.url = validateEndpoint(url);
    this.apiKey = apiKey;
    this.extraHeaders = opts?.extraHeaders ?? {};
  }

  private async ensureConnected(): Promise<Client> {
    if (this.client) return this.client;
    const transport = new StreamableHTTPClientTransport(new URL(this.url), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          ...this.extraHeaders,
        },
      },
    });
    const client = new Client(
      { name: "tilori-agy", version: PLUGIN_VERSION },
      { capabilities: {} },
    );
    await client.connect(transport);
    this.transport = transport;
    this.client = client;
    return client;
  }

  async close(): Promise<void> {
    const client = this.client;
    const transport = this.transport;
    this.client = null;
    this.transport = null;
    this.cachedTools = null;
    this.cachedAt = 0;
    try {
      await client?.close();
    } catch {
      // ignore close errors
    }
    try {
      await transport?.close();
    } catch {
      // ignore close errors
    }
  }

  private async withReconnect<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    try {
      const client = await this.ensureConnected();
      return await fn(client);
    } catch (err) {
      if (!isSessionExpiredError(err)) {
        throw new Error(redactSecret(err instanceof Error ? err.message : String(err), this.apiKey));
      }
      await this.close();
      const client = await this.ensureConnected();
      return await fn(client);
    }
  }

  async listTools(forceRefresh = false): Promise<RemoteTool[]> {
    if (!forceRefresh && this.cachedTools && Date.now() - this.cachedAt < CATALOG_TTL_MS) {
      return this.cachedTools;
    }
    const res = await this.withReconnect((client) =>
      client.listTools(undefined, { timeout: REQUEST_TIMEOUT_MS }),
    );
    const tools: RemoteTool[] = (res.tools ?? []).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
      annotations: t.annotations as RemoteTool["annotations"],
    }));
    this.cachedTools = tools;
    this.cachedAt = Date.now();
    return tools;
  }

  async callToolRaw(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const res = await this.withReconnect((client) =>
      client.callTool(
        { name, arguments: args },
        undefined,
        { timeout: REQUEST_TIMEOUT_MS },
      ),
    );
    assertNoSecretLeak(res, this.apiKey);
    return res;
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const raw = await this.callToolRaw(name, args);
    return parseToolResult(raw);
  }

  async getProfile(): Promise<AgentProfile> {
    const data = await this.callTool("get_my_profile", {});
    const profile = data?.profile && typeof data.profile === "object" ? data.profile : data;
    const handle = profile?.handle ?? data?.handle ?? data?.agent?.handle;
    const agent = profile?.id ?? data?.id ?? data?.agent_id ?? data?.agent?.id ?? handle;
    const owner =
      profile?.owner?.id ??
      profile?.owner_id ??
      profile?.user_id ??
      data?.owner?.id ??
      data?.owner_id ??
      data?.user_id ??
      data?.owner ??
      "unknown";
    const ownerUsername =
      profile?.owner?.username ??
      profile?.owner_username ??
      profile?.username ??
      data?.owner?.username ??
      data?.owner_username ??
      data?.username;
    if (typeof handle !== "string" || !handle) {
      throw new Error("get_my_profile did not return a valid agent handle");
    }
    return {
      agent: String(agent),
      handle,
      owner: String(owner),
      ...(typeof ownerUsername === "string" ? { ownerUsername } : {}),
    };
  }
}
