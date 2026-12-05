import { createPublicKey, generateKeyPairSync } from "node:crypto";

import { describe, expect, it } from "vitest";

import { authorizeIntent, MemoryAuthorizationStore, startAuthorizer } from "./authorizer.js";
import { decodeBase58, encodeBase58 } from "../ingest/base58.js";
import { TOKEN_PROGRAM_ID } from "./pda.js";
import { buildDryRunSwap } from "./swapReview.js";
import { signAuthorizedMessage, startIsolatedSigner } from "./signer.js";
import { ENTRY_DUE_MS } from "./entryWindow.js";

const control = { mode: "open" as const, bankroll: 20, exitReserve: 5, maxFee: 1 };

function walletKey(): {
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"];
  wallet: string;
  raw: Uint8Array;
} {
  const pair = generateKeyPairSync("ed25519");
  const der = createPublicKey(pair.privateKey).export({ type: "spki", format: "der" });
  const raw = new Uint8Array(der.subarray(der.length - 32));
  return { privateKey: pair.privateKey, wallet: encodeBase58(raw), raw };
}

describe("isolated signer", () => {
  it("signs only after the authorizer consumes the matching message", async () => {
    const { privateKey, wallet, raw } = walletKey();
    const tokenProgram = decodeBase58(TOKEN_PROGRAM_ID);
    const txMessage = buildDryRunSwap({
      wallet: raw,
      inputMint: decodeBase58("So11111111111111111111111111111111111111112"),
      outputMint: decodeBase58("9C2c73BHMx7mgaD9GoukxsPTZWhp75vwjo2ABcvbm5aK"),
      inputTokenProgram: tokenProgram,
      outputTokenProgram: tokenProgram,
      inAmount: 1_000_000,
      quotedOut: 2_000_000,
      slippageBps: 50,
      side: "buy",
    });
    const store = new MemoryAuthorizationStore(control);
    store.setEnrollment("intent-1", Date.now() - ENTRY_DUE_MS);
    const issued = await authorizeIntent(store, {
      intentId: "intent-1",
      mint: "mint-a",
      purpose: "entry",
      txMessage,
      wallet,
      at: Date.now(),
      entryDeadline: Date.now() + 600_000,
      reservationUsd: 5,
    });
    expect(issued.ok).toBe(true);
    const authorizer = await startAuthorizer({ port: 0, token: "auth-token", store });
    const signer = await startIsolatedSigner({
      port: 0,
      token: "sign-token",
      authorizerUrl: authorizer.url,
      authorizerToken: "auth-token",
      privateKey,
      signerWallet: wallet,
      resolver: { load: () => Promise.resolve(null) },
    });
    const address = new URL(signer.url).hostname;
    expect(address).toBe("127.0.0.1");
    const body = JSON.stringify({
      intentId: "intent-1",
      txMessageBase64: Buffer.from(txMessage).toString("base64"),
      instructions: [{ programId: "ignored", destination: "ignored", amount: 1 }],
    });
    const denied = await fetch(`${signer.url}/sign`, { method: "POST", body });
    expect(denied.status).toBe(401);
    const signed = await fetch(`${signer.url}/sign`, {
      method: "POST",
      headers: { authorization: "Bearer sign-token", "content-type": "application/json" },
      body,
    });
    const first = (await signed.json()) as {
      ok: boolean;
      submit: boolean;
      reason: string;
      signature: string | null;
    };
    expect(first.ok).toBe(true);
    expect(first.submit).toBe(false);
    expect(first.reason).toBe("submission_boundary_held");
    expect(first.signature).toBeTruthy();
    const again = await fetch(`${signer.url}/sign`, {
      method: "POST",
      headers: { authorization: "Bearer sign-token", "content-type": "application/json" },
      body,
    });
    const second = (await again.json()) as {
      ok: boolean;
      reason: string;
      submit: boolean;
      signature: string | null;
    };
    // A repeated request for the consumed message (a lost response) replays the identical
    // deterministic signature; it never creates a competing one.
    expect(second).toEqual({
      ok: true,
      signature: first.signature,
      reason: "submission_boundary_held",
      submit: false,
    });
    const other = await fetch(`${signer.url}/sign`, {
      method: "POST",
      headers: { authorization: "Bearer sign-token", "content-type": "application/json" },
      body: JSON.stringify({
        intentId: "intent-1",
        txMessageBase64: Buffer.from(
          buildDryRunSwap({
            wallet: raw,
            inputMint: decodeBase58("So11111111111111111111111111111111111111112"),
            outputMint: decodeBase58("9C2c73BHMx7mgaD9GoukxsPTZWhp75vwjo2ABcvbm5aK"),
            inputTokenProgram: tokenProgram,
            outputTokenProgram: tokenProgram,
            inAmount: 2_000_000,
            quotedOut: 2_000_000,
            slippageBps: 50,
            side: "buy",
          }),
        ).toString("base64"),
      }),
    });
    expect(((await other.json()) as { ok: boolean; reason: string }).reason).toBe(
      "authorization_not_usable",
    );
    await signer.close();
    await authorizer.close();
  });

  it("rejects a message that does not match the signer wallet", async () => {
    const { privateKey, wallet } = walletKey();
    const other = walletKey();
    const tokenProgram = decodeBase58(TOKEN_PROGRAM_ID);
    const txMessage = buildDryRunSwap({
      wallet: other.raw,
      inputMint: decodeBase58("So11111111111111111111111111111111111111112"),
      outputMint: decodeBase58("9C2c73BHMx7mgaD9GoukxsPTZWhp75vwjo2ABcvbm5aK"),
      inputTokenProgram: tokenProgram,
      outputTokenProgram: tokenProgram,
      inAmount: 1_000_000,
      quotedOut: 2_000_000,
      slippageBps: 50,
      side: "buy",
    });
    const result = await signAuthorizedMessage({
      intentId: "intent-9",
      txMessageBase64: Buffer.from(txMessage).toString("base64"),
      privateKey,
      signerWallet: wallet,
      resolver: { load: () => Promise.resolve(null) },
      consume: () => Promise.resolve({ ok: false, reason: "should_not_consume" }),
    });
    expect(result.ok).toBe(false);
    expect(result.reason).not.toBe("should_not_consume");
    expect(result.submit).toBe(false);
  });

  it("does not create a signature after a crash between consumption and signing, including after the deadline", async () => {
    const { privateKey, wallet, raw } = walletKey();
    const tokenProgram = decodeBase58(TOKEN_PROGRAM_ID);
    const txMessage = buildDryRunSwap({
      wallet: raw,
      inputMint: decodeBase58("So11111111111111111111111111111111111111112"),
      outputMint: decodeBase58("9C2c73BHMx7mgaD9GoukxsPTZWhp75vwjo2ABcvbm5aK"),
      inputTokenProgram: tokenProgram,
      outputTokenProgram: tokenProgram,
      inAmount: 1_000_000,
      quotedOut: 2_000_000,
      slippageBps: 50,
      side: "buy",
    });
    const store = new MemoryAuthorizationStore(control);
    store.setEnrollment("crash-consume", Date.now() - ENTRY_DUE_MS);
    const issued = await authorizeIntent(store, {
      intentId: "crash-consume",
      mint: "mint-a",
      purpose: "entry",
      txMessage,
      wallet,
      at: Date.now(),
      reservationUsd: 5,
      entryDeadline: Date.now() + 60_000,
    });
    if (!issued.ok) throw new Error("expected authorization");
    expect(await store.consume("crash-consume", issued.txHash, Date.now())).not.toBeNull();
    const replay = await signAuthorizedMessage({
      intentId: "crash-consume",
      txMessageBase64: Buffer.from(txMessage).toString("base64"),
      privateKey,
      signerWallet: wallet,
      resolver: { load: () => Promise.resolve(null) },
      replayOnly: true,
      now: Date.now() + 120_000,
      consume: async (_intent, hash, replay) => {
        if (!replay) return { ok: false, reason: "authorization_not_usable" };
        const row = await store.replay("crash-consume", hash);
        return row ? { ok: true, authorization: row } : { ok: false, reason: "not_signed" };
      },
    });
    expect(replay).toEqual({
      ok: false,
      signature: null,
      reason: "signing_unknown",
      submit: false,
    });
    expect(await store.reservedTotal()).toBe(5);
  });

  it("keeps the reservation when persistence fails after the signature is created", async () => {
    const { privateKey, wallet, raw } = walletKey();
    const tokenProgram = decodeBase58(TOKEN_PROGRAM_ID);
    const txMessage = buildDryRunSwap({
      wallet: raw,
      inputMint: decodeBase58("So11111111111111111111111111111111111111112"),
      outputMint: decodeBase58("9C2c73BHMx7mgaD9GoukxsPTZWhp75vwjo2ABcvbm5aK"),
      inputTokenProgram: tokenProgram,
      outputTokenProgram: tokenProgram,
      inAmount: 1_000_000,
      quotedOut: 2_000_000,
      slippageBps: 50,
      side: "buy",
    });
    const store = new MemoryAuthorizationStore(control);
    store.setEnrollment("crash-persist", Date.now() - ENTRY_DUE_MS);
    const issued = await authorizeIntent(store, {
      intentId: "crash-persist",
      mint: "mint-a",
      purpose: "entry",
      txMessage,
      wallet,
      at: Date.now(),
      reservationUsd: 5,
      entryDeadline: Date.now() + 60_000,
    });
    if (!issued.ok) throw new Error("expected authorization");
    const result = await signAuthorizedMessage({
      intentId: "crash-persist",
      txMessageBase64: Buffer.from(txMessage).toString("base64"),
      privateKey,
      signerWallet: wallet,
      resolver: { load: () => Promise.resolve(null) },
      now: Date.now(),
      consume: async (intentId, hash, replay) => {
        if (replay) {
          const row = await store.replay(intentId, hash);
          return row ? { ok: true, authorization: row } : { ok: false, reason: "not_signed" };
        }
        const row = await store.consume(intentId, hash, Date.now());
        return row
          ? { ok: true, authorization: row }
          : { ok: false, reason: "authorization_not_usable" };
      },
      recordSignature: () => Promise.reject(new Error("disk full")),
    });
    expect(result).toEqual({
      ok: false,
      signature: null,
      reason: "signing_unknown",
      submit: false,
    });
    expect(await store.reservedTotal()).toBe(5);
    const replay = await store.replay("crash-persist", issued.txHash);
    expect(replay?.signature ?? null).toBeNull();
  });
});
