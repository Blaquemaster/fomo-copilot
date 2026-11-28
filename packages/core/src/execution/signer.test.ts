import { describe, expect, it } from "vitest";

import { signTestRequest } from "./signer.js";

describe("isolated test signer", () => {
  it("signs a reviewed message and cannot broadcast it", () => {
    const result = signTestRequest({
      txMessage: "mint-a:5:1",
      wallet: "primary",
      mint: "mint-a",
      amount: 5,
      instructions: [
        {
          programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
          destination: "mint-a",
          amount: 5,
          referencedAccounts: ["mint-a"],
        },
      ],
      allowedAccounts: ["mint-a"],
    });
    expect(result.ok).toBe(true);
    expect(result.submit).toBe(false);
    expect(result.reason).toBe("submission_boundary_held");
    expect(result.signature).toBeTruthy();
  });
});
