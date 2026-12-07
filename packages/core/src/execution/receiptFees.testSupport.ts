import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { decodeBase58, encodeBase58 } from "../ingest/base58.js";
import { accountFromLabel, hashMessage } from "./message.js";
import { TOKEN_PROGRAM_ID } from "./pda.js";
import { buildDryRunSwap } from "./swapReview.js";

export const RECEIPT_SOL = "So11111111111111111111111111111111111111112";
export const RECEIPT_MINT = encodeBase58(accountFromLabel("receipt-test-mint"));

/** Ephemeral unfunded test key. No signing key is loaded from files or environment. */
export function receiptFixture(quotedOut = 1_000_000) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const walletBytes = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const wallet = encodeBase58(walletBytes);
  const message = receiptBuyMessage(wallet, quotedOut);
  const signatureBytes = sign(null, message, privateKey);
  const signature = signatureBytes.toString("base64url");
  const wire = Buffer.concat([Buffer.from([1]), signatureBytes, message]).toString("base64");
  return {
    privateKey,
    publicKey: createPublicKey(privateKey),
    wallet,
    message,
    signature,
    wire,
    identity: {
      intent_id: "receipt-test",
      signature,
      wallet,
      tx_hash: hashMessage(message),
      claim_token: "test-token",
    },
    result: (fee: unknown = 5000, err: unknown = null) => ({
      slot: 1234,
      transaction: [wire, "base64"],
      meta: {
        fee,
        err,
        preBalances: [1_000_000_000],
        postBalances: [
          1_000_000_000 - (err === null ? 99_900_000 : 0) - (typeof fee === "number" ? fee : 5000),
        ],
        // Deliberately misleading balances: the fee collector must never infer inventory.
        postTokenBalances: [{ uiTokenAmount: { uiAmount: 99_999_999 } }],
      },
    }),
  };
}

export function receiptBuyMessage(wallet: string, quotedOut = 1_000_000): Buffer {
  return Buffer.from(
    buildDryRunSwap({
      wallet: decodeBase58(wallet),
      inputMint: decodeBase58(RECEIPT_SOL),
      outputMint: decodeBase58(RECEIPT_MINT),
      inputTokenProgram: decodeBase58(TOKEN_PROGRAM_ID),
      outputTokenProgram: decodeBase58(TOKEN_PROGRAM_ID),
      inAmount: 99_900_000,
      quotedOut,
      slippageBps: 100,
      side: "buy",
    }),
  );
}
