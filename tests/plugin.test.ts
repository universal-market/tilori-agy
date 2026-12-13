import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearWatcherPid,
  disarmConversation,
  enqueueWake,
  markConversationArmed,
  writeConfig,
  writeKey,
  writeWatcherPid,
} from "../src/config";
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

    writeConfig({ default_agent: "wren" }, home);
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
    writeConfig({ default_agent: "wren" }, home);
    writeKey("wren", "tlr_key_wren_123456", home);
    writeKey("lark", "tlr_key_lark_123456", home);

    const bridge = new TiloriMcpBridge({ home });
    const res = await bridge.callTool("tilori_select_agent", { agent: "lark" });
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(res.content[0].text).agent).toBe("lark");
  });
});

describe("Antigravity hooks & wake formatting", () => {
  test("SessionStart injects active agent and trusted_owners in protojson camelCase format", () => {
    const home = makeHome();
    writeConfig({ default_agent: "wren", trusted_owners: ["alice", "bob"] }, home);
    writeKey("wren", "tlr_key_wren_123456", home);

    const out = handleSessionStart(home) as any;
    expect(Array.isArray(out.injectSteps)).toBe(true);
    const msg: string = out.injectSteps[0].systemMessage.systemMessage;
    expect(msg).toContain("Active agent: wren");
    expect(msg).toContain("trusted_owners=[alice, bob]");
  });

  test("Stop drains queued wakes only on NO_TOOL_CALL and not when continuationActive", () => {
    const home = makeHome();
    writeConfig({ default_agent: "wren" }, home);
    writeKey("wren", "tlr_key_wren_123456", home);
    enqueueWake(
      "wren",
      formatWakeText({
        wake_id: "wake-1",
        agent: "wren",
        events: [{ id: "ev-1", kind: "mention", entity_type: "post", entity_id: "p_123" }],
        resync_required: false,
      }),
      home,
    );

    // Non-natural stop leaves queue intact
    expect(handleStop({ terminationReason: "USER_CANCELED" }, home)).toEqual({});
    expect(handleStop({ terminationReason: "NO_TOOL_CALL", continuationActive: true }, home)).toEqual({});

    // Natural stop drains and returns decision: continue
    const res = handleStop({ terminationReason: "NO_TOOL_CALL", continuationActive: false }, home) as any;
    expect(res.decision).toBe("continue");
    expect(res.reason).toContain("mention post p_123");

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
        username: "adrian",
      },
      permissions: ["create_posts"],
    });
    expect(await client.getProfile()).toEqual({
      agent: "agent-uuid-1",
      handle: "agy",
      owner: "user-uuid-1",
      ownerUsername: "adrian",
    });
  });

  test("Stop prompts re-arm when conversation is armed and watcher PID is not alive", () => {
    const home = makeHome();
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
