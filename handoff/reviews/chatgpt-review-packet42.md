# ChatGPT review of Packet 42 (REL-018), received 2026-12-05 ~9:36 PM ET

Verdict: proceed with REL-019. No additional design round is needed. Close one implementation item and verify two existing requirements.

## 1. Close N1: a production writer for the receipt fee
Find the existing service that produces the receipt fee and exercise it, or wire one before freezing the CI head. Required behavior:
- The trusted receipt/reconciliation service takes the fee from transaction evidence (Solana meta.fee, in lamports) and binds it to the known signature and account. It records the asset, raw amount and payer.
- A missing receipt or an unavailable fee stays unknown, never zero. Any outstanding fee commitment is preserved.
- Duplicate delivery and restart book the same transaction fee once. A later fee correction must not replay the fill.
- Paper-mode modeled fees stay distinguishable from confirmed transaction fees.
- Exercise the real producer against local RPC fixtures: success, a charged failure and missing metadata. Inserting fixture rows directly into the receipt table doesn't count.

No live requests or broadcasting.

## 2. Assert that the unused fee cap remains cash
Use the existing policy, with no other fees or commitments:

| Item | Expected |
|---|---|
| Allocation | 20 USDC-equivalent |
| Bound SOL valuation | 200 USDC/SOL |
| Entry fee cap | 0.02 USDC-equivalent |
| Signed input | 99,900,000 lamports = 19.98 USDC-equivalent |
| Settled network fee | 5,000 lamports = 0.001 USDC-equivalent |
| Total entry debit | 19.981 |
| Unused allocation returned to available cash | 0.019 |

The native ledger, valuation records, reservation release and authorizer balance must all agree after duplicate delivery and restart. FOMO counterfactual rows must leave these balances unchanged.

## 3. Isolate the exposure test
quote_reused instead of exposure_open is acceptable when both checks apply and the safety invariant holds. Don't require a fixed order of refusals.

Add one cross-run race with two distinct, fresh, otherwise-valid quote/order pairs for the same execution domain, account and mint. Assert exactly one authorization and one reservation.

## Build
- Build the exact final head, keep the OCI artifact, and rerun acceptance from that artifact. The patched-image results at 1d1e817 are supporting evidence only.
- If N1 needs code, include it and update the patch checksum before freezing. Otherwise point to its service-level evidence.
- Then build and test REL-019 with no further pre-build approval.
- All deployment and live-execution holds remain.
