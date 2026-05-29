use anchor_lang::prelude::*;

// ═══════════════════════════════════════════════════════════════════
//  CYPER MARKET — COMPLETE STATE
//
//  Account hierarchy:
//  CyperMarket (1 global)
//    └── MarketGroup (1 per event)
//          └── Market (1 per tier — ACCURACY ONLY)
//                     OR 1 flat market for YesNo/MultiOutcome
//                └── Pool (YES/NO for binary | outcomes for multi | single for accuracy)
//                      └── Position (1 per user per pool)
//
//  ── STAKE MODEL ──────────────────────────────────────────────────
//  YesNo / MultiOutcome : VARIABLE stakes — any amount
//    → payout = stake_net + (stake_net / winner_pool_net) × loser_pool
//
//  Accuracy             : FIXED stake per tier ($1 / $10 / $100)
//    → payout = entry_fee + weighted_share_of_loser_pool
//    → weight = (1 / (1 + error/median))^6  — closer = more

//  GLOBAL CONFIG
//  Seeds: ["cyper_market"]
//  One per program deploy. Admin controls fees and treasury.

#[derive(InitSpace)]
#[account]
pub struct CyperMarket {
    pub bump: u8,
    pub authority: Pubkey,             // admin — can update fees, pause
    pub treasury: Pubkey,              // protocol fee destination
    pub default_protocol_fee_bps: u16, // 50 = 0.50% (YesNo/Multi: on total pool)
    pub default_lp_fee_bps: u16,       // 150 = 1.50% (YesNo/Multi: on total pool)
    // Accuracy fee is different — taken from loser pool only
    // stored separately so it can differ from YesNo/Multi fees
    pub accuracy_platform_fee_bps: u16, // 2000 = 20% of loser pool
    pub market_count: u64,              // total market groups ever created
    pub is_paused: bool,                // emergency pause
    pub _reserved: [u8; 64],
}

// ───────────────────────────────────────────────────────────────────
//  MARKET GROUP
//  Seeds: ["market_group", cyper_market, group_index as le_bytes]
//
//  One group = one real-world event (e.g. "Will BTC hit $100k?")
//
//  YesNo / MultiOutcome:
//    → 1 market per group (no tiers — variable stakes, anyone bets any amount)
//    → market_tier1/2/3 all None
//    → single_market = Some(pubkey)
//
//  Accuracy:
//    → 3 markets per group, one per tier ($1 / $10 / $100)
//    → market_tier1 = $1, market_tier2 = $10, market_tier3 = $100
//    → single_market = None
// ───────────────────────────────────────────────────────────────────
#[derive(InitSpace)]
#[account]
pub struct MarketGroup {
    pub bump: u8,
    pub group_index: u64,
    pub creator: Pubkey,
    pub market_type: MarketType,
    pub category: MarketCategory,

    #[max_len(200)]
    pub question: String,

    // oracle
    pub oracle_type: OracleType,
    pub oracle_feed: Pubkey, // Pyth feed pubkey (zero if creator-resolved)

    // timing
    pub lock_timestamp: i64,   // betting closes
    pub resolve_deadline: i64, // creator must resolve by this

    // bond
    pub creator_bond: u64, // USDC locked by creator ($10 min)
    pub bond_status: BondStatus,

    // ── market references ─────────────────────────────────────────
    // YesNo / MultiOutcome: one flat market (no tier split)
    pub single_market: Option<Pubkey>,

    // Accuracy only: three tiered markets ($1 / $10 / $100)
    pub market_tier1: Option<Pubkey>, // $1 tier
    pub market_tier2: Option<Pubkey>, // $10 tier
    pub market_tier3: Option<Pubkey>, // $100 tier

    // resolution
    pub resolved_value: Option<ResolvedValue>,
    pub resolved_at: Option<i64>,
    pub dispute_deadline: Option<i64>,

    // multi-outcome: outcome labels (max 4)
    #[max_len(4, 32)]
    pub outcome_labels: Vec<[u8; 32]>, // hashes of outcome strings

    pub status: GroupStatus,
    pub created_at: i64,
    pub _reserved: [u8; 128],
}

// ───────────────────────────────────────────────────────────────────
//  MARKET
//  Seeds: ["market", market_group, tier_byte]
//
//  YesNo / MultiOutcome:
//    tier_byte = 0 (only one market per group, no tier concept)
//    bet_size  = 0 (unused — variable stakes, no constraint)
//
//  Accuracy:
//    tier_byte = Tier as u8 (0=Micro, 1=Standard, 2=Whale)
//    bet_size  = fixed entry fee for this tier
// ───────────────────────────────────────────────────────────────────
#[derive(InitSpace)]
#[account]
pub struct Market {
    pub bump: u8,
    pub group: Pubkey,
    pub market_type: MarketType,

    // Accuracy only — tier and fixed bet size
    // YesNo/Multi: tier = Tier::Micro (placeholder), bet_size = 0
    pub tier: Tier,
    pub bet_size: u64, // 0 for variable-stake markets; entry fee for accuracy

    pub token_mint: Pubkey, // USDC mint

    // fee config
    // YesNo/Multi: lp_fee + protocol_fee applied to TOTAL pool
    // Accuracy:    lp_fee = 0, protocol_fee = accuracy_platform_fee_bps applied to LOSER pool
    pub lp_fee_bps: u16,
    pub protocol_fee_bps: u16,

    // pool pubkeys
    // YesNo:        [yes_pool, no_pool]
    // MultiOutcome: [outcome0, outcome1, outcome2, outcome3]
    // Accuracy:     [the_pool]
    #[max_len(4)]
    pub pools: Vec<Pubkey>,

    // aggregate stats (plaintext — safe to expose)
    pub total_participants: u32,
    pub total_volume: u64, // sum of all stakes

    pub status: MarketStatus,
    pub created_at: i64,
    pub settled_at: Option<i64>,
    pub _reserved: [u8; 64],
}

// ───────────────────────────────────────────────────────────────────
//  POOL
//  Seeds: ["pool", market, pool_index as u8]
//
//  YesNo:        pool_index 0 = YES, 1 = NO
//  MultiOutcome: pool_index 0-3 = each outcome
//  Accuracy:     pool_index 0 = the only pool
//
//  USDC vault: seeds ["vault", pool]
// ───────────────────────────────────────────────────────────────────
#[derive(InitSpace)]
#[account]
pub struct Pool {
    pub bump: u8,
    pub market: Pubkey,
    pub pool_index: u8,
    pub pool_type: PoolType,
    pub vault: Pubkey, // USDC token account owned by program

    // counters (plaintext — safe to show on UI)
    pub participant_count: u32,
    pub total_staked: u64, // sum of all stakes in this pool

    // accuracy-specific: running stats for curve display
    // these reveal the spread of predictions without revealing individual values
    pub acc_running_mean: Option<i64>,        // scaled ×1000
    pub acc_running_m2: Option<i64>,          // Welford variance accumulator
    pub acc_locked_median_error: Option<u64>, // frozen at lock time, revealed after settlement

    pub status: PoolStatus,
    pub _reserved: [u8; 64],
}

// ───────────────────────────────────────────────────────────────────
//  POSITION (encrypted)
//  Seeds: ["position", pool, user_wallet]
//
//  One per user per pool. PDA uniqueness = one bet per user per pool.
//
//  encrypted_payload contains:
//    YesNo:        encrypt({ side: u8 })          — 0=NO, 1=YES
//    MultiOutcome: encrypt({ outcome_index: u8 })  — 0-3
//    Accuracy:     encrypt({ value: u64 })          — predicted value × 1000
//
//  stake field:
//    YesNo/Multi:  actual USDC staked (any amount)
//    Accuracy:     fixed = pool.market.bet_size (enforced in place_bet)
// ───────────────────────────────────────────────────────────────────
#[derive(InitSpace)]
#[account]
pub struct Position {
    pub bump: u8,
    pub pool: Pubkey,
    pub market: Pubkey,
    pub group: Pubkey,
    pub user: Pubkey,

    // encrypted prediction — opaque until Arcium decrypts at settlement
    #[max_len(256)]
    pub encrypted_payload: Vec<u8>,

    // YesNo/Multi: amount user chose to stake (variable)
    // Accuracy:    = market.bet_size (fixed, enforced at instruction level)
    pub stake: u64,
    pub placed_at: i64,

    // filled by write_position_payouts after Arcium callback
    pub payout: u64, // 0 = loser; >0 = winner (stake_net + profit)
    pub status: PositionStatus,
    pub _reserved: [u8; 32],
}

// ───────────────────────────────────────────────────────────────────
//  BOND ACCOUNT
//  Seeds: ["bond", market_group]
//
//  Creator's security deposit. Never mixed with pool funds.
//  Returned after successful resolution, slashed if creator fails.
// ───────────────────────────────────────────────────────────────────
#[derive(InitSpace)]
#[account]
pub struct Bond {
    pub bump: u8,
    pub group: Pubkey,
    pub creator: Pubkey,
    pub amount: u64,   // 10_000_000 = $10 USDC minimum
    pub vault: Pubkey, // bond's own USDC token account
    pub status: BondStatus,
    pub _reserved: [u8; 32],
}

// ═══════════════════════════════════════════════════════════════════
//  ENUMS
// ═══════════════════════════════════════════════════════════════════

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum MarketType {
    YesNo,
    MultiOutcome,
    Accuracy,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum MarketCategory {
    Crypto,
    Politics,
    Sports,
    Tech,
    Economy,
    Culture,
    Beyond,
}

// Tier only has meaning for Accuracy markets.
// YesNo and MultiOutcome use Tier::Micro as a placeholder (tier_byte = 0).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum Tier {
    Micro,    // Accuracy $1  → bet_size = 1_000_000
    Standard, // Accuracy $10 → bet_size = 10_000_000
    Whale,    // Accuracy $100→ bet_size = 100_000_000
}

impl Tier {
    /// Returns the fixed entry fee for accuracy markets.
    /// Returns 0 for YesNo/Multi (variable stakes, not used).
    pub fn bet_size(&self) -> u64 {
        match self {
            Tier::Micro => 1_000_000,
            Tier::Standard => 10_000_000,
            Tier::Whale => 100_000_000,
        }
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum GroupStatus {
    Open,      // accepting bets
    Locked,    // betting closed, awaiting oracle
    Resolving, // oracle posted, dispute window active
    Settled,   // all pools settled, payouts done
    Voided,    // creator failed to resolve — all stakes returned
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum MarketStatus {
    Open,
    Locked,
    Settling, // queued to Arcium
    Settled,
    Voided,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum PoolStatus {
    Open,
    Locked,
    Settling,
    Settled,
    Voided,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum PositionStatus {
    Open,    // bet placed, market running
    Settled, // payout written, ready to claim
    Claimed, // user withdrew payout
    Voided,  // market voided — stake returned
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum PoolType {
    Yes,         // binary YES side
    No,          // binary NO side
    Outcome(u8), // multi-outcome index 0-3
    Accuracy,    // accuracy single pool
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum OracleType {
    Pyth,            // Pyth price feed — trustless
    CreatorResolved, // creator posts result — bond at risk
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum BondStatus {
    Locked,   // held during market lifetime
    Returned, // returned after successful resolution
    Slashed,  // sent to treasury after failed/bad resolution
}

// ResolvedValue encodes the oracle answer differently per market type
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum ResolvedValue {
    YesNo(bool),  // true = YES won, false = NO won
    Outcome(u8),  // index 0-3 of winning outcome
    Numeric(u64), // actual value × 1000 (e.g. $152.50 = 152_500)
}

// ═══════════════════════════════════════════════════════════════════
//  EVENTS
//  Emitted on-chain, indexed by backend for UI updates + notifications.
// ═══════════════════════════════════════════════════════════════════

#[event]
pub struct GroupCreated {
    pub group: Pubkey,
    pub creator: Pubkey,
    pub market_type: MarketType,
    pub category: MarketCategory,
    pub lock_timestamp: i64,
    pub resolve_deadline: i64,
    pub created_at: i64,
}

#[event]
pub struct MarketCreated {
    pub market: Pubkey,
    pub group: Pubkey,
    pub tier: Tier,    // Micro = placeholder for YesNo/Multi
    pub bet_size: u64, // 0 for YesNo/Multi (variable stakes)
}

#[event]
pub struct BetPlaced {
    pub position: Pubkey,
    pub market: Pubkey,
    pub group: Pubkey,
    pub pool: Pubkey,
    pub pool_index: u8,
    pub user: Pubkey,
    pub tier: Tier,
    pub stake: u64, // actual USDC staked (variable for YesNo/Multi, fixed for Accuracy)
    pub placed_at: i64,
    // prediction stays encrypted — not emitted
}

#[event]
pub struct GroupLocked {
    pub group: Pubkey,
    pub locked_at: i64,
    pub total_participants: u32,
}

#[event]
pub struct ResolutionPosted {
    pub group: Pubkey,
    pub oracle_type: OracleType,
    pub resolved_value: ResolvedValue,
    pub dispute_deadline: i64,
}

#[event]
pub struct SettlementQueued {
    pub market: Pubkey,
    pub pool: Pubkey,
    pub pool_index: u8,
    pub arcium_job_id: [u8; 32],
}

#[event]
pub struct PoolSettled {
    pub pool: Pubkey,
    pub market: Pubkey,
    pub group: Pubkey,
    pub total_staked: u64,
    pub total_winners: u32,
    pub total_losers: u32,
    pub prize_pool: u64,
    pub protocol_fee: u64,
    pub lp_fee: u64,
    pub settled_at: i64,
}

#[event]
pub struct PayoutClaimed {
    pub position: Pubkey,
    pub user: Pubkey,
    pub pool: Pubkey,
    pub market: Pubkey,
    pub payout: u64,
    pub claimed_at: i64,
}

#[event]
pub struct BondReturned {
    pub group: Pubkey,
    pub creator: Pubkey,
    pub amount: u64,
}

#[event]
pub struct BondSlashed {
    pub group: Pubkey,
    pub creator: Pubkey,
    pub amount: u64,
    pub reason: SlashReason,
}

#[event]
pub struct GroupVoided {
    pub group: Pubkey,
    pub voided_at: i64,
    pub reason: VoidReason,
}

#[event]
pub struct MarketGroupCancelled {
    pub group: Pubkey,
    pub creator: Pubkey,
    pub cancelled_at: i64,
}

// ═══════════════════════════════════════════════════════════════════
//  ERROR CODES
// ═══════════════════════════════════════════════════════════════════

#[error_code]
pub enum CyperError {
    // ── market creation ──
    #[msg("Lock timestamp must be at least 1 hour from now")]
    LockTooSoon,

    #[msg("Resolve deadline must be after lock timestamp")]
    InvalidDeadline,

    #[msg("Multi-outcome markets require between 2 and 4 outcomes")]
    InvalidOutcomeCount,

    #[msg("Invalid oracle feed account")]
    InvalidOracleFeed,

    #[msg("Insufficient bond — minimum 10 USDC required")]
    InsufficientBond,

    #[msg("Question exceeds maximum length of 200 bytes")]
    QuestionTooLong,

    // ── betting ──
    #[msg("Market is not open for betting")]
    MarketNotOpen,

    #[msg("Betting period has ended — market is locked")]
    MarketLocked,

    #[msg("Invalid pool index for this market type")]
    InvalidPoolIndex,

    #[msg("You have already placed a bet in this pool")]
    AlreadyBet,

    #[msg("Stake amount is below the minimum")]
    StakeTooLow,

    #[msg("Accuracy market requires exact tier entry fee")]
    WrongAccuracyStake,

    #[msg("Insufficient USDC balance")]
    InsufficientBalance,

    #[msg("Encrypted payload exceeds maximum size of 256 bytes")]
    InvalidPayloadSize,

    #[msg("Pool has reached maximum participant capacity")]
    PoolFull,

    // ── resolution ──
    #[msg("Market is not in locked status")]
    MarketNotLocked,

    #[msg("Only the registered oracle can post resolution")]
    UnauthorizedOracle,

    #[msg("Resolve deadline has not passed yet")]
    DeadlineNotReached,

    #[msg("Dispute window has not expired yet")]
    DisputeWindowActive,

    #[msg("Invalid resolved value for this market type")]
    InvalidResolvedValue,

    #[msg("Resolved outcome index out of range")]
    OutcomeOutOfRange,

    // ── settlement ──
    #[msg("Market is not in resolving status")]
    MarketNotResolving,

    #[msg("Pool is already settled")]
    PoolAlreadySettled,

    #[msg("Pool is already queued for settlement")]
    PoolAlreadyQueued,

    #[msg("Invalid ZK proof from Arcium")]
    InvalidZkProof,

    #[msg("Payout table does not match pool participants")]
    PayoutTableMismatch,

    #[msg("Pool is not in settled status")]
    PoolNotSettled,

    // ── claiming ──
    #[msg("Position is not in settled status")]
    PositionNotSettled,

    #[msg("Payout is zero — this position lost")]
    NothingToClaim,

    #[msg("Payout already claimed")]
    AlreadyClaimed,

    // ── bond ──
    #[msg("Bond is not in locked status")]
    BondNotLocked,

    #[msg("Market is not fully settled yet")]
    MarketNotFullySettled,

    // ── cancel / void ──
    #[msg("Cannot cancel — bets have already been placed")]
    BetsAlreadyPlaced,

    #[msg("Only the market creator can perform this action")]
    NotCreator,

    #[msg("Only the platform authority can perform this action")]
    NotAuthority,

    // ── general ──
    #[msg("Platform is currently paused")]
    PlatformPaused,

    #[msg("Arithmetic overflow")]
    Overflow,

    #[msg("Invalid token mint — only USDC accepted")]
    InvalidMint,
}

// ═══════════════════════════════════════════════════════════════════
//  HELPER ENUMS
// ═══════════════════════════════════════════════════════════════════

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum SlashReason {
    ResolveDeadlineMissed,
    DisputeUpheld,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum VoidReason {
    CreatorCancelled,
    ResolveDeadlineMissed,
    OracleFailure,
}
