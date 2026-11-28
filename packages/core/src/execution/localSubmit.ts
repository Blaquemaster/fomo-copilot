import { verify, type KeyObject } from "node:crypto";

export type LocalSubmitOutcome = "confirmed" | "rejected" | "expired" | "ambiguous";

export interface LocalSubmitResult {
  ok: boolean;
  outcome: LocalSubmitOutcome | "blocked";
  reason: string;
  intentId: string;
  chainEventId: string | null;
  confirmedIn: number | null;
  confirmedOut: number | null;
  publicNetwork: false;
}

export function loopbackHttp(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;
  return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
}

/**
 * Posts a signed message only to a loopback double. A public Jupiter or RPC
 * URL is refused before any request. The signature must match the message and wallet.
 */
export async function submitToLocalDouble(input: {
  endpoint: string;
  intentId: string;
  chainEventId: string;
  message: Buffer;
  signature: Buffer;
  publicKey: KeyObject;
  fetchImpl?: typeof fetch;
}): Promise<LocalSubmitResult> {
  const blocked = (reason: string): LocalSubmitResult => ({
    ok: false,
    outcome: "blocked",
    reason,
    intentId: input.intentId,
    chainEventId: null,
    confirmedIn: null,
    confirmedOut: null,
    publicNetwork: false,
  });
  if (!loopbackHttp(input.endpoint)) return blocked("public_network_blocked");
  const verified = verify(null, input.message, input.publicKey, input.signature);
  if (!verified) return blocked("signature_mismatch");
  const fetchImpl = input.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(input.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        intentId: input.intentId,
        chainEventId: input.chainEventId,
        message: input.message.toString("base64"),
        signature: input.signature.toString("base64"),
      }),
    });
  } catch {
    return {
      ok: false,
      outcome: "ambiguous",
      reason: "response_lost",
      intentId: input.intentId,
      chainEventId: input.chainEventId,
      confirmedIn: null,
      confirmedOut: null,
      publicNetwork: false,
    };
  }
  let body: {
    outcome?: string;
    confirmedIn?: number;
    confirmedOut?: number;
  };
  try {
    body = (await response.json()) as typeof body;
  } catch {
    return {
      ok: false,
      outcome: "ambiguous",
      reason: "response_lost",
      intentId: input.intentId,
      chainEventId: input.chainEventId,
      confirmedIn: null,
      confirmedOut: null,
      publicNetwork: false,
    };
  }
  const outcome = body.outcome;
  if (
    outcome !== "confirmed" &&
    outcome !== "rejected" &&
    outcome !== "expired" &&
    outcome !== "ambiguous"
  ) {
    return {
      ok: false,
      outcome: "ambiguous",
      reason: "response_lost",
      intentId: input.intentId,
      chainEventId: input.chainEventId,
      confirmedIn: null,
      confirmedOut: null,
      publicNetwork: false,
    };
  }
  const confirmed = outcome === "confirmed";
  return {
    ok: confirmed,
    outcome,
    reason: outcome,
    intentId: input.intentId,
    chainEventId: input.chainEventId,
    confirmedIn: confirmed ? (body.confirmedIn ?? null) : null,
    confirmedOut: confirmed ? (body.confirmedOut ?? null) : null,
    publicNetwork: false,
  };
}
