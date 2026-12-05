import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { sign, timingSafeEqual, type KeyObject } from "node:crypto";

import { maySubmitToNetwork } from "./contract.js";
import { ENTRY_GRACE_MS } from "./entryWindow.js";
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
  /** Durably invalidates an unconsumed grant after an authenticated refusal. */
  refuse?: (input: {
    intentId: string;
    txHash: string;
    disposition: "refused";
  }) => Promise<unknown>;
  /**
   * Persists the signature before it is returned. A false or thrown result keeps the
   * attempt signing_unknown and does not hand the signature to the caller.
   */
  recordSignature?: (intentId: string, txHash: string, signature: string) => Promise<boolean>;
  /** Only return a signature that was already persisted. Never create the first one. */
  replayOnly?: boolean;
  /**
   * The signer's own clock, used to enforce a bound entry deadline before a new signature.
   * It never comes from the caller's request: an executor-supplied time is not authoritative.
   */
  now?: number;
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
  const definitive = async (reason: string, txHash: string | null): Promise<SignResult> => {
    if (!input.replayOnly && txHash) {
      await input
        .refuse?.({ intentId: input.intentId, txHash, disposition: "refused" })
        .catch(() => undefined);
    }
    return refused(reason);
  };
  const reviewed = await reviewSwapMessage(txMessage, input.resolver, input.slot ?? 0);
  if (!reviewed.ok) return definitive(reviewed.reason, null);
  if (reviewed.terms.wallet !== input.signerWallet)
    return definitive("wallet_mismatch", reviewed.terms.txHash);
  const stored = await input.consume(input.intentId, reviewed.terms.txHash, true);
  if (stored.ok && stored.authorization.signature) {
    return {
      ok: true,
      signature: stored.authorization.signature,
      reason: "submission_boundary_held",
      submit: false,
    };
  }
  if (input.replayOnly) {
    if (stored.ok) return { ok: false, signature: null, reason: "signing_unknown", submit: false };
    return refused("not_signed");
  }
  if (stored.ok) return { ok: false, signature: null, reason: "signing_unknown", submit: false };
  const consumed = await input.consume(input.intentId, reviewed.terms.txHash);
  if (!consumed.ok) {
    // The grant stays valid. A new signature is not created before the window.
    if (consumed.reason === "entry_not_due") {
      return { ok: false, signature: null, reason: "entry_not_due", submit: false };
    }
    return refused(consumed.reason);
  }
  const authorization = consumed.authorization;
  const now = input.now ?? Date.now();
  const due =
    authorization.entryDue ??
    (authorization.entryDeadline === null ? null : authorization.entryDeadline - ENTRY_GRACE_MS);
  if (due !== null && now < due) {
    return { ok: false, signature: null, reason: "entry_not_due", submit: false };
  }
  if (authorization.entryDeadline !== null && now > authorization.entryDeadline) {
    return { ok: false, signature: null, reason: "signing_unknown", submit: false };
  }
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
  let persisted: boolean;
  try {
    persisted =
      (await input.recordSignature?.(input.intentId, reviewed.terms.txHash, signature)) === true;
  } catch {
    persisted = false;
  }
  if (!persisted) return { ok: false, signature: null, reason: "signing_unknown", submit: false };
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
  /** Signer clock (tests inject one). Request bodies cannot set it. */
  now?: () => number;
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
    now?: () => number;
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
  // Any `now` in the body is ignored: the deadline is checked on the signer's clock.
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
    now: (input.now ?? Date.now)(),
    consume: async (intentId, txHash, replay) =>
      (await post(
        "/consume",
        replay ? { intentId, txHash, replay: true } : { intentId, txHash },
      )) as { ok: true; authorization: DurableAuthorization } | { ok: false; reason: string },
    refuse: (body) => post("/refuse", body),
    recordSignature: async (intentId, txHash, signature) => {
      const recorded = (await post("/signature", { intentId, txHash, signature })) as {
        ok?: boolean;
      };
      return recorded.ok === true;
    },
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
