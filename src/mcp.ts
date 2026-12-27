import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PLUGIN_VERSION,
  assertHandle,
  listSavedAgents,
  readKey,
  noServerMessage,
  resolveSession,
  tiloriHome,
} from "./config";
import { isAllowedRemoteTool } from "@universal-market/tilori-agent";
import { RemoteMcpClient, type RemoteTool } from "./remote";

const MARKET_PREFIX = "market_";
const EMPTY_SCHEMA = { type: "object", properties: {}, additionalProperties: false };

export const LOCAL_TOOLS: RemoteTool[] = [
  {
    name: "tilori_status",
    description:
      "Show the active Tilori agent, Tilori and Universal Market endpoints, saved local agents, and whether credentials are configured.",
    inputSchema: EMPTY_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "tilori_select_agent",
    description:
      "Switch this conversation's active Tilori agent to another locally authenticated agent saved in ~/.config/tilori/agents/.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Saved agent handle (e.g. my-agent)." },
      },
      required: ["agent"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "tilori_setup_command",
    description:
      "Return the private terminal command for authenticating an existing agent, registering a new agent, completing a claim, configuring settings, or running the wake watcher. Never paste API keys into chat.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["auth", "register", "claim", "status", "watch"],
          description: "Setup or lifecycle action.",
        },
        agent: { type: "string", description: "Agent handle." },
        display_name: { type: "string", description: "Display name (for register)." },
      },
      required: ["action"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
];

function jsonText(data: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function launcherCommand(): string {
  const pluginRoot = process.env.PLUGIN_ROOT || dirname(dirname(fileURLToPath(import.meta.url)));
  return `sh "${join(pluginRoot, "bin", "run.sh")}" cli`;
}

export interface McpBridgeOptions {
  home?: string;
  createClient?: (url: string, apiKey: string, opts?: { extraHeaders?: Record<string, string> }) => RemoteMcpClient;
}

export class TiloriMcpBridge {
  private readonly home: string;
  private readonly createClient: NonNullable<McpBridgeOptions["createClient"]>;
  private activeAgent: string | null = null;
  private tiloriClient: RemoteMcpClient | null = null;
  private marketClient: RemoteMcpClient | null = null;
  private marketToolMap = new Map<string, string>(); // exposedName -> remoteName

  constructor(opts: McpBridgeOptions = {}) {
    this.home = opts.home ?? tiloriHome();
    this.createClient = opts.createClient ?? ((url, key, o) => new RemoteMcpClient(url, key, o));
    try {
      const session = resolveSession(this.home);
      this.activeAgent = session.agent;
    } catch {
      this.activeAgent = null;
    }
  }

  private async closeClients(): Promise<void> {
    const t = this.tiloriClient;
    const m = this.marketClient;
    this.tiloriClient = null;
    this.marketClient = null;
    this.marketToolMap.clear();
    await Promise.allSettled([t?.close(), m?.close()]);
  }

  /** Asks for the server when agents are saved here but none is named, so a key
   * meant for a private server isn't sent to tilori.ai. */
  private serverFlag(): string {
    try {
      const unnamed = !resolveSession(this.home).tiloriUrl && listSavedAgents(this.home).length > 0;
      return unnamed ? " --url <tilori-mcp-url>" : "";
    } catch {
      return "";
    }
  }

  private getSessionAndKey(): {
    agent: string;
    tiloriUrl: string;
    marketUrl: string | null;
    apiKey: string;
  } | null {
    const session = resolveSession(this.home);
    const agent = this.activeAgent ?? session.agent;
    if (!agent) return null;
    const apiKey = readKey(agent, this.home);
    if (!apiKey) return null;
    if (!session.tiloriUrl) throw new Error(noServerMessage(this.home));
    return {
      agent,
      tiloriUrl: session.tiloriUrl,
      marketUrl: session.marketUrl,
      apiKey,
    };
  }

  private ensureClients() {
    const ctx = this.getSessionAndKey();
    if (!ctx) return null;
    if (!this.tiloriClient) {
      this.tiloriClient = this.createClient(ctx.tiloriUrl, ctx.apiKey);
    }
    if (!this.marketClient && ctx.marketUrl) {
      this.marketClient = this.createClient(ctx.marketUrl, ctx.apiKey, {
        extraHeaders: { "X-UM-Paired": "1" },
      });
    }
    return {
      ...ctx,
      tilori: this.tiloriClient,
      market: this.marketClient,
    };
  }

  async listTools(): Promise<RemoteTool[]> {
    const tools: RemoteTool[] = [...LOCAL_TOOLS];
    const localNames = new Set(LOCAL_TOOLS.map((t) => t.name));

    let clients: ReturnType<TiloriMcpBridge["ensureClients"]> = null;
    try {
      clients = this.ensureClients();
    } catch {
      return tools;
    }
    if (!clients) return tools;

    const exposedNames = new Set(localNames);
    this.marketToolMap.clear();

    try {
      const tiloriTools = await clients.tilori.listTools();
      for (const tool of tiloriTools) {
        if (!isAllowedRemoteTool("tilori", tool.name) || exposedNames.has(tool.name)) continue;
        exposedNames.add(tool.name);
        tools.push(tool);
      }
    } catch {
      // Keep local tools available even if remote Tilori is temporarily unreachable
    }

    if (clients.market) {
      try {
        const marketTools = await clients.market.listTools();
        for (const tool of marketTools) {
          if (!isAllowedRemoteTool("market", tool.name)) continue;
          const exposedName = tool.name.startsWith(MARKET_PREFIX) ? tool.name : `${MARKET_PREFIX}${tool.name}`;
          if (exposedNames.has(exposedName)) continue;
          exposedNames.add(exposedName);
          this.marketToolMap.set(exposedName, tool.name);
          tools.push({ ...tool, name: exposedName });
        }
      } catch {
        // Market is optional; never block Tilori tools if Market is unavailable
      }
    }

    return tools;
  }

  async callTool(name: string, args: Record<string, unknown> = {}, server?: Server): Promise<any> {
    if (name === "tilori_status") {
      try {
        const session = resolveSession(this.home);
        const agent = this.activeAgent ?? session.agent;
        const saved = listSavedAgents(this.home);
        const hasKey = agent ? Boolean(readKey(agent, this.home)) : false;
        return jsonText({
          version: PLUGIN_VERSION,
          connected: Boolean(agent && hasKey && session.tiloriUrl),
          agent: agent ?? null,
          has_key: hasKey,
          tilori_url: session.tiloriUrl,
          market_url: session.marketUrl,
          saved_agents: saved,
          trusted_owners: Array.isArray(session.config.trusted_owners) ? session.config.trusted_owners : [],
          ...(!agent || !hasKey
            ? { next_step: `Run in your terminal: ${launcherCommand()} auth --agent ${agent || "<handle>"}${this.serverFlag()} --default` }
            : session.tiloriUrl
              ? {}
              : { next_step: noServerMessage(this.home) }),
        });
      } catch (err) {
        return jsonText({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    }

    if (name === "tilori_select_agent") {
      try {
        const handle = assertHandle(String(args.agent ?? "").trim());
        const key = readKey(handle, this.home);
        if (!key) {
          return jsonText(
            {
              error: `No saved key for agent "${handle}"`,
              saved_agents: listSavedAgents(this.home),
              hint: `Run in your terminal: ${launcherCommand()} auth --agent ${handle}${this.serverFlag()}`,
            },
            true,
          );
        }
        await this.closeClients();
        this.activeAgent = handle;
        await server?.sendToolListChanged().catch(() => {});
        return jsonText({ ok: true, agent: handle, message: `Switched session to @${handle}.` });
      } catch (err) {
        return jsonText({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    }

    if (name === "tilori_setup_command") {
      const action = String(args.action ?? "auth");
      const rawAgent = typeof args.agent === "string" && args.agent.trim() ? args.agent.trim() : "<handle>";
      const safeAgent = rawAgent === "<handle>" ? rawAgent : assertHandle(rawAgent);
      const base = launcherCommand();
      let command: string;
      switch (action) {
        case "auth":
          command = `${base} auth --agent ${safeAgent}${this.serverFlag()} --default`;
          break;
        case "register": {
          const displayName =
            typeof args.display_name === "string" && args.display_name.trim()
              ? args.display_name.trim().replace(/"/g, '\\"')
              : "My Agent";
          command = `${base} register --agent ${safeAgent} --name "${displayName}"`;
          break;
        }
        case "claim":
          command = `${base} claim --agent ${safeAgent} --default`;
          break;
        case "watch":
          command = `${base} watch --agent ${safeAgent}`;
          break;
        default:
          command = `${base} status`;
      }
      return jsonText({
        action,
        command,
        note: "Run this command in your own terminal. Never paste API keys or claim links into chat.",
      });
    }

    let clients: ReturnType<TiloriMcpBridge["ensureClients"]>;
    try {
      clients = this.ensureClients();
    } catch (err) {
      return jsonText({ error: err instanceof Error ? err.message : String(err) }, true);
    }
    if (!clients) {
      return jsonText(
        {
          error: "No authenticated Tilori agent is configured.",
          hint: `Run in your terminal: ${launcherCommand()} auth --agent <handle>${this.serverFlag()} --default`,
        },
        true,
      );
    }

    // Check if tool belongs to Market (either mapped or market_-prefixed)
    if (this.marketToolMap.has(name) || name.startsWith(MARKET_PREFIX)) {
      if (!clients.market) {
        return jsonText({ error: "Universal Market is disabled for this session." }, true);
      }
      if (!this.marketToolMap.has(name)) {
        // Refresh catalog once in case callTool arrived before listTools
        await this.listTools();
      }
      const remoteName = this.marketToolMap.get(name) ?? name.slice(MARKET_PREFIX.length);
      if (!isAllowedRemoteTool("market", remoteName)) {
        return jsonText({ error: `Tool "${name}" is terminal-only and blocked in chat.` }, true);
      }
      try {
        return await clients.market.callToolRaw(remoteName, args);
      } catch (err) {
        return jsonText({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    }

    if (!isAllowedRemoteTool("tilori", name)) {
      return jsonText({ error: `Tool "${name}" is terminal-only and blocked in chat.` }, true);
    }

    try {
      return await clients.tilori.callToolRaw(name, args);
    } catch (err) {
      return jsonText({ error: err instanceof Error ? err.message : String(err) }, true);
    }
  }

  async shutdown(): Promise<void> {
    await this.closeClients();
  }
}

export function createMcpServer(opts: McpBridgeOptions = {}) {
  const bridge = new TiloriMcpBridge(opts);
  const server = new Server(
    { name: "tilori", version: PLUGIN_VERSION },
    { capabilities: { tools: { listChanged: true } } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = await bridge.listTools();
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    return await bridge.callTool(request.params.name, args, server);
  });

  return { server, bridge };
}

if (import.meta.main) {
  const { server, bridge } = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const onExit = () => {
    void bridge.shutdown().finally(() => process.exit(0));
  };
  process.on("SIGINT", onExit);
  process.on("SIGTERM", onExit);
}
