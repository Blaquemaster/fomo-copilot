import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { jsonRpcFeeFunding, liveExecutionReady, readFeeFunding } from "./feeFunding.js";

// A local JSON-RPC fixture: no funded wallet and no production RPC.
const replies: Record<string, { status: number; body: string; delayMs?: number }> = {
  funded: {
    status: 200,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { context: { slot: 1 }, value: 5_000_000 },
    }),
  },
  short: {
    status: 200,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value: 4_999 } }),
  },
  rpcError: {
    status: 200,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32005, message: "busy" } }),
  },
  httpError: { status: 503, body: "unavailable" },
  malformed: { status: 200, body: "{not json" },
  stringValue: {
    status: 200,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: "5000000" } }),
  },
  negative: { status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: -1 } }) },
  missing: { status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }) },
  slow: {
    status: 200,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: 5_000_000 } }),
    delayMs: 500,
  },
};

let server: Server;
let base = "";
const seen: unknown[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      seen.push(JSON.parse(raw));
      const reply = replies[(request.url ?? "/").slice(1)];
      const send = () => {
        response.writeHead(reply?.status ?? 404, { "content-type": "application/json" });
        response.end(reply?.body ?? "");
      };
      if (reply?.delayMs) setTimeout(send, reply.delayMs);
      else send();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const read = (path: string, timeoutMs = 2_000) =>
  readFeeFunding(jsonRpcFeeFunding({ endpoint: `${base}/${path}`, timeoutMs }), "Wallet111", 5_000);

describe("fee funding against a JSON-RPC fixture", () => {
  it("is ready only for a known balance at or above the requirement", async () => {
    expect(await read("funded")).toEqual({ ready: true, lamports: 5_000_000 });
    expect(await read("short")).toEqual({ ready: false, reason: "shortfall" });
    expect(seen[0]).toMatchObject({
      method: "getBalance",
      params: ["Wallet111", { commitment: "confirmed" }],
    });
  });

  it("reads every RPC, transport, timeout, or shape failure as unknown, which is not ready", async () => {
    const unreachable = await readFeeFunding(
      jsonRpcFeeFunding({ endpoint: "http://127.0.0.1:1/", timeoutMs: 500 }),
      "Wallet111",
      5_000,
    );
    const cases = [
      await read("rpcError"),
      await read("httpError"),
      await read("malformed"),
      await read("stringValue"),
      await read("negative"),
      await read("missing"),
      await read("slow", 100),
      unreachable,
    ];
    for (const funding of cases) {
      expect(funding).toEqual({ ready: false, reason: "unknown" });
      expect(liveExecutionReady({ feeCapOk: true, funding })).toBe(false);
    }
    expect(liveExecutionReady({ feeCapOk: false, funding: await read("funded") })).toBe(false);
    expect(liveExecutionReady({ feeCapOk: true, funding: await read("funded") })).toBe(true);
  });
});
