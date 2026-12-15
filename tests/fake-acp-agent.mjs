#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const stateDir = process.env.FAKE_ACP_DIR;
if (!stateDir) {
  process.stderr.write("FAKE_ACP_DIR is required\n");
  process.exit(2);
}

const eventsFile = join(stateDir, "events.jsonl");
const behaviorFile = join(stateDir, "behavior.json");

function record(event) {
  appendFileSync(eventsFile, `${JSON.stringify({ ts: Date.now(), ...event })}\n`, "utf8");
}

function readBehavior() {
  if (!existsSync(behaviorFile)) return {};
  try {
    return JSON.parse(readFileSync(behaviorFile, "utf8"));
  } catch {
    return {};
  }
}

function writeBehavior(next) {
  writeFileSync(behaviorFile, `${JSON.stringify(next, null, 2)}\n`, "utf8");
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

// Record spawn metadata without dumping environment secrets.
record({
  type: "spawn",
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  hasTiloriAgentEnv: process.env.TILORI_AGENT !== undefined,
});

let promptCount = 0;
let buf = "";
const waitingResponses = new Map();

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).replace(/\r$/, "");
    buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    void handleMessage(msg);
  }
});

async function handleMessage(msg) {
  if (msg.id !== undefined && msg.method === undefined && waitingResponses.has(msg.id)) {
    const resolve = waitingResponses.get(msg.id);
    waitingResponses.delete(msg.id);
    record({ type: "client_response", id: msg.id, result: msg.result, error: msg.error });
    resolve(msg);
    return;
  }

  record({ type: "rpc", id: msg.id, method: msg.method, params: msg.params });

  const b = readBehavior();
  if (b.exitOnMethod === msg.method) {
    process.exit(b.exitCode ?? 0);
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const sessionId = b.newSessionId || randomUUID();
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId },
    });
    return;
  }

  if (msg.method === "session/load") {
    const reqId = msg.params?.sessionId;
    if (b.loadError) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: b.loadError.code, message: b.loadError.message },
      });
      return;
    }
    if (Array.isArray(b.knownSessions) && !b.knownSessions.includes(reqId)) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: b.loadErrorCode ?? -32002,
          message: b.loadErrorMessage ?? "Session not found",
        },
      });
      return;
    }
    if (Array.isArray(b.replayOnLoad)) {
      for (const update of b.replayOnLoad) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: reqId, update },
        });
      }
    }
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/prompt") {
    promptCount++;
    const sessionId = msg.params?.sessionId;

    if (b.exitWithOpenGrandchild) {
      const grand = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
        stdio: ["ignore", "inherit", "inherit"],
        detached: true,
      });
      grand.unref();
      record({ type: "grandchild", pid: grand.pid });
      process.exit(b.exitCode ?? 0);
    }

    if (b.finalResponseWithoutNewlineAndExit) {
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: b.stopReason || "end_turn" },
      });
      process.stdout.write(payload, () => {
        process.exit(b.exitCode ?? 0);
      });
      return;
    }

    if (b.promptError) {
      const err = b.promptError;
      if (err.once) {
        const updated = { ...b };
        delete updated.promptError;
        writeBehavior(updated);
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: err.code ?? -32000, message: err.message ?? "transient error" },
      });
      return;
    }

    if (b.sendPermissionRequest) {
      const reqId = 8000 + promptCount;
      const p = new Promise((res) => waitingResponses.set(reqId, res));
      send({
        jsonrpc: "2.0",
        id: reqId,
        method: "session/request_permission",
        params: { sessionId, toolCall: { title: "Read file" } },
      });
      await p;
    }

    if (b.sendUnknownRequest) {
      const req = b.sendUnknownRequest;
      const reqId = req.id ?? 9000 + promptCount;
      const p = new Promise((res) => waitingResponses.set(reqId, res));
      send({
        jsonrpc: "2.0",
        id: reqId,
        method: req.method || "custom/unknown",
        params: req.params ?? { hello: "world" },
      });
      await p;
    }

    if (Array.isArray(b.emitToolCalls)) {
      for (const tc of b.emitToolCalls) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: tc.sessionUpdate || "tool_call",
              toolCallId: tc.toolCallId || "tc-1",
              title: tc.title,
              status: tc.status,
              kind: tc.kind,
            },
          },
        });
      }
    }

    if (Array.isArray(b.emitChunks)) {
      for (const text of b.emitChunks) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text },
            },
          },
        });
      }
    }

    if (typeof b.turnDelayMs === "number" && b.turnDelayMs > 0) {
      await new Promise((r) => setTimeout(r, b.turnDelayMs));
    }

    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: b.stopReason || "end_turn" },
    });

    if (typeof b.exitAfterPrompts === "number" && promptCount >= b.exitAfterPrompts) {
      setTimeout(() => process.exit(b.exitCode ?? 0), 20);
    }
    return;
  }

  send({
    jsonrpc: "2.0",
    id: msg.id,
    error: { code: -32601, message: "Method not found" },
  });
}
