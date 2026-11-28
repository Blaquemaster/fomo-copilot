import { describe, expect, it } from "vitest";

import { creatorSnapshots } from "./collect.js";

describe("creator collection", () => {
  it("keeps holdings, sales, launches, and a shared funder that is not common control", () => {
    const [record] = creatorSnapshots({
      launches: [
        { creator: "creator-a", mint: "mint-held" },
        { creator: "creator-a", mint: "mint-sold" },
      ],
      sales: [{ creator: "creator-a", mint: "mint-sold", signature: "sig-sell" }],
      funding: [{ funder: "funder-1", wallet: "creator-a" }],
    });
    expect(record?.launches).toEqual(["mint-held", "mint-sold"]);
    expect(record?.holdings).toEqual(["mint-held"]);
    expect(record?.sales).toEqual(["mint-sold"]);
    expect(record?.relationships).toEqual([
      {
        creator: "creator-a",
        other: "funder-1",
        evidence: "shared_funder",
        commonControl: false,
      },
    ]);
  });
});
