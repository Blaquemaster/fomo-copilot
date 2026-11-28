import { createServer, type IncomingMessage } from "node:http";

import { createTestSigner } from "./book.js";
import { maySubmitToNetwork, reviewInstructions, type ReviewedInstruction } from "./contract.js";
import { sign } from "node:crypto";

export interface SignRequest {
  txMessage: string;
  wallet: string;
  mint: string;
  amount: number;
  instructions: readonly ReviewedInstruction[];
  allowedAccounts: readonly string[];
}

export interface SignResult {
  ok: boolean;
  signature: string | null;
  reason: string;
  submit: false;
}

/** Test key only. The result cannot be broadcast. */
export function signTestRequest(input: SignRequest): SignResult {
  const review = reviewInstructions({
    instructions: input.instructions,
    reservedAmount: input.amount,
    allowedDestination: input.mint,
    allowedAccounts: input.allowedAccounts,
  });
  if (!review.ok) return { ok: false, signature: null, reason: review.reason, submit: false };
  maySubmitToNetwork();
  const signer = createTestSigner();
  const signature = sign(null, Buffer.from(input.txMessage), signer.privateKey).toString(
    "base64url",
  );
  return { ok: true, signature, reason: "submission_boundary_held", submit: false };
}

export async function startTestSigner(
  port = 0,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(async (request, response) => {
    if (
      request.method !== "POST" ||
      new URL(request.url ?? "/", "http://127.0.0.1").pathname !== "/sign"
    ) {
      response.writeHead(404);
      response.end();
      return;
    }
    const body = await readBody(request);
    let parsed: SignRequest;
    try {
      parsed = JSON.parse(body) as SignRequest;
    } catch {
      response.writeHead(400);
      response.end();
      return;
    }
    const result = signTestRequest(parsed);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(result));
  });
  await new Promise<void>((resolve) => server.listen(port, "0.0.0.0", () => resolve()));
  const address = server.address();
  const bound = address && typeof address === "object" ? address.port : port;
  return {
    url: `http://127.0.0.1:${bound}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}
