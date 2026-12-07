import { createPrivateKey, createPublicKey } from "node:crypto";

import {
  assertCredentialBoundary,
  encodeBase58,
  rpcLookupResolver,
  startIsolatedSigner,
  TEST_SIGNER_WALLET,
} from "@fomo/core";

assertCredentialBoundary("signer", process.env);
if (process.env["SIGNER_MODE"] !== "test") {
  process.stderr.write("signer refused: SIGNER_MODE must be test\n");
  process.exit(1);
}
const token = process.env["SIGNER_TOKEN"] ?? "";
const authorizerUrl = process.env["AUTHORIZER_URL"] ?? "";
const authorizerToken = process.env["AUTHORIZER_TOKEN"] ?? "";
if (!token || !authorizerUrl || !authorizerToken) {
  process.stderr.write("signer refused: SIGNER_TOKEN and AUTHORIZER_URL are required\n");
  process.exit(1);
}

const seed = Buffer.from("fomo-test-signer-2026-11-28-seed");
const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
const privateKey = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
const der = createPublicKey(privateKey).export({ type: "spki", format: "der" });
const wallet = encodeBase58(der.subarray(der.length - 32));
if (wallet !== TEST_SIGNER_WALLET) {
  process.stderr.write("signer refused: test wallet mismatch\n");
  process.exit(1);
}

const server = await startIsolatedSigner({
  port: 8790,
  token,
  authorizerUrl,
  authorizerToken,
  privateKey,
  signerWallet: wallet,
  resolver: rpcLookupResolver(process.env["SOLANA_RPC_URL"]),
});
process.stdout.write(`signer listening ${server.url} submit=false\n`);
await new Promise<void>((resolve) => {
  process.once("SIGINT", () => resolve());
  process.once("SIGTERM", () => resolve());
});
await server.close();
