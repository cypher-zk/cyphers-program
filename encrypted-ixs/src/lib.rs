use arcis::*;

//  CYPER MARKET — ARCIUM CIRCUITS (SIMPLIFIED)
//
//  Circuits do ONLY what requires encryption:
//    - YesNo/Multi: compare positions to resolved outcome → winner mask
//    - Accuracy: compute |prediction - resolved_value| → errors
//
//  Everything computable from public on-chain data is moved to the backend:
//    - Fee calculation (stakes are public)
//    - Payout computation (stakes are public, winner mask is decrypted)
//    - Median finding, weight calculation (errors are decrypted)
//
//  This reduces circuit complexity by ~90%+ while maintaining the same
//  privacy guarantees — positions/predictions remain hidden until settlement.

#[encrypted]
mod circuits {
    use arcis::*;

    // ── CIRCUIT 1 — YES/NO WINNER MASK ─────────────────────────
    //
    // Input:
    //   resolved_side : u8  — plaintext (0 = NO, 1 = YES)
    //   positions     : [u8; 8] — encrypted side per bettor
    //   count         : u32 — plaintext (actual bettors ≤ 8)
    //
    // Output:
    //   winner_mask   : [u8; 8] — 1 = winner, 0 = loser
    //
    // Cost: 8 encrypted u8 comparisons. Minimal.

    pub struct YesNoInput {
        pub resolved_side: u8,
        pub positions: [u8; 8],
        pub count: u32,
    }

    pub struct YesNoOutput {
        pub winner_mask: [u8; 8],
    }

    #[instruction]
    pub fn settle_yesno(input_ctxt: Enc<Shared, YesNoInput>) -> Enc<Shared, YesNoOutput> {
        let input = input_ctxt.to_arcis();

        let mut winner_mask = [0u8; 8];

        for i in 0..8 {
            if (i as u32) < input.count {
                winner_mask[i] = (input.positions[i] == input.resolved_side) as u8;
            }
        }

        input_ctxt.owner.from_arcis(YesNoOutput { winner_mask })
    }

    // ── CIRCUIT 2 — MULTI-OUTCOME WINNER MASK ──────────────────
    //
    // Same as YesNo but compares against outcome index (0-3).
    //
    // Cost: 8 encrypted u8 comparisons. Minimal.

    pub struct MultiOutcomeInput {
        pub resolved_outcome: u8,
        pub positions: [u8; 8],
        pub count: u32,
    }

    pub struct MultiOutcomeOutput {
        pub winner_mask: [u8; 8],
    }

    #[instruction]
    pub fn settle_multioutcome(
        input_ctxt: Enc<Shared, MultiOutcomeInput>,
    ) -> Enc<Shared, MultiOutcomeOutput> {
        let input = input_ctxt.to_arcis();

        let mut winner_mask = [0u8; 8];

        for i in 0..8 {
            if (i as u32) < input.count {
                winner_mask[i] = (input.positions[i] == input.resolved_outcome) as u8;
            }
        }

        input_ctxt
            .owner
            .from_arcis(MultiOutcomeOutput { winner_mask })
    }

    // ── CIRCUIT 3 — ACCURACY ERRORS ────────────────────────────
    //
    // Input:
    //   resolved_value : u64 — plaintext (oracle answer × 1000)
    //   positions      : [u64; 4] — encrypted predictions × 1000
    //   count          : u32 — plaintext (actual players ≤ 4)
    //
    // Output:
    //   errors : [u64; 4] — |prediction_i - resolved_value|
    //
    // Backend uses decrypted errors to compute:
    //   - median, winner/loser classification
    //   - weights, payouts, fees
    //
    // Cost: 4 encrypted u64 comparisons + 4 subtractions. Minimal.

    pub struct AccuracyInput {
        pub resolved_value: u64,
        pub positions: [u64; 4],
        pub count: u32,
    }

    pub struct AccuracyOutput {
        pub errors: [u64; 4],
    }

    #[instruction]
    pub fn settle_accuracy(input_ctxt: Enc<Shared, AccuracyInput>) -> Enc<Shared, AccuracyOutput> {
        let input = input_ctxt.to_arcis();

        let mut errors = [0u64; 4];

        for i in 0..4 {
            if (i as u32) < input.count {
                let pred = input.positions[i];
                let hi = if pred > input.resolved_value {
                    pred
                } else {
                    input.resolved_value
                };
                let lo = if pred < input.resolved_value {
                    pred
                } else {
                    input.resolved_value
                };
                errors[i] = hi - lo;
            }
        }

        input_ctxt.owner.from_arcis(AccuracyOutput { errors })
    }
}
