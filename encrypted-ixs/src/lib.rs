use arcis::*;

//  CYPER MARKET — ARCIUM CIRCUITS
//  File: circuits.rs → builds to circuits.arcis
//
//  Three #[instruction] functions in one #[encrypted] mod block.
//  All run inside the Arcium MXE — no node sees plaintext positions.
//
//  ── STAKE MODEL
//  YesNo / MultiOutcome : variable stakes — any USDC amount
//    payout_i = stake_net_i + (stake_net_i / winner_pool_net) × loser_pool_net
//    fees taken from TOTAL pool (lp_fee + protocol_fee)
//
//  Accuracy             : fixed entry fee F per tier ($1 / $10 / $100)
//    payout_i = F + (w_i / Σw) × prize_pool  for winners
//    platform_fee taken from LOSER pool only (not total)
//    weight: w_i = (SCALE / (SCALE + rel_err_i))^6
//
//  ── ARRAY SIZES
//  YesNo / MultiOutcome : 16 positions — no sorting so cost is linear
//  Accuracy             : 8 positions  — median search is O(n²),
//                         smaller array cuts gate count significantly
//
//  ── ACCURACY BUILD FIXES (why we changed things)
//  FIX 1: Array 16→8 for accuracy
//    Old bubble sort was O(n²). 16→8 cuts sort-equivalent cost ~75%.
//
//  FIX 2: Bubble sort REPLACED with counting median
//    Sorting in MPC = O(n·log²(n)·bit_size) gate operations.
//    For n=16, u64: ~16,000 gates just for sort.
//    New approach: for each error[j], count how many errors[k] < errors[j].
//    The median is errors[j] where that count == ceil(n/2) - 1.
//    Same O(n²) comparisons, no sort state, no dynamic index.
//
//  FIX 3: No dynamic index sorted[median_idx]
//    Dynamic indexing on a secret index forces MPC to evaluate ALL
//    positions and mux-select → O(n) hidden comparisons per access.
//    Eliminated entirely by the counting median approach.
//
//  FIX 4: decay_exponent is compile-time const, not runtime u8
//    Runtime parameter → compiler unrolls all 8 iterations always.
//    Compile-time const DECAY_EXP = 6 → exactly 6 iterations known.
//
//  FIX 5: Branchless arithmetic instead of if/else on secret conditions
//    In MPC, both branches of an if/else always execute — cost = sum.
//    Using (condition) as u64 multiplied with values is equivalent
//    and makes the gate cost explicit rather than hidden.

// Compile-time constant — controls accuracy reward steepness

#[encrypted]
mod circuits {
    use arcis::*;

    // Higher = rewards more accurate predictions more aggressively
    // 6 is calibrated for typical accuracy markets
    const DECAY_EXP: u32 = 6;

    // Fixed-point scale for integer weight calculations (avoids floats)
    // All fractional math is scaled by this factor
    const SCALE: u64 = 10_000;

    //  CIRCUIT 1 — YES/NO SETTLEMENT
    //
    //  Input (encrypted per position):
    //    positions[i] : u8  — 0 = NO, 1 = YES
    //    stakes[i]    : u64 — plaintext (already public from BetPlaced events)
    //
    //  Logic:
    //    1. Compute net stake per position after fees
    //    2. Split positions into winner pool / loser pool by net stake
    //    3. Each winner gets their net stake back plus proportional
    //       share of the loser pool based on their stake weight:
    //       payout_i = stake_net_i + (stake_net_i / winner_pool_net) × loser_pool_net
    //
    //  Fees from TOTAL pool:
    //    lp_fee       = total × lp_fee_bps / 10_000     → creator
    //    protocol_fee = total × protocol_fee_bps / 10_000 → treasury

    pub struct YesNoInput {
        pub resolved_side: u8,     // 0 = NO won, 1 = YES won (oracle result)
        pub lp_fee_bps: u16,       // 150 = 1.5% → market creator
        pub protocol_fee_bps: u16, // 50  = 0.5% → protocol treasury
        pub positions: [u8; 16],   // encrypted: side per bettor
        pub stakes: [u64; 16],     // plaintext: USDC stake per bettor
        pub count: u32,            // actual number of bettors (≤16)
    }

    pub struct YesNoOutput {
        pub payouts: [u64; 16], // payout per bettor, 0 = loser
        pub winner_count: u32,
        pub loser_count: u32,
        pub lp_fee: u64,          // sent to creator in callback
        pub protocol_fee: u64,    // sent to treasury in callback
        pub winner_pool_net: u64, // for on-chain verification
        pub loser_pool_net: u64,
    }

    #[instruction]
    pub fn settle_yesno(input_ctxt: Enc<Shared, YesNoInput>) -> Enc<Shared, YesNoOutput> {
        let input = input_ctxt.to_arcis();

        let fee_bps = input.lp_fee_bps as u64 + input.protocol_fee_bps as u64;

        // ── Pass 1: net stakes + total ────────────────────────────
        // stakes are plaintext so this is cheap — no secret arithmetic here
        let mut stakes_net = [0u64; 16];
        let mut total_staked: u64 = 0;

        for i in 0..16 {
            if (i as u32) < input.count {
                let s = input.stakes[i];
                let fee = s * fee_bps / 10_000;
                stakes_net[i] = s - fee;
                total_staked += s;
            }
        }

        // fees computed once on plaintext total
        let lp_fee = total_staked * input.lp_fee_bps as u64 / 10_000;
        let protocol_fee = total_staked * input.protocol_fee_bps as u64 / 10_000;

        // ── Pass 2: split winner / loser pools ───────────────────
        // positions[i] is secret — comparison triggers bit decomposition
        // but unavoidable; only 16 comparisons total
        //
        // FIX 5: branchless arithmetic instead of if/else
        // (input.positions[i] == input.resolved_side) as u64
        //   = 1 if winner, 0 if loser — no branch, one comparison
        let mut winner_pool_net: u64 = 0;
        let mut loser_pool_net: u64 = 0;
        let mut winner_count: u32 = 0;
        let mut loser_count: u32 = 0;

        for i in 0..16 {
            if (i as u32) < input.count {
                let is_winner = (input.positions[i] == input.resolved_side) as u64;
                let is_loser = 1 - is_winner;

                winner_pool_net += stakes_net[i] * is_winner;
                loser_pool_net += stakes_net[i] * is_loser;
                winner_count += is_winner as u32;
                loser_count += is_loser as u32;
            }
        }

        // ── Pass 3: proportional payouts ─────────────────────────
        // payout_i = stake_net_i + (stake_net_i × loser_pool_net) / winner_pool_net
        // Division is expensive in MPC but unavoidable here — one per bettor
        let mut payouts = [0u64; 16];

        for i in 0..16 {
            if (i as u32) < input.count {
                let is_winner = (input.positions[i] == input.resolved_side) as u64;
                if winner_pool_net > 0 {
                    let winnings = stakes_net[i] * loser_pool_net / winner_pool_net;
                    // multiply by is_winner → losers get 0 without an if branch
                    payouts[i] = (stakes_net[i] + winnings) * is_winner;
                }
            }
        }

        input_ctxt.owner.from_arcis(YesNoOutput {
            payouts,
            winner_count,
            loser_count,
            lp_fee,
            protocol_fee,
            winner_pool_net,
            loser_pool_net,
        })
    }

    //  CIRCUIT 2 — MULTI-OUTCOME SETTLEMENT
    //
    //  Identical math to YesNo. outcome_index (0-3) replaces side (0-1).
    //  Winning outcome pool splits ALL losing outcome pools proportionally.
    //
    //  All positions across ALL outcome pools are passed combined.
    //  Backend aggregates positions from all pools before queuing.
    //
    //  Cost profile: same as YesNo — LOW.

    pub struct MultiOutcomeInput {
        pub resolved_outcome: u8, // 0-3: which outcome won (oracle result)
        pub lp_fee_bps: u16,
        pub protocol_fee_bps: u16,
        pub positions: [u8; 16], // encrypted: outcome_index per bettor
        pub stakes: [u64; 16],   // plaintext: USDC stake per bettor
        pub count: u32,
    }

    pub struct MultiOutcomeOutput {
        pub payouts: [u64; 16],
        pub winner_count: u32,
        pub loser_count: u32,
        pub lp_fee: u64,
        pub protocol_fee: u64,
        pub winner_pool_net: u64,
        pub loser_pool_net: u64,
    }

    #[instruction]
    pub fn settle_multioutcome(
        input_ctxt: Enc<Shared, MultiOutcomeInput>,
    ) -> Enc<Shared, MultiOutcomeOutput> {
        let input = input_ctxt.to_arcis();

        let fee_bps = input.lp_fee_bps as u64 + input.protocol_fee_bps as u64;

        // ── net stakes ────────────────────────────────────────────
        let mut stakes_net = [0u64; 16];
        let mut total_staked: u64 = 0;

        for i in 0..16 {
            if (i as u32) < input.count {
                let s = input.stakes[i];
                let fee = s * fee_bps / 10_000;
                stakes_net[i] = s - fee;
                total_staked += s;
            }
        }

        let lp_fee = total_staked * input.lp_fee_bps as u64 / 10_000;
        let protocol_fee = total_staked * input.protocol_fee_bps as u64 / 10_000;

        // ── winner / loser pools — FIX 5 branchless ──────────────
        let mut winner_pool_net: u64 = 0;
        let mut loser_pool_net: u64 = 0;
        let mut winner_count: u32 = 0;
        let mut loser_count: u32 = 0;

        for i in 0..16 {
            if (i as u32) < input.count {
                let is_winner = (input.positions[i] == input.resolved_outcome) as u64;
                let is_loser = 1 - is_winner;

                winner_pool_net += stakes_net[i] * is_winner;
                loser_pool_net += stakes_net[i] * is_loser;
                winner_count += is_winner as u32;
                loser_count += is_loser as u32;
            }
        }

        // ── proportional payouts ──────────────────────────────────
        let mut payouts = [0u64; 16];

        for i in 0..16 {
            if (i as u32) < input.count {
                let is_winner = (input.positions[i] == input.resolved_outcome) as u64;
                if winner_pool_net > 0 {
                    let winnings = stakes_net[i] * loser_pool_net / winner_pool_net;
                    payouts[i] = (stakes_net[i] + winnings) * is_winner;
                }
            }
        }

        input_ctxt.owner.from_arcis(MultiOutcomeOutput {
            payouts,
            winner_count,
            loser_count,
            lp_fee,
            protocol_fee,
            winner_pool_net,
            loser_pool_net,
        })
    }

    //  CIRCUIT 3 — ACCURACY SETTLEMENT
    //
    //  Input (encrypted per player):
    //    positions[i] : u64 — predicted value × 1000 (e.g. $100.50 = 100_500)
    //    All players in one tier lobby — same bet_size (fixed entry fee).
    //
    //  Algorithm (exact from design spec, all integer math):
    //    Step 1: error_i = |prediction_i - resolved_value|
    //    Step 2: find median_error without sorting (counting approach)
    //    Step 3: won_i = error_i < median_error  (STRICT less than)
    //    Step 4: loser_pool = loser_count × bet_size
    //    Step 5: platform_fee = loser_pool × accuracy_platform_fee_bps / 10_000
    //    Step 6: prize_pool = loser_pool - platform_fee
    //    Step 7: w_i = (SCALE / (SCALE + rel_err_i))^DECAY_EXP
    //            rel_err_i = (error_i × SCALE) / median_error
    //    Step 8: payout_i = bet_size + (w_i / Σw) × prize_pool
    //
    //  Fee structure:
    //    platform_fee from LOSER POOL only (not total pool)
    //    lp_fee = 0 for accuracy (no LP fee — only platform fee)
    //
    //  Array size: 8 (reduced from 16 — see FIX 1 comment at top)

    pub struct AccuracyInput {
        pub resolved_value: u64,            // oracle answer × 1000
        pub bet_size: u64,                  // fixed entry fee for this tier
        pub accuracy_platform_fee_bps: u16, // 2000 = 20% of loser pool
        pub positions: [u64; 8],            // encrypted: predicted value × 1000
        pub count: u32,                     // actual players in this pool (≤8)
    }

    pub struct AccuracyOutput {
        pub payouts: [u64; 8], // payout_i = bet_size + share for winners, 0 for losers
        pub winner_count: u32,
        pub loser_count: u32,
        pub median_error: u64, // revealed post-settlement for transparency
        pub prize_pool: u64,
        pub platform_fee: u64, // sent to treasury in accuracy_send_fees
    }

    #[instruction]
    pub fn settle_accuracy(input_ctxt: Enc<Shared, AccuracyInput>) -> Enc<Shared, AccuracyOutput> {
        let input = input_ctxt.to_arcis();
        let n = input.count as usize;

        //  Step 1: absolute errors
        // Branchless abs: hi - lo avoids if/else on secret comparison
        let mut errors = [0u64; 8];
        for i in 0..8 {
            if i < n {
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

        // Step 2: find median WITHOUT sorting
        //
        // FIX 2 + FIX 3: replace bubble sort + dynamic index
        //
        // For each errors[j], count how many errors[k] are strictly less.
        // errors[j] is the median when count == target_rank - 1
        // where target_rank = ceil(n/2) = floor((n+1)/2).
        //
        // Example: n=8, target_rank=4
        //   errors sorted would be: [20, 100, 250, 400, 480, 500, 700, 1000]
        //   median = errors where exactly 3 values are smaller = 400
        //   (the 4th value in 1-indexed sorted order)
        //
        // Tie handling: if two equal errors both have count == target_rank-1,
        // arithmetic accumulation picks the last one. This is deterministic
        // and consistent — both tied errors are effectively at the median.
        //
        // No dynamic index, no sort array, no sort state.

        let target_rank = (n as u64 + 1) / 2;

        let mut median_error: u64 = 0;

        for j in 0..8 {
            if j < n {
                // count how many errors are strictly less than errors[j]
                let mut rank: u64 = 0;
                for k in 0..8 {
                    if k < n {
                        // branchless comparison result as u64
                        rank += (errors[k] < errors[j]) as u64;
                    }
                }
                // is this the median position?
                let is_median = (rank == target_rank - 1) as u64;
                // arithmetic selection — no if/else on secret value
                median_error = median_error * (1 - is_median) + errors[j] * is_median;
            }
        }

        // Step 3: classify winners / losers
        // won = error < median_error  (strict less than — per spec)
        let mut winner_count: u32 = 0;
        let mut loser_count: u32 = 0;

        for i in 0..8 {
            if i < n {
                // FIX 5: branchless classification
                let is_winner = (errors[i] < median_error) as u32;
                winner_count += is_winner;
                loser_count += 1 - is_winner;
            }
        }

        //  Step 4-6: pool math
        // All values computed from plaintext inputs — cheap
        let loser_pool = loser_count as u64 * input.bet_size;
        let platform_fee = loser_pool * input.accuracy_platform_fee_bps as u64 / 10_000;
        let prize_pool = loser_pool - platform_fee;

        //  Step 7: winner weights
        //
        // w_i = (SCALE / (SCALE + rel_err_i)) ^ DECAY_EXP
        // rel_err_i = (error_i × SCALE) / median_error
        //
        // FIX 3: DECAY_EXP is compile-time const = 6
        //   → compiler sees exactly 6 multiplications
        //
        // FIX 4: explicit multiplications instead of runtime loop
        //   w = s^6 / denom^6  written as 6 explicit mults
        //   Old: for j in 0..8 { if j < decay_exp { w = w * s / d; } }
        //   New: w = s*s*s*s*s*s / (d*d*d*d*d*d)  — no loop, no branch
        //
        // u128 prevents overflow: SCALE^6 = 10^24, fits in u128 (max 3.4×10^38)

        let mut weights = [0u128; 8];
        let mut total_weight = 0u128;

        for i in 0..8 {
            if i < n && errors[i] < median_error {
                // relative error scaled to SCALE units
                // 0 = perfect prediction, SCALE = error equals median
                let rel_err: u64 = if median_error == 0 {
                    0
                } else {
                    errors[i] * SCALE / median_error
                };

                let d = (SCALE + rel_err) as u128; // denominator
                let s = SCALE as u128; // numerator scale

                // FIX 4: 6 explicit multiplications — no loop variable
                let w = s * s * s * s * s * s / (d * d * d * d * d * d);

                weights[i] = w;
                total_weight += w;
            }
        }

        //  Step 8: final payouts
        // payout_i = bet_size + (w_i / Σw) × prize_pool
        // winners get their entry fee back plus proportional profit share
        let mut payouts = [0u64; 8];

        if total_weight > 0 {
            for i in 0..8 {
                if i < n && weights[i] > 0 {
                    let share = (weights[i] * prize_pool as u128 / total_weight) as u64;
                    payouts[i] = input.bet_size + share;
                }
            }
        }
        // losers: payouts[i] stays 0 (initialised above)

        input_ctxt.owner.from_arcis(AccuracyOutput {
            payouts,
            winner_count,
            loser_count,
            median_error,
            prize_pool,
            platform_fee,
        })
    }
}
