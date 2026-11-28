import { createServer } from "node:http";
import { generateKeyPairSync, sign } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  appendLeg,
  applyReceipt,
  emptyQuantities,
  expiredLeaseReleases,
  haltKeepsSubmitted,
  recordQuantity,
} from "./accounting.js";
import { maySubmitToNetwork } from "./contract.js";
import { submitToLocalDouble } from "./localSubmit.js";
import { parseParsedNotification } from "../ingest/decode.js";
import {
  CAPTURED_SWAP_V2,
  authorizedPayment,
  blockedExit,
  OUTER_PUMP_ROUTER_REASON,
  routeSupport,
  stageCoverage,
  SUPPORTED_ROUTES,
  UNSUPPORTED_ROUTES,
} from "./supportedRoutes.js";

describe("venue frames", () => {
  function frame(programId: string, name: string, accounts: { name: string; pubkey: string }[]) {
    return {
      jsonrpc: "2.0",
      method: "parsedTransactionNotification",
      params: {
        result: {
          context: { slot: 9 },
          value: {
            transaction: {
              signature: `sig-${programId.slice(0, 4)}`,
              slot: 9,
              error: null,
              blockTime: 1700000000,
            },
            instructions: [{ programId, instructionName: name, decoded: { accounts } }],
          },
        },
      },
    };
  }

  it("stores mint and pool for Pump, LaunchLab, and Meteora", () => {
    const pump = parseParsedNotification(
      frame("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", "create", [
        { name: "mint", pubkey: "mint-p" },
        { name: "bonding_curve", pubkey: "pool-p" },
      ]),
      10,
    );
    const launch = parseParsedNotification(
      frame("LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj", "initialize", [
        { name: "base_mint", pubkey: "mint-l" },
        { name: "pool_state", pubkey: "pool-l" },
      ]),
      10,
    );
    const meteora = parseParsedNotification(
      frame("dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN", "initializeVirtualPool", [
        { name: "base_mint", pubkey: "mint-m" },
        { name: "pool", pubkey: "pool-m" },
      ]),
      10,
    );
    expect(pump?.observations[0]).toMatchObject({
      mint: "mint-p",
      pool: "pool-p",
      kind: "pump_create",
    });
    expect(launch?.observations[0]).toMatchObject({
      mint: "mint-l",
      pool: "pool-l",
      kind: "launchlab_initialize",
    });
    expect(meteora?.observations[0]).toMatchObject({
      mint: "mint-m",
      pool: "pool-m",
      kind: "dbc_initialize",
    });
  });
});

describe("swap v2 route list", () => {
  it("names the HTTP contract separately from the instruction name", () => {
    expect(SUPPORTED_ROUTES.map((route) => route.instruction)).toEqual(["route", "route_v2"]);
    for (const route of SUPPORTED_ROUTES) {
      expect(route.orderUrl).toBe("https://api.jup.ag/swap/v2/order");
      expect(route.executeUrl).toBe("https://api.jup.ag/swap/v2/execute");
      expect(route.schema).toBe("swap-v2-2026-11-28");
    }
    expect(routeSupport("route_v2")?.orderUrl).toContain("/swap/v2/order");
    expect(routeSupport("swap")).toBeNull();
    expect(UNSUPPORTED_ROUTES[0]?.program).toBe(CAPTURED_SWAP_V2.pumpRouter);
    expect(UNSUPPORTED_ROUTES[0]?.reason).toBe(OUTER_PUMP_ROUTER_REASON);
    expect(CAPTURED_SWAP_V2.pumpRouterPresent).toBe(false);
    expect(CAPTURED_SWAP_V2.bondingCurveInnerAmm).toBe(
      "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
    );
  });

  it("keeps an unsupported Pump-router sell as a blocked exit", () => {
    const jupiter = SUPPORTED_ROUTES[0]?.program ?? "";
    const trench = stageCoverage({
      stage: "trench",
      buyOuterProgram: jupiter,
      sellOuterProgram: CAPTURED_SWAP_V2.pumpRouter,
    });
    const graduated = stageCoverage({
      stage: "post_graduation",
      buyOuterProgram: jupiter,
      sellOuterProgram: jupiter,
    });
    expect(trench.buy).toBe("available");
    expect(trench.sell).toBe("unavailable");
    expect(trench.sellReason).toBe(OUTER_PUMP_ROUTER_REASON);
    expect(graduated.buy).toBe("available");
    expect(graduated.sell).toBe("available");
    const held = blockedExit({ hasPosition: true, sellReason: trench.sellReason });
    expect(held).toEqual({
      report: "blocked_exit",
      reason: OUTER_PUMP_ROUTER_REASON,
      releaseReservation: false,
      worthless: false,
      retainInventory: true,
    });
  });

  it("books one confirmed fill after a lost response and a repeated receipt", () => {
    const lost = applyReceipt([], {
      intentId: "intent-1",
      chainEventId: "sig-1",
      outcome: "ambiguous",
      confirmedOut: 9,
      fee: 2,
    });
    expect(lost.releaseReservation).toBe(false);
    expect(lost.legs).toEqual([]);
    const first = applyReceipt(lost.legs, {
      intentId: "intent-1",
      chainEventId: "sig-1",
      outcome: "confirmed",
      confirmedOut: 9,
      fee: 2,
    });
    const again = applyReceipt(first.legs, {
      intentId: "intent-1",
      chainEventId: "sig-1",
      outcome: "confirmed",
      confirmedOut: 9,
      fee: 2,
    });
    const fills = again.legs.filter((leg) => leg.leg === "fill");
    const fees = again.legs.filter((leg) => leg.leg === "fee");
    expect(fills).toEqual([
      {
        intentId: "intent-1",
        chainEventId: "sig-1",
        leg: "fill",
        amount: 9,
        quantityKind: "confirmed",
      },
    ]);
    expect(fees).toEqual([
      {
        intentId: "intent-1",
        chainEventId: "sig-1",
        leg: "fee",
        amount: 2,
        quantityKind: "confirmed",
      },
    ]);
    const failed = applyReceipt([], {
      intentId: "intent-2",
      chainEventId: "sig-2",
      outcome: "rejected",
      confirmedOut: null,
      fee: 1,
    });
    expect(failed.legs.map((leg) => leg.leg)).toEqual(["fee"]);
    expect(failed.releaseReservation).toBe(true);
  });

  it("allows the wallet and the quoted fee account, and rejects another destination", () => {
    expect(
      authorizedPayment({
        destination: "wallet-ata",
        wallet: "wallet",
        walletTokenAccounts: ["wallet-ata"],
        platformFeeAccounts: ["fee"],
      }),
    ).toBe(true);
    expect(
      authorizedPayment({
        destination: "fee",
        wallet: "wallet",
        walletTokenAccounts: ["wallet-ata"],
        platformFeeAccounts: ["fee"],
      }),
    ).toBe(true);
    expect(
      authorizedPayment({
        destination: "stranger",
        wallet: "wallet",
        walletTokenAccounts: ["wallet-ata"],
        platformFeeAccounts: ["fee"],
      }),
    ).toBe(false);
  });
});

describe("local submission double", () => {
  const pair = generateKeyPairSync("ed25519");
  const message = Buffer.from("authorized-message");
  const signature = sign(null, message, pair.privateKey);

  async function withDouble(
    outcome: string,
    body?: Record<string, unknown>,
  ): Promise<{ url: string; close: () => Promise<void> }> {
    const server = createServer((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ outcome, confirmedIn: 5, confirmedOut: 4, ...body }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = address && typeof address === "object" ? address.port : 0;
    return {
      url: `http://127.0.0.1:${port}/submit`,
      close: () =>
        new Promise((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    };
  }

  it("blocks a public endpoint before any request and keeps the network hold", () => {
    expect(maySubmitToNetwork()).toBe(false);
    return expect(
      submitToLocalDouble({
        endpoint: "https://api.jup.ag/swap/v2/execute",
        intentId: "intent-1",
        chainEventId: "chain-1",
        message,
        signature,
        publicKey: pair.publicKey,
        fetchImpl: () => {
          throw new Error("public fetch");
        },
      }),
    ).resolves.toMatchObject({
      outcome: "blocked",
      reason: "public_network_blocked",
      publicNetwork: false,
    });
  });

  it("rejects a signature that does not match the message", async () => {
    const other = generateKeyPairSync("ed25519");
    const result = await submitToLocalDouble({
      endpoint: "http://127.0.0.1:9/submit",
      intentId: "intent-1",
      chainEventId: "chain-1",
      message,
      signature,
      publicKey: other.publicKey,
      fetchImpl: () => {
        throw new Error("should not send");
      },
    });
    expect(result.reason).toBe("signature_mismatch");
  });

  it("records confirmation, rejection, expiry, and a lost response", async () => {
    for (const outcome of ["confirmed", "rejected", "expired"] as const) {
      const server = await withDouble(outcome);
      const result = await submitToLocalDouble({
        endpoint: server.url,
        intentId: "intent-1",
        chainEventId: "chain-1",
        message,
        signature,
        publicKey: pair.publicKey,
      });
      expect(result.outcome).toBe(outcome);
      expect(result.chainEventId).toBe("chain-1");
      expect(result.intentId).toBe("intent-1");
      if (outcome === "confirmed") {
        expect(result.confirmedOut).toBe(4);
      } else {
        expect(result.confirmedOut).toBeNull();
      }
      await server.close();
    }
    const lost = await submitToLocalDouble({
      endpoint: "http://127.0.0.1:9/submit",
      intentId: "intent-1",
      chainEventId: "chain-1",
      message,
      signature,
      publicKey: pair.publicKey,
    });
    expect(lost.outcome).toBe("ambiguous");
    expect(lost.reason).toBe("response_lost");
    expect(expiredLeaseReleases({ outcome: "ambiguous" })).toBe(false);
    expect(expiredLeaseReleases({ outcome: "rejected" })).toBe(true);
  });
});

describe("accounting identities", () => {
  it("keeps intent and chain event apart and allows several legs on one event", () => {
    const attempt = appendLeg([], {
      intentId: "intent-1",
      chainEventId: null,
      leg: "attempt",
      amount: 0,
      quantityKind: "quoted",
    });
    expect(attempt.ok).toBe(true);
    if (!attempt.ok) return;
    const fee = appendLeg(attempt.legs, {
      intentId: "intent-1",
      chainEventId: "sig-1",
      leg: "fee",
      amount: 1,
      quantityKind: "confirmed",
    });
    expect(fee.ok).toBe(true);
    if (!fee.ok) return;
    const fill = appendLeg(fee.legs, {
      intentId: "intent-1",
      chainEventId: "sig-1",
      leg: "fill",
      amount: 4,
      quantityKind: "confirmed",
    });
    expect(fill.ok).toBe(true);
    const again = appendLeg(fill.ok ? fill.legs : [], {
      intentId: "intent-2",
      chainEventId: "sig-1",
      leg: "fill",
      amount: 4,
      quantityKind: "confirmed",
    });
    expect(again).toEqual({ ok: false, reason: "duplicate_chain_leg" });
  });

  it("does not turn a simulated amount into a confirmed fill", () => {
    const quoted = recordQuantity(emptyQuantities(), "quoted", 10);
    const simulated = recordQuantity(quoted, "simulated", 9);
    expect(simulated).toEqual({ quoted: 10, simulated: 9, confirmed: null });
    expect(haltKeepsSubmitted({ signed: true, submitted: true })).toEqual({
      signatureKept: true,
      submissionKept: true,
    });
  });
});
