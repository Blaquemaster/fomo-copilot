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
    replay?: boolean,
  ) => Promise<{ ok: true; authorization: DurableAuthorization } | { ok: false; reason: string }>;
  /** Durably invalidates the authorization after a definitive refusal with no signature. */
  refuse?: (intentId: string) => Promise<unknown>;
  /** Records the produced signature against the consumed authorization. */
  recordSignature?: (intentId: string, txHash: string, signature: string) => Promise<unknown>;
  /** Only re-sign an authorization that was already consumed; never consume a new one. */
  replayOnly?: boolean;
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
  const definitive = async (reason: string): Promise<SignResult> => {
    // Nothing was signed, so the authorization is invalidated and the executor may start a
    // new attempt under the same intent after repeating its risk checks.
    if (!input.replayOnly) await input.refuse?.(input.intentId).catch(() => undefined);
    return refused(reason);
  };
  const reviewed = await reviewSwapMessage(txMessage, input.resolver, input.slot ?? 0);
  if (!reviewed.ok) return definitive(reviewed.reason);
  if (reviewed.terms.wallet !== input.signerWallet) return definitive("wallet_mismatch");
  let consumed = input.replayOnly
    ? await input.consume(input.intentId, reviewed.terms.txHash, true)
    : await input.consume(input.intentId, reviewed.terms.txHash);
  if (!consumed.ok && !input.replayOnly && consumed.reason === "authorization_not_usable") {
    // A previous response may have been lost after this exact message was consumed:
    // re-signing it yields the identical deterministic signature, never a competing one.
    const replayed = await input.consume(input.intentId, reviewed.terms.txHash, true);
    if (replayed.ok) consumed = replayed;
  }
  if (!consumed.ok) return refused(input.replayOnly ? "not_signed" : consumed.reason);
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
  await input
    .recordSignature?.(input.intentId, reviewed.terms.txHash, signature)
    .catch(() => undefined);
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
  let parsed: { intentId?: string; txMessageBase64?: string; replayOnly?: boolean };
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
    replayOnly: parsed.replayOnly === true,
    consume: async (intentId, txHash, replay) =>
      (await post(
        "/consume",
        replay ? { intentId, txHash, replay: true } : { intentId, txHash },
      )) as { ok: true; authorization: DurableAuthorization } | { ok: false; reason: string },
    refuse: (intentId) => post("/refuse", { intentId }),
    recordSignature: (intentId, txHash, signature) =>
      post("/signature", { intentId, txHash, signature }),
  });
  async function post(path: string, payload: unknown): Promise<unknown> {
    const authorizer = await fetch(`${input.authorizerUrl}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${input.authorizerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    return authorizer.json();
  }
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
