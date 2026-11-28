import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { sign, timingSafeEqual, type KeyObject } from "node:crypto";

import { maySubmitToNetwork } from "./contract.js";
import type { DurableAuthorization } from "./authorizer.js";
import type { LookupTableResolver } from "./envelope.js";
import { reviewSwapMessage } from "./swapReview.js";

export interface SignResult {
  ok: boolean;
  signature: string | null;
  reason: string;
  submit: false;
}

export async function signAuthorizedMessage(input: {
  txMessageBase64: string;
  intentId: string;
  consume: (
    intentId: string,
    txHash: string,
  ) => Promise<{ ok: true; authorization: DurableAuthorization } | { ok: false; reason: string }>;
  privateKey: KeyObject;
  signerWallet: string;
  resolver: LookupTableResolver;
  slot?: number;
}): Promise<SignResult> {
  let txMessage: Buffer;
  try {
    txMessage = Buffer.from(input.txMessageBase64, "base64");
  } catch {
    return refused("body");
  }
  const reviewed = await reviewSwapMessage(txMessage, input.resolver, input.slot ?? 0);
  if (!reviewed.ok) return refused(reviewed.reason);
  if (reviewed.terms.wallet !== input.signerWallet) return refused("wallet_mismatch");
  const consumed = await input.consume(input.intentId, reviewed.terms.txHash);
  if (!consumed.ok) return refused(consumed.reason);
  const authorization = consumed.authorization;
  if (
    authorization.txHash !== reviewed.terms.txHash ||
    authorization.wallet !== input.signerWallet ||
    authorization.maxSpend !== reviewed.terms.inAmount ||
    authorization.minOut !== reviewed.terms.minOut ||
    authorization.outputMint !== reviewed.terms.outputMint ||
    authorization.destination !== reviewed.terms.destination ||
    authorization.altPins.join(",") !== reviewed.terms.altPins.join(",") ||
    authorization.programs.join(",") !== reviewed.terms.programs.join(",")
  ) {
    return refused("authorization_mismatch");
  }
  maySubmitToNetwork();
  const signature = sign(null, txMessage, input.privateKey).toString("base64url");
  return { ok: true, signature, reason: "submission_boundary_held", submit: false };
}

/** Listens on 127.0.0.1 and requires the bearer token. There is no in-process fallback. */
export async function startIsolatedSigner(input: {
  port?: number;
  token: string;
  authorizerUrl: string;
  authorizerToken: string;
  privateKey: KeyObject;
  signerWallet: string;
  resolver: LookupTableResolver;
  slot?: number;
}): Promise<{ url: string; close: () => Promise<void> }> {
  if (!input.token || !input.authorizerUrl || !input.authorizerToken) {
    throw new Error("signer requires a token and an authorizer");
  }
  const server = createServer(async (request, response) => {
    try {
      await handleSign(request, response, input);
    } catch {
      json(response, 500, refused("unavailable"));
    }
  });
  await new Promise<void>((resolve) => {
    server.listen(input.port ?? 0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function handleSign(
  request: IncomingMessage,
  response: ServerResponse,
  input: {
    token: string;
    authorizerUrl: string;
    authorizerToken: string;
    privateKey: KeyObject;
    signerWallet: string;
    resolver: LookupTableResolver;
    slot?: number;
  },
): Promise<void> {
  if (!bearer(request.headers.authorization, input.token)) {
    json(response, 401, refused("unauthorized"));
    return;
  }
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (request.method !== "POST" || url.pathname !== "/sign") {
    json(response, 404, refused("not_found"));
    return;
  }
  const body = await readBody(request);
  if (body === null) {
    json(response, 400, refused("body"));
    return;
  }
  let parsed: { intentId?: string; txMessageBase64?: string };
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch {
    json(response, 400, refused("body"));
    return;
  }
  if (!parsed.intentId || !parsed.txMessageBase64) {
    json(response, 400, refused("body"));
    return;
  }
  const result = await signAuthorizedMessage({
    intentId: parsed.intentId,
    txMessageBase64: parsed.txMessageBase64,
    privateKey: input.privateKey,
    signerWallet: input.signerWallet,
    resolver: input.resolver,
    slot: input.slot,
    consume: async (intentId, txHash) => {
      const authorizer = await fetch(`${input.authorizerUrl}/consume`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${input.authorizerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ intentId, txHash }),
      });
      return (await authorizer.json()) as
        { ok: true; authorization: DurableAuthorization } | { ok: false; reason: string };
    },
  });
  json(response, 200, result);
}

function refused(reason: string): SignResult {
  return { ok: false, signature: null, reason, submit: false };
}

function bearer(header: string | undefined, token: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const got = Buffer.from(header.slice("Bearer ".length));
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

function readBody(request: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 65_536) {
        resolve(null);
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function json(response: ServerResponse, status: number, body: unknown): void {
  if (response.writableEnded) return;
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}
