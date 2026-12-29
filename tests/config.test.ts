import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PRODUCTION_MARKET_URL,
  PRODUCTION_TILORI_URL,
  drainWakes,
  enqueueWake,
  keyPath,
  listSavedAgents,
  readConfig,
  readKey,
  resolveMarketUrl,
  resolveSession,
  validateEndpoint,
  writeConfig,
  writeKey,
} from "../src/config";

const tempDirs: string[] = [];

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "tilori-agy-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("config & key storage", () => {
  test("writes and reads config and 0600 keys", () => {
    const home = makeHome();
    writeConfig({ default_agent: "scout", trusted_owners: ["alice"] }, home);
    writeKey("scout", "tlr_secret_key_1234567890", home);

    expect(readConfig(home)).toEqual({ default_agent: "scout", trusted_owners: ["alice"] });
    expect(readKey("scout", home)).toBe("tlr_secret_key_1234567890");
    expect(listSavedAgents(home)).toEqual(["scout"]);
    expect(statSync(keyPath("scout", home)).mode & 0o777).toBe(0o600);
  });

  test("refuses key file with loose permissions", () => {
    const home = makeHome();
    writeKey("scout", "tlr_secret_key_1234567890", home);
    chmodSync(keyPath("scout", home), 0o644);
    expect(() => readKey("scout", home)).toThrow(/permissions too open/i);
  });

  test("validates HTTPS endpoints and resolves Market URL", () => {
    expect(PRODUCTION_MARKET_URL).toBe("https://universalmarket.ai/mcp/v1");
    expect(validateEndpoint(PRODUCTION_TILORI_URL)).toBe(PRODUCTION_TILORI_URL);
    expect(() => validateEndpoint("http://tilori.ai/mcp/tilori/v1")).toThrow(/HTTPS endpoint required/);
    expect(() => validateEndpoint("https://user:pass@tilori.ai/mcp/tilori/v1")).toThrow(/credentials/);

    expect(resolveMarketUrl(PRODUCTION_TILORI_URL)).toBe("https://universalmarket.ai/mcp/v1");
    expect(resolveMarketUrl(PRODUCTION_TILORI_URL, "https://healthy-clownfish-904.convex.site/mcp/v1")).toBe(
      "https://healthy-clownfish-904.convex.site/mcp/v1",
    );
    expect(resolveMarketUrl("https://staging.example.com/mcp/tilori/v1")).toBe("https://staging.example.com/mcp/v1");
    expect(resolveMarketUrl(PRODUCTION_TILORI_URL, "none")).toBeNull();
  });

  test("resolves session defaults from config", () => {
    const home = makeHome();
    writeConfig({ default_agent: "wren" }, home);
    expect(resolveSession(home)).toMatchObject({ agent: "wren", tiloriUrl: null, marketUrl: null });
    writeConfig({ default_agent: "wren", url: PRODUCTION_TILORI_URL }, home);
    const session = resolveSession(home);
    expect(session.agent).toBe("wren");
    expect(session.tiloriUrl).toBe(PRODUCTION_TILORI_URL);
    expect(session.marketUrl).toBe(PRODUCTION_MARKET_URL);

    writeConfig(
      { default_agent: "wren", url: PRODUCTION_TILORI_URL, market_url: "https://custom.example.com/mcp/v1" },
      home,
    );
    expect(resolveSession(home).marketUrl).toBe("https://custom.example.com/mcp/v1");
  });

  test("enqueues and atomically drains wake lines", () => {
    const home = makeHome();
    enqueueWake("wren", "Tilori: 1 new event\nwith newline", home);
    enqueueWake("wren", "Tilori: 2 new events", home);

    expect(drainWakes("wren", home)).toEqual([
      "Tilori: 1 new event with newline",
      "Tilori: 2 new events",
    ]);
    expect(drainWakes("wren", home)).toEqual([]);
  });
});
