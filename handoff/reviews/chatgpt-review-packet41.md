# ChatGPT review of Packet 41 (REL-017), received 2026-12-05 ~6:47 PM ET

Verdict: REL-017 is still rejected. For sizing, use a recorded Jupiter SOL→USDC quote. Keep FOMO fees out of the Jupiter execution profile. Put worker identity enforcement and real stack assertions in REL-018.

## 1. Bind allocation, valuation, order and signed input together
- The paper reporting unit is USDC-equivalent. A SOL→USDC quote is a valuation, not a conversion. Keep native asset amounts separately, and never show held SOL as a USDC balance.
- The trusted quote service persists an immutable reference quote: input/output mints, raw amounts, request and response timestamps, provider IDs, and expiry when supplied. The authorizer reads it by ID; the executor can't supply its own price.
- Sizing uses integer or exact-decimal math: L = floor((A − Fmax) / P × 10^9).
  - A is the allocation: 20 USDC-equivalent in the primary protocol.
  - Fmax is the bound maximum entry cash cost outside the quoted swap.
  - P is the bound USDC-per-SOL price.
  - L is the swap input in lamports.
  - Embedded fees don't go into Fmax.
  - Exit fee funding is reserved separately and not expensed right away.
  - Unused reserves and rounding residuals stay cash. Returns use the original allocation as the denominator.
  - Example: at 200 USDC/SOL with a 0.02 cap, L = 99,900,000.
- Then get the SOL→token order for exactly L. Require all of the following:
  - The order's inAmount and the decoded signed input both equal the authorized lamports.
  - Account, domain, assets, quote IDs, fee caps, minimum output and message hash all match the authorization.
  - Native balances cover the input, fees and existing commitments.
  - Fee-driven resizing produces a new matching order before authorization, and a signed transaction is never resized.
  - There is no fixed-lamport fallback.
- Settings are frozen in config, as engineering choices rather than proven optimal values:

  | Setting | Value |
  |---|---|
  | Reference freshness | At most 15 s from request dispatch, at authorization and at new signing |
  | Reference/order time difference | At most 5 s |
  | Provider expiry | Respected when it's earlier than the local limit |
  | Reference-query slippage | 50 bps; valuation uses outAmount |
  | Entry and exit swap slippage | 100 bps |
  | All-in round-trip cap | 10%, checked separately |
  | Missing, expired or inconsistent evidence | Refuse; no cached or default-price fallback |

- When freshness expires, a new quote may be taken within the original window. That can't reset T0, extend the deadline, or replace an uncertain signed attempt. Retrieving an existing signature is still allowed.
- At exit, keep the token→SOL result and its SOL→USDC valuation, recorded as a valuation unless a conversion actually happens. Primary inventory is the quoted outAmount. The slippage-floor sensitivity uses separate accounting.

## 2. Route-specific fees, with reservation separate from booking
- Jupiter managed execution is primary and FOMO is optional or manual. The preregistration's FOMO fee assumption needs an explicit, versioned amendment before scoring.
- Cost profiles:

  | Profile | Costs |
  |---|---|
  | Jupiter direct | Jupiter-route costs plus separately payable network costs; no FOMO surcharge |
  | FOMO lowest/other | Separately labeled counterfactual profiles under the pinned FOMO schedule |
  | Actual manual FOMO trade | Observed ticket or receipt costs; an unknown route stays unknown |

- Store each fee component with its asset, raw amount, payer, source and whether it's embedded.
  - Never sum raw amounts across assets.
  - Never subtract an embedded charge a second time.
- The authorizer validates and reserves costs. Trusted fill and receipt settlement books them, exactly once. Authorization or signing alone never creates an expense, but a failed transaction that was actually charged can still incur a fee.
- FOMO scenarios apply the modeled fee at every buy and sell, including partial sales, under a pinned schedule and rounding rule. They never change the Jupiter account's authoritative cash. A Jupiter quote plus a FOMO fee is a proxy, not evidence of a FOMO fill.

## 3. Lease ownership and stack assertions go into REL-018
- Executor workers get a small fixed set of distinct login roles, sharing one NOLOGIN group. There is no role per intent.
- Each worker gets only its own credentials and can't assume a sibling, authorizer, screen or owner role.
- Claim, renew, release, park and finalize go through constrained functions only. Remove direct authoritative claim and checkpoint writes.
- Functions take caller identity from session_user, never from a supplied worker_id (inside SECURITY DEFINER, current_user is the owner).
- Ownership is bound to worker identity, process instance, lease generation and database expiry.
- The lease stays at 120 s with 30 s renewal. An expired generation can't renew or finalize.
- A replacement worker keeps the original T0 and reconciles existing signatures.
- Test the actual worker logins on fresh and upgraded roles. Different role names that share credentials don't count as isolation.
- Replace the no-op stack-c.sh and stack-e.sh with runners that assert, and run them in CI against the candidate image.
  - They must fail on missing evidence or a violated invariant.
  - Scope: two-worker ownership and one signature, halt, fee shortfall, reserved cash, trusted fills, restart persistence, and uncertain exposure.
  - An injected wrong balance or duplicate signature must make the relevant runner fail.

## Final acceptance must explicitly cover
- G4: freshness is not deadline grace.
  - Test database time at deadline + 1 s with a supplied timestamp at deadline − 1 s. It must not authorize a new late fill.
  - Delayed booking of durable, on-time evidence keeps its original execution time.
- G3: check decoded transaction amounts and asset-denominated ledger rows.
  - Vary the SOL price and fees, and cover rounding, stale references, wrong currencies and duplicate settlement.
  - Correct-looking USD totals alone don't prove the sizing is right.
- Build REL-018 from the combined changes and accept its retained artifact. Production role application, live quotes, deployment and trading stay held.
