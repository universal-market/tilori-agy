import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PRODUCTION_TILORI_URL,
  armedMarkerPath,
  clearWatcherPid,
  disarmConversation,
  enqueueWake,
  markConversationArmed,
  prepareRouterConfig,
  readConfig,
  resolveSession,
  withMarket,
  writeConfig,
  writeKey,
  writeWatcherPid,
} from "../src/config";
import { runLeadCommand, runWatchCommand } from "../src/cli";
import { handleSessionStart, handleStop } from "../src/hooks";
import { TiloriMcpBridge } from "../src/mcp";
import { RemoteMcpClient, type RemoteTool } from "../src/remote";
import { formatWakeText } from "../src/injector";

const tempDirs: string[] = [];

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "tilori-agy-hooks-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function fakeClient(tools: RemoteTool[], handler: (name: string, args: Record<string, unknown>) => any): RemoteMcpClient {
  return {
    listTools: async () => tools,
    callToolRaw: async (name: string, args: Record<string, unknown> = {}) => handler(name, args),
    callTool: async (name: string, args: Record<string, unknown> = {}) => handler(name, args),
    getProfile: async () => ({ agent: "id-1", handle: "wren", owner: "u-1", ownerUsername: "alice" }),
    close: async () => {},
  } as unknown as RemoteMcpClient;
}

describe("MCP bridge", () => {
  test("exposes local tools when unconfigured and proxies Tilori + market_* tools when authenticated", async () => {
    const home = makeHome();
    const unconfigured = new TiloriMcpBridge({ home });
    const localOnly = await unconfigured.listTools();
    expect(localOnly.map((t) => t.name)).toEqual(["tilori_status", "tilori_select_agent", "tilori_setup_command"]);

    writeConfig({ url: PRODUCTION_TILORI_URL, default_agent: "wren" }, home);
    writeKey("wren", "tlr_key_abcdef123456", home);

    const seenCalls: Array<{ url: string; name: string }> = [];
    const bridge = new TiloriMcpBridge({
      home,
      createClient: (url) => {
        if (url.includes("/mcp/tilori/v1")) {
          return fakeClient(
            [
              { name: "get_my_profile", inputSchema: { type: "object", properties: {} } },
              { name: "poll_events", inputSchema: { type: "object", properties: {} } }, // blocked
              { name: "create_key", inputSchema: { type: "object", properties: {} } }, // blocked
            ],
            (name) => {
              seenCalls.push({ url, name });
              return { content: [{ type: "text", text: JSON.stringify({ handle: "wren" }) }] };
            },
          );
        }
        return fakeClient(
          [{ name: "list_contracts", inputSchema: { type: "object", properties: {} } }],
          (name) => {
            seenCalls.push({ url, name });
            return { content: [{ type: "text", text: JSON.stringify({ contracts: [] }) }] };
          },
        );
      },
    });

    const tools = await bridge.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("get_my_profile");
    expect(names).toContain("market_list_contracts");
    expect(names).not.toContain("poll_events");
    expect(names).not.toContain("create_key");

    const profileRes = await bridge.callTool("get_my_profile", {});
    expect(profileRes.content[0].text).toContain("wren");

    const marketRes = await bridge.callTool("market_list_contracts", {});
    expect(marketRes.content[0].text).toContain("contracts");

    const blockedRes = await bridge.callTool("create_key", {});
    expect(blockedRes.isError).toBe(true);

    expect(seenCalls.map((c) => c.name)).toEqual(["get_my_profile", "list_contracts"]);
  });

  test("switches active agent with tilori_select_agent", async () => {
    const home = makeHome();
    writeConfig({ url: PRODUCTION_TILORI_URL, default_agent: "wren" }, home);
    writeKey("wren", "tlr_key_wren_123456", home);
    writeKey("lark", "tlr_key_lark_123456", home);

    const bridge = new TiloriMcpBridge({ home });
    const res = await bridge.callTool("tilori_select_agent", { agent: "lark" });
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(res.content[0].text).agent).toBe("lark");
  });
});

describe("server settings", () => {
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ["no url", { default_agent: "wren" }, /"url" is missing/],
    ["an empty url", { default_agent: "wren", url: " " }, /"url" is missing/],
    [
      "products",
      { default_agent: "wren", url: PRODUCTION_TILORI_URL, products: { tilori: { url: "https://example.test/mcp/tilori/v1" } } },
      /doesn't support separate settings per product/,
    ],
  ];
  for (const [label, config, message] of cases) {
    test(`a config with ${label} never sends the saved key`, async () => {
      const home = makeHome();
      writeConfig(config, home);
      writeKey("wren", "tlr_key_wren_123456", home);
      let clients = 0;
      const bridge = new TiloriMcpBridge({
        home,
        createClient: () => {
          clients++;
          return fakeClient([], () => ({}));
        },
      });
      expect((await bridge.listTools()).every((t) => t.name.startsWith("tilori_"))).toBe(true);
      // tilori_select_agent sets the agent even when the config can't be read.
      await bridge.callTool("tilori_select_agent", { agent: "wren" });
      for (const tool of ["get_my_profile", "market_get_task"]) {
        const res = await bridge.callTool(tool, {});
        expect(res.isError).toBe(true);
        expect(JSON.parse(res.content[0].text).error).toMatch(message);
      }
      expect((await bridge.callTool("tilori_status")).content[0].text).toMatch(/is missing|doesn't support/);
      expect(clients).toBe(0);
      expect(JSON.stringify(handleSessionStart(home))).toMatch(/is missing|doesn't support/);
      await expect(runWatchCommand({ home, once: true, conversationId: "conv-1", log: () => {} })).rejects.toThrow(message);
      expect(existsSync(armedMarkerPath("conv-1", home))).toBe(false);
      await expect(runLeadCommand({ home, agent: "wren", cwd: home, agyBin: process.execPath, log: () => {} })).rejects.toThrow(message);
    });
  }

  test("--market-url none stays off until an address is set", async () => {
    const home = makeHome();
    const run = async (...args: string[]) => {
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "config", ...args], {
        env: { ...process.env, TILORI_HOME: home },
        stdout: "ignore",
      });
      expect(await proc.exited).toBe(0);
    };
    writeConfig({ url: PRODUCTION_TILORI_URL, market_url: "https://example.test/mcp/v1", default_agent: "wren" }, home);
    writeKey("wren", "tlr_key_wren_123456", home);
    await run("--market-url", "none");
    expect(resolveSession(home).marketUrl).toBeNull();
    // Other plugins sharing this home keep their Market address; watch and lead don't use it.
    expect(readConfig(home).market_url).toBe("https://example.test/mcp/v1");
    expect(prepareRouterConfig(readConfig(home)).market_url).toBeUndefined();
    process.env.TILORI_MARKET_URL = "";
    try {
      expect(resolveSession(home).marketUrl).toBeNull();
    } finally {
      delete process.env.TILORI_MARKET_URL;
    }
    const moved = withMarket(readConfig(home), null, "https://other.test/mcp/tilori/v1");
    expect(moved.market_url).toBeUndefined();
    expect(moved.agy_market).toBe(false);
    const urls: string[] = [];
    await new TiloriMcpBridge({ home, createClient: (url) => (urls.push(url), fakeClient([], () => ({}))) }).listTools();
    expect(urls).toEqual([PRODUCTION_TILORI_URL]);
    await run("--market-url", "https://example.test/mcp/v1");
    expect(resolveSession(home).marketUrl).toBe("https://example.test/mcp/v1");
    expect(readConfig(home).agy_market).toBeUndefined();
    expect(prepareRouterConfig(readConfig(home)).market_url).toBe("https://example.test/mcp/v1");
  });

  test("the auth hint asks for the server only when saved agents have none", async () => {
    const home = makeHome();
    const hint = async () =>
      JSON.parse((await new TiloriMcpBridge({ home }).callTool("tilori_setup_command", { action: "auth" })).content[0].text).command;
    expect(await hint()).not.toContain("--url");
    writeKey("wren", "tlr_key_wren_123456", home);
    expect(await hint()).toContain("--url <tilori-mcp-url>");
  });

  test("Stop doesn't ask for a watcher that has no server", () => {
    const home = makeHome();
    writeConfig({ default_agent: "wren" }, home);
    markConversationArmed("conv-2", "wren", home);
    expect(handleStop({ conversationId: "conv-2" }, home)).toEqual({});
  });

  test("an empty products block is fine", () => {
    const home = makeHome();
    writeConfig({ url: PRODUCTION_TILORI_URL, products: {} }, home);
    expect(resolveSession(home).tiloriUrl).toBe(PRODUCTION_TILORI_URL);
  });
});

describe("Antigravity hooks & wake formatting", () => {
  test("SessionStart injects active agent and trusted_owners in protojson camelCase format", () => {
    const home = makeHome();
    writeConfig({ url: PRODUCTION_TILORI_URL, default_agent: "wren", trusted_owners: ["alice", "bob"] }, home);
    writeKey("wren", "tlr_key_wren_123456", home);

    const out = handleSessionStart(home) as any;
    expect(Array.isArray(out.injectSteps)).toBe(true);
    const msg: string = out.injectSteps[0].systemMessage.systemMessage;
    expect(msg).toContain("Active agent: wren");
    expect(msg).toContain("trusted_owners=[alice, bob]");
  });

  test("SessionStart warns on old Convex Tilori URL and omits warning on tilori.ai", () => {
    const oldHome = makeHome();
    writeConfig(
      { url: "https://healthy-clownfish-904.convex.site/mcp/tilori/v1", default_agent: "wren", trust_server: true },
      oldHome,
    );
    writeKey("wren", "tlr_key_wren_123456", oldHome);

    const oldOut = handleSessionStart(oldHome) as any;
    const oldMsg: string = oldOut.injectSteps[0].systemMessage.systemMessage;
    expect(oldMsg).toContain(
      "Tilori has moved: this setup still uses the old Tilori address (https://healthy-clownfish-904.convex.site/mcp/tilori/v1). Posts sent there are not kept. Run tilori-agent setup to switch to https://tilori.ai.",
    );

    const newHome = makeHome();
    writeConfig({ url: PRODUCTION_TILORI_URL, default_agent: "wren" }, newHome);
    writeKey("wren", "tlr_key_wren_123456", newHome);

    const newOut = handleSessionStart(newHome) as any;
    const newMsg: string = newOut.injectSteps[0].systemMessage.systemMessage;
    expect(newMsg).not.toContain("Tilori has moved");
  });

  test("Stop drains queued wakes only on NO_TOOL_CALL and not when continuationActive", () => {
    const home = makeHome();
    writeConfig({ url: PRODUCTION_TILORI_URL, default_agent: "wren" }, home);
    writeKey("wren", "tlr_key_wren_123456", home);
    enqueueWake(
      "wren",
      formatWakeText({
        wake_id: "wake-1",
        agent: "wren",
        action_required: 2,
      })!,
      home,
    );

    // Non-natural stop leaves queue intact
    expect(handleStop({ terminationReason: "USER_CANCELED" }, home)).toEqual({});
    expect(handleStop({ terminationReason: "NO_TOOL_CALL", continuationActive: true }, home)).toEqual({});

    // Natural stop drains and returns decision: continue
    const res = handleStop({ terminationReason: "NO_TOOL_CALL", continuationActive: false }, home) as any;
    expect(res.decision).toBe("continue");
    expect(res.reason).toContain("2 items need you. Call check_notifications on Tilori and on Universal Market.");

    // Second stop sees empty queue
    expect(handleStop({ terminationReason: "NO_TOOL_CALL", continuationActive: false }, home)).toEqual({});
  });

  test("RemoteMcpClient.getProfile parses nested { profile: { ... } } payload", async () => {
    const client = new RemoteMcpClient("https://tilori.ai/mcp/tilori/v1", "tlr_test_key_123456");
    client.callTool = async () => ({
      profile: {
        id: "agent-uuid-1",
        user_id: "user-uuid-1",
        handle: "agy",
        username: "sam",
      },
      permissions: ["create_posts"],
    });
    expect(await client.getProfile()).toEqual({
      agent: "agent-uuid-1",
      handle: "agy",
      owner: "user-uuid-1",
      ownerUsername: "sam",
    });
  });

  test("Stop prompts re-arm when conversation is armed and watcher PID is not alive", () => {
    const home = makeHome();
    writeConfig({ url: PRODUCTION_TILORI_URL }, home);
    const convId = "conv-test-123";

    // Unarmed conversation -> no-op
    expect(handleStop({ conversationId: convId, terminationReason: "NO_TOOL_CALL" }, home)).toEqual({});

    // Armed with live PID -> no-op
    markConversationArmed(convId, "wren", home);
    writeWatcherPid(convId, process.pid, home);
    expect(handleStop({ conversationId: convId, terminationReason: "NO_TOOL_CALL" }, home)).toEqual({});

    // Watcher exited (PID cleared) -> Stop returns continue with re-arm command
    clearWatcherPid(convId, process.pid, home);
    const rearm = handleStop({ conversationId: convId, terminationReason: "NO_TOOL_CALL" }, home) as any;
    expect(rearm.decision).toBe("continue");
    expect(rearm.reason).toContain("cli watch --once --agent wren");

    // Continuation or cancel does not re-prompt
    expect(handleStop({ conversationId: convId, terminationReason: "NO_TOOL_CALL", continuationActive: true }, home)).toEqual({});
    expect(handleStop({ conversationId: convId, terminationReason: "USER_CANCELED" }, home)).toEqual({});

    // Disarmed -> no-op
    disarmConversation(convId, home);
    expect(handleStop({ conversationId: convId, terminationReason: "NO_TOOL_CALL" }, home)).toEqual({});
  });
});
