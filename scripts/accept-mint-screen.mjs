// Runs the packaged screening cycle with synthetic RPC responses and an in-memory store.
// No network transmission, credential, signing or database access is needed.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const moduleAt = (path) => import(pathToFileURL(resolve(path)).href);
const { runPhaseCCycle } = await moduleAt("apps/screener/dist/cycle.js");
const { envSchema } = await moduleAt("packages/core/dist/config/env.js");
const { loadThresholds, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } = await moduleAt(
  "packages/core/dist/index.js",
);

const env = envSchema.parse({
  POSTGRES_USER: "synthetic",
  POSTGRES_PASSWORD: "synthetic-only",
  POSTGRES_DB: "synthetic",
  DATABASE_URL: "postgres://synthetic:synthetic-only@localhost/synthetic",
  HELIUS_API_KEY: "synthetic-only",
  AUTOBUY_MODE: "off",
  PAPER_BANKROLL_USD: 1000,
});
const thresholds = loadThresholds("config/thresholds.yaml");
let sequence = 0;

function mintData(extension) {
  const bytes = Buffer.alloc(extension === undefined ? 82 : 234);
  bytes[45] = 1;
  bytes.writeBigUInt64LE(1_000_000n, 36);
  if (extension !== undefined) {
    bytes[165] = 1;
    bytes.writeUInt16LE(extension, 166);
    bytes.writeUInt16LE(64, 168);
    if (extension === 14) bytes[202] = 1;
  }
  return bytes;
}

function account(bytes = mintData(18), extra = {}) {
  return {
    owner: TOKEN_2022_PROGRAM_ID,
    executable: false,
    data: [bytes.toString("base64"), "base64"],
    ...extra,
  };
}

async function cycle(value, count = 1, coinOverride = {}) {
  const now = new Date(Date.UTC(2026, 10, 28, 18, sequence++ * 2));
  const coins = Array.from({ length: count }, (_, index) => ({
    mint: `synthetic-${sequence}-${index}`,
    createdAt: new Date(now.getTime() - 600_000),
    graduatedAt: new Date(now.getTime() - 60_000),
    curveCompletedAt: new Date(now.getTime() - 60_000),
    trackedBuyers: 1,
    xMentions: null,
    liquidityUsd: 20_000,
    transferFeeBps: 0,
    mintAuthorityActive: false,
    freezeAuthorityActive: false,
    exitQuoteImpactPct: 1,
    entryQuoteImpactPct: 1,
    top10HoldersPct: 10,
    sniperBundlePct: 90,
    uniqueMakers1h: 80,
    creatorSells: 0,
    trackedSells: 0,
    quoteError: false,
    tokenExtension: null,
    secondWave: null,
    ...coinOverride,
  }));
  const decisions = [];
  const reads = [];
  const noop = async () => {};
  const empty = async () => [];
  const methods = {
    protocol: async () => null,
    coins: async () => coins,
    secondWaveMints: empty,
    recentCandidates: async () => 0,
    waveHistory: async () => new Map(),
    positions: empty,
    recordScreenCredits: noop,
    openPools: empty,
    closedBetween: empty,
    isPaused: async () => true,
    resolvedReturns: empty,
    alerted: empty,
    held: empty,
    recentEntryCount: async () => 0,
    wallets: empty,
    pendingTiers: empty,
    saveProtocol: noop,
    recordWalletList: noop,
    markSellWarned: noop,
    markScaled: noop,
    saveQuoteFailures: noop,
    saveNoRouteStreaks: noop,
    insertCandidates: async (rows) => decisions.push(...rows),
    saveMintCache: noop,
  };
  const store = new Proxy(methods, {
    get(target, key) {
      assert.ok(key in target, `unexpected store call: ${String(key)}`);
      return target[key];
    },
  });
  await runPhaseCCycle({
    now,
    env,
    thresholds,
    store,
    quotes: [],
    warn: () => {},
    send: async () => assert.fail("must not send an alert"),
    fetchImpl: async (_url, options) => {
      if (options?.method !== "POST") return globalThis.Response.json({ outAmount: "150000000" });
      const request = JSON.parse(options.body);
      assert.equal(request.method, "getAccountInfo");
      reads.push(request.params[0]);
      if (value instanceof Error) throw value;
      return globalThis.Response.json({ result: { value } });
    },
  });
  return { coins, decisions, reads };
}

for (const [value, expected] of [
  [account(), "pass"],
  [account(mintData(), { owner: TOKEN_PROGRAM_ID }), "pass"],
  [account(mintData(14)), "fail"],
  [account(mintData(65500)), "watch"],
  [null, "watch"],
  [new Error("unavailable"), "watch"],
  [account(mintData(), { owner: "11111111111111111111111111111111" }), "watch"],
  [account(mintData(), { executable: true }), "watch"],
  [account(mintData(), { data: [mintData().toString("base64"), "jsonParsed"] }), "watch"],
  [account(Buffer.alloc(82)), "watch"],
  [account(mintData().subarray(0, 81)), "watch"],
  [account(mintData(18), { owner: TOKEN_PROGRAM_ID }), "watch"],
]) {
  const result = await cycle(value);
  assert.equal(
    result.reads.length,
    1,
    "cached authorities/holders must not suppress the extension read",
  );
  assert.equal(result.decisions.length, 1);
  assert.equal(result.decisions[0].facts.screenVerdict, expected);
  if (expected === "watch") assert.equal(result.decisions[0].execution, undefined);
}
const freeze = await cycle(account(), 1, { freezeAuthorityActive: null, tokenExtension: "clear" });
assert.equal(freeze.reads.length, 1);
assert.equal(freeze.coins[0].freezeAuthorityActive, false);
const limited = await cycle(account(), 18);
assert.equal(limited.reads.length, 16);
assert.equal(limited.decisions.filter((row) => row.facts.screenVerdict === "pass").length, 16);
assert.equal(limited.decisions.filter((row) => row.facts.screenVerdict === "watch").length, 2);
console.log(
  "packaged mint screening passed: refresh with cached facts, freeze refresh, classic/metadata/hook/unknown, unavailable and malformed accounts, advisory sniper, bounded 16 reads, no alerts; submit=false",
);
