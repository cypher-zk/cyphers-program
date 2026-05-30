use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};
use arcium_anchor::prelude::*;

pub mod states;
use states::*;

declare_id!("CYPHERKLYj1bZtWv7Xut6Snw13ab1DwdJia5ZSEeVeej");

// // Computation definition offsets — one per market type
const COMP_DEF_OFFSET_YESNO: u32 = comp_def_offset("settle_yesno");
const COMP_DEF_OFFSET_MULTIOUTCOME: u32 = comp_def_offset("settle_multioutcome");
const COMP_DEF_OFFSET_ACCURACY: u32 = comp_def_offset("settle_accuracy");

// Minimum bond to create a market ($10 USDC)
const MIN_BOND: u64 = 10_000_000;

// Minimum stake for variable-stake markets ($0.10 USDC — anti-spam)
const MIN_VARIABLE_STAKE: u64 = 100_000;

// Minimum lock time from now
const MIN_LOCK_OFFSET: i64 = 3600; // 1 hour

// Dispute window after oracle posts
const DISPUTE_WINDOW: i64 = 3600; // 1 hour

#[arcium_program]
pub mod cypher_program {
    use super::*;

    pub fn init_yesno_comp_def(ctx: Context<InitYesNoCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, None)?;
        Ok(())
    }

    pub fn init_multioutcome_comp_def(ctx: Context<InitMultiOutcomeCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, None)?;
        Ok(())
    }

    pub fn init_accuracy_comp_def(ctx: Context<InitAccuracyCompDef>) -> Result<()> {
        init_computation_def(ctx.accounts, None)?;
        Ok(())
    }

    // 1. INITIALIZE PLATFORM
    //  Called once. Creates the global CyperMarket config account.

    pub fn initialize(
        ctx: Context<Initialize>,
        protocol_fee_bps: u16, // 50  = 0.5%  (YesNo/Multi: on total pool)
        lp_fee_bps: u16,       // 150 = 1.5%  (YesNo/Multi: on total pool)
        accuracy_platform_fee_bps: u16, // 2000 = 20% (Accuracy: on loser pool)
    ) -> Result<()> {
        let config = &mut ctx.accounts.cyper_market;
        config.bump = ctx.bumps.cyper_market;
        config.authority = ctx.accounts.authority.key();
        config.treasury = ctx.accounts.treasury.key();
        config.default_protocol_fee_bps = protocol_fee_bps;
        config.default_lp_fee_bps = lp_fee_bps;
        config.accuracy_platform_fee_bps = accuracy_platform_fee_bps;
        config.market_count = 0;
        config.is_paused = false;
        Ok(())
    }

    //  2. CREATE MARKET GROUP
    //  Creates the event. Locks creator bond.
    //  For YesNo/Multi: creates one flat market + pools immediately.
    //  For Accuracy: creates the group shell; call create_tier_market ×3 next.

    pub fn create_market_group(
        ctx: Context<CreateMarketGroup>,
        market_type: MarketType,
        category: MarketCategory,
        question: String,
        oracle_type: OracleType,
        lock_timestamp: i64,
        resolve_deadline: i64,
        outcome_labels: Vec<[u8; 32]>, // empty for YesNo/Accuracy; 2-4 for Multi
    ) -> Result<()> {
        let config = &mut ctx.accounts.cyper_market;
        require!(!config.is_paused, CyperError::PlatformPaused);

        let clock = Clock::get()?;

        require!(
            lock_timestamp >= clock.unix_timestamp + MIN_LOCK_OFFSET,
            CyperError::LockTooSoon
        );
        require!(
            resolve_deadline > lock_timestamp,
            CyperError::InvalidDeadline
        );
        require!(question.len() <= 200, CyperError::QuestionTooLong);

        // Multi-outcome: 2–4 outcomes
        if market_type == MarketType::MultiOutcome {
            require!(
                outcome_labels.len() >= 2 && outcome_labels.len() <= 4,
                CyperError::InvalidOutcomeCount
            );
        }

        // Lock creator bond ($10 USDC)
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.creator_usdc.to_account_info(),
                    to: ctx.accounts.bond_vault.to_account_info(),
                    authority: ctx.accounts.creator.to_account_info(),
                },
            ),
            MIN_BOND,
        )?;

        // Write MarketGroup PDA
        let group = &mut ctx.accounts.market_group;
        group.bump = ctx.bumps.market_group;
        group.group_index = config.market_count;
        group.creator = ctx.accounts.creator.key();
        group.market_type = market_type;
        group.category = category;
        group.question = question;
        group.oracle_type = oracle_type;
        group.oracle_feed = ctx.accounts.oracle_feed.key();
        group.lock_timestamp = lock_timestamp;
        group.resolve_deadline = resolve_deadline;
        group.creator_bond = MIN_BOND;
        group.bond_status = BondStatus::Locked;
        group.single_market = None; // filled by create_flat_market (YesNo/Multi)
        group.market_tier1 = None; // filled by create_tier_market (Accuracy)
        group.market_tier2 = None;
        group.market_tier3 = None;
        group.resolved_value = None;
        group.resolved_at = None;
        group.dispute_deadline = None;
        group.outcome_labels = outcome_labels;
        group.status = GroupStatus::Open;
        group.created_at = clock.unix_timestamp;

        // Write Bond PDA
        let bond = &mut ctx.accounts.bond;
        bond.bump = ctx.bumps.bond;
        bond.group = group.key();
        bond.creator = ctx.accounts.creator.key();
        bond.amount = MIN_BOND;
        bond.vault = ctx.accounts.bond_vault.key();
        bond.status = BondStatus::Locked;

        config.market_count += 1;

        emit!(GroupCreated {
            group: group.key(),
            creator: ctx.accounts.creator.key(),
            market_type,
            category,
            lock_timestamp,
            resolve_deadline,
            created_at: clock.unix_timestamp,
        });

        Ok(())
    }

    //  3a. CREATE FLAT MARKET (YesNo / MultiOutcome)
    //  Single market per group. No tier. Variable stakes.
    //  Creates the Market PDA. Pool PDAs created separately.
    //  Called once after create_market_group for YesNo/Multi.

    pub fn create_flat_market(ctx: Context<CreateFlatMarket>) -> Result<()> {
        let group = &mut ctx.accounts.market_group;
        let config = &ctx.accounts.cyper_market;
        let clock = Clock::get()?;

        require!(
            group.market_type == MarketType::YesNo || group.market_type == MarketType::MultiOutcome,
            CyperError::InvalidResolvedValue // wrong market type
        );
        require!(
            group.single_market.is_none(),
            CyperError::PoolAlreadySettled
        ); // already created

        let market = &mut ctx.accounts.market;
        market.bump = ctx.bumps.market;
        market.group = group.key();
        market.market_type = group.market_type;
        market.tier = Tier::Micro; // placeholder — not used for variable-stake markets
        market.bet_size = 0; // variable stakes — no fixed size
        market.token_mint = ctx.accounts.usdc_mint.key();
        market.lp_fee_bps = config.default_lp_fee_bps;
        market.protocol_fee_bps = config.default_protocol_fee_bps;
        market.total_participants = 0;
        market.total_volume = 0;
        market.status = MarketStatus::Open;
        market.created_at = clock.unix_timestamp;
        market.settled_at = None;
        market.pools = vec![];

        group.single_market = Some(market.key());

        emit!(MarketCreated {
            market: market.key(),
            group: group.key(),
            tier: Tier::Micro,
            bet_size: 0,
        });

        Ok(())
    }

    //  3b. CREATE TIER MARKET (Accuracy only)
    //  Called 3 times — once per tier ($1 / $10 / $100).
    //  Each creates a Market PDA with a fixed bet_size.

    pub fn create_tier_market(ctx: Context<CreateTierMarket>, tier: Tier) -> Result<()> {
        let group = &mut ctx.accounts.market_group;
        let config = &ctx.accounts.cyper_market;
        let clock = Clock::get()?;

        require!(
            group.market_type == MarketType::Accuracy,
            CyperError::InvalidResolvedValue // wrong market type
        );

        let market = &mut ctx.accounts.market;
        market.bump = ctx.bumps.market;
        market.group = group.key();
        market.market_type = MarketType::Accuracy;
        market.tier = tier;
        market.bet_size = tier.bet_size(); // FIXED — enforced in place_bet_accuracy
        market.token_mint = ctx.accounts.usdc_mint.key();
        market.lp_fee_bps = 0; // Accuracy has no LP fee — only platform fee from loser pool
        market.protocol_fee_bps = config.accuracy_platform_fee_bps;
        market.total_participants = 0;
        market.total_volume = 0;
        market.status = MarketStatus::Open;
        market.created_at = clock.unix_timestamp;
        market.settled_at = None;
        market.pools = vec![];

        // link tier back to group
        match tier {
            Tier::Micro => group.market_tier1 = Some(market.key()),
            Tier::Standard => group.market_tier2 = Some(market.key()),
            Tier::Whale => group.market_tier3 = Some(market.key()),
        }

        emit!(MarketCreated {
            market: market.key(),
            group: group.key(),
            tier,
            bet_size: tier.bet_size(),
        });

        Ok(())
    }

    //  3c. CREATE POOL
    //  Creates the Pool PDA and its USDC vault.
    //  Call once per pool after create_flat_market (YesNo/Multi) or create_tier_market (Accuracy).

    pub fn create_pool(
        ctx: Context<CreatePool>,
        pool_index: u8,
        pool_type: PoolType,
    ) -> Result<()> {
        let market = &mut ctx.accounts.market;
        let pool = &mut ctx.accounts.pool;

        pool.bump = ctx.bumps.pool;
        pool.market = market.key();
        pool.pool_index = pool_index;
        pool.pool_type = pool_type;
        pool.vault = ctx.accounts.pool_vault.key();
        pool.participant_count = 0;
        pool.total_staked = 0;
        pool.acc_running_mean = None;
        pool.acc_running_m2 = None;
        pool.acc_locked_median_error = None;
        pool.status = PoolStatus::Open;

        market.pools.push(pool.key());

        Ok(())
    }

    //  4a. PLACE BET — YesNo / MultiOutcome (variable stake)
    //  User sends any USDC amount (above MIN_VARIABLE_STAKE).
    //  Encrypted payload = { side: u8 } or { outcome_index: u8 }.
    //  One bet per user per pool (enforced by PDA seeds).

    pub fn place_bet(
        ctx: Context<PlaceBet>,
        pool_index: u8,
        encrypted_payload: Vec<u8>, // Arcium-encrypted prediction
        stake_amount: u64,          // user-chosen USDC stake (6 dp)
    ) -> Result<()> {
        let group = &ctx.accounts.market_group;
        let market = &mut ctx.accounts.market;
        let pool = &mut ctx.accounts.pool;
        let clock = Clock::get()?;

        require!(
            !ctx.accounts.cyper_market.is_paused,
            CyperError::PlatformPaused
        );
        require!(group.status == GroupStatus::Open, CyperError::MarketNotOpen);
        require!(
            clock.unix_timestamp < group.lock_timestamp,
            CyperError::MarketLocked
        );
        require!(pool.status == PoolStatus::Open, CyperError::MarketNotOpen);
        require!(stake_amount >= MIN_VARIABLE_STAKE, CyperError::StakeTooLow);
        require!(
            encrypted_payload.len() <= 256,
            CyperError::InvalidPayloadSize
        );

        // Pool capacity guard — circuit arrays are fixed at 16 slots for YesNo/MultiOutcome.
        // Without this, bets beyond slot 16 are silently ignored at settlement and USDC is locked.
        require!(pool.participant_count < 16, CyperError::PoolFull);

        // validate pool_index per market type
        match group.market_type {
            MarketType::YesNo => require!(pool_index <= 1, CyperError::InvalidPoolIndex),
            MarketType::MultiOutcome => require!(
                pool_index < group.outcome_labels.len() as u8,
                CyperError::InvalidPoolIndex
            ),
            MarketType::Accuracy => return Err(CyperError::InvalidPoolIndex.into()),
        }

        // Transfer user-chosen USDC amount to pool vault
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.user_usdc.to_account_info(),
                    to: ctx.accounts.pool_vault.to_account_info(),
                    authority: ctx.accounts.user.to_account_info(),
                },
            ),
            stake_amount,
        )?;

        // Create Position PDA (fails if already exists = one bet per user per pool)
        let position = &mut ctx.accounts.position;
        position.bump = ctx.bumps.position;
        position.pool = pool.key();
        position.market = market.key();
        position.group = group.key();
        position.user = ctx.accounts.user.key();
        position.encrypted_payload = encrypted_payload;
        position.stake = stake_amount; // actual variable amount
        position.placed_at = clock.unix_timestamp;
        position.payout = 0;
        position.status = PositionStatus::Open;

        // Update pool counters
        pool.participant_count = pool
            .participant_count
            .checked_add(1)
            .ok_or(CyperError::Overflow)?;
        pool.total_staked = pool
            .total_staked
            .checked_add(stake_amount)
            .ok_or(CyperError::Overflow)?;

        // Update market totals
        market.total_participants = market
            .total_participants
            .checked_add(1)
            .ok_or(CyperError::Overflow)?;
        market.total_volume = market
            .total_volume
            .checked_add(stake_amount)
            .ok_or(CyperError::Overflow)?;

        emit!(BetPlaced {
            position: position.key(),
            market: market.key(),
            group: group.key(),
            pool: pool.key(),
            pool_index,
            user: ctx.accounts.user.key(),
            tier: market.tier,
            stake: stake_amount, // amount is public — prediction stays private
            placed_at: clock.unix_timestamp,
        });

        Ok(())
    }

    //  4b. PLACE BET — Accuracy (fixed stake per tier)
    //  User pays exactly market.bet_size. No choice of amount.
    //  Encrypted payload = { value: u64 } (prediction × 1000).

    pub fn place_bet_accuracy(
        ctx: Context<PlaceBetAccuracy>,
        encrypted_payload: Vec<u8>,
    ) -> Result<()> {
        let group = &ctx.accounts.market_group;
        let market = &mut ctx.accounts.market;
        let pool = &mut ctx.accounts.pool;
        let clock = Clock::get()?;

        require!(
            !ctx.accounts.cyper_market.is_paused,
            CyperError::PlatformPaused
        );
        require!(group.status == GroupStatus::Open, CyperError::MarketNotOpen);
        require!(
            clock.unix_timestamp < group.lock_timestamp,
            CyperError::MarketLocked
        );
        require!(pool.status == PoolStatus::Open, CyperError::MarketNotOpen);
        require!(
            group.market_type == MarketType::Accuracy,
            CyperError::InvalidPoolIndex
        );
        require!(
            encrypted_payload.len() <= 256,
            CyperError::InvalidPayloadSize
        );

        // Pool capacity guard — circuit array is fixed at 8 slots for Accuracy.
        // Without this, bets beyond slot 8 are silently ignored at settlement and USDC is locked.
        require!(pool.participant_count < 8, CyperError::PoolFull);

        // Fixed amount — exactly the tier's entry fee
        let bet_size = market.bet_size;

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.user_usdc.to_account_info(),
                    to: ctx.accounts.pool_vault.to_account_info(),
                    authority: ctx.accounts.user.to_account_info(),
                },
            ),
            bet_size,
        )?;

        let position = &mut ctx.accounts.position;
        position.bump = ctx.bumps.position;
        position.pool = pool.key();
        position.market = market.key();
        position.group = group.key();
        position.user = ctx.accounts.user.key();
        position.encrypted_payload = encrypted_payload;
        position.stake = bet_size; // fixed = tier entry fee
        position.placed_at = clock.unix_timestamp;
        position.payout = 0;
        position.status = PositionStatus::Open;

        pool.participant_count = pool
            .participant_count
            .checked_add(1)
            .ok_or(CyperError::Overflow)?;
        pool.total_staked = pool
            .total_staked
            .checked_add(bet_size)
            .ok_or(CyperError::Overflow)?;

        market.total_participants = market
            .total_participants
            .checked_add(1)
            .ok_or(CyperError::Overflow)?;
        market.total_volume = market
            .total_volume
            .checked_add(bet_size)
            .ok_or(CyperError::Overflow)?;

        emit!(BetPlaced {
            position: position.key(),
            market: market.key(),
            group: group.key(),
            pool: pool.key(),
            pool_index: 0, // accuracy always pool_index = 0
            user: ctx.accounts.user.key(),
            tier: market.tier,
            stake: bet_size,
            placed_at: clock.unix_timestamp,
        });

        Ok(())
    }

    //  5. LOCK MARKET
    //  Permissionless — anyone can call after lock_timestamp.
    //  Stops new bets.

    pub fn lock_market(ctx: Context<LockMarket>) -> Result<()> {
        let group = &mut ctx.accounts.market_group;
        let clock = Clock::get()?;

        require!(group.status == GroupStatus::Open, CyperError::MarketNotOpen);
        require!(
            clock.unix_timestamp >= group.lock_timestamp,
            CyperError::LockTooSoon
        );

        group.status = GroupStatus::Locked;

        emit!(GroupLocked {
            group: group.key(),
            locked_at: clock.unix_timestamp,
            total_participants: ctx
                .accounts
                .market_ref
                .as_ref()
                .map_or(0, |m| m.total_participants),
        });

        Ok(())
    }

    //  6. POST RESOLUTION
    //  Oracle or creator posts the real-world answer.
    //  Starts 1-hour dispute window.
    // Minimum bond to create a market ($10 USDC)
    const MIN_BOND: u64 = 10_000_000;

    pub fn post_resolution(
        ctx: Context<PostResolution>,
        resolved_value: ResolvedValue,
    ) -> Result<()> {
        let group = &mut ctx.accounts.market_group;
        let clock = Clock::get()?;

        require!(
            group.status == GroupStatus::Locked,
            CyperError::MarketNotLocked
        );

        // validate resolved value type matches market type
        match (group.market_type, resolved_value) {
            (MarketType::YesNo, ResolvedValue::YesNo(_)) => {}
            (MarketType::MultiOutcome, ResolvedValue::Outcome(idx)) => {
                require!(
                    idx < group.outcome_labels.len() as u8,
                    CyperError::OutcomeOutOfRange
                );
            }
            (MarketType::Accuracy, ResolvedValue::Numeric(_)) => {}
            _ => return Err(CyperError::InvalidResolvedValue.into()),
        }

        // verify signer authority
        match group.oracle_type {
            OracleType::Pyth => {
                require!(
                    ctx.accounts.oracle_signer.key() == group.oracle_feed,
                    CyperError::UnauthorizedOracle
                );
            }
            OracleType::CreatorResolved => {
                require!(
                    ctx.accounts.oracle_signer.key() == group.creator,
                    CyperError::UnauthorizedOracle
                );
            }
        }

        let dispute_deadline = clock.unix_timestamp + DISPUTE_WINDOW;
        group.resolved_value = Some(resolved_value);
        group.resolved_at = Some(clock.unix_timestamp);
        group.dispute_deadline = Some(dispute_deadline);
        group.status = GroupStatus::Resolving;

        emit!(ResolutionPosted {
            group: group.key(),
            oracle_type: group.oracle_type,
            resolved_value,
            dispute_deadline,
        });

        Ok(())
    }

    //  7a. QUEUE SETTLEMENT — YES/NO
    //  Called by backend after dispute window expires.
    //  Passes all encrypted positions + their stakes to Arcium.
    //  Stakes are plaintext (already public from BetPlaced events).

    pub fn queue_settlement_yesno(
        ctx: Context<QueueSettlementYesNo>,
        computation_offset: u64,
        encrypted_positions: Vec<[u8; 32]>, // encrypted side per position
        stakes: Vec<u64>,                   // plaintext stake per position (public)
        pubkey: [u8; 32],
        nonce: u128,
        resolved_side: u8,
    ) -> Result<()> {
        let clock = Clock::get()?;

        require!(
            ctx.accounts.market_group.status == GroupStatus::Resolving,
            CyperError::MarketNotResolving
        );
        require!(
            ctx.accounts.pool.status == PoolStatus::Locked,
            CyperError::PoolAlreadyQueued
        );
        require!(
            clock.unix_timestamp > ctx.accounts.market_group.dispute_deadline.unwrap_or(0),
            CyperError::DisputeWindowActive
        );
        require!(
            encrypted_positions.len() == stakes.len(),
            CyperError::PayoutTableMismatch
        );

        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;

        // Build Arcium args:
        //   - plaintext oracle params (resolved_side, fee bps)
        //   - plaintext stakes (already public on-chain)
        //   - encrypted side per position
        let mut args = ArgBuilder::new()
            .x25519_pubkey(pubkey)
            .plaintext_u128(nonce)
            .plaintext_u8(resolved_side)
            .plaintext_u16(ctx.accounts.market.lp_fee_bps)
            .plaintext_u16(ctx.accounts.market.protocol_fee_bps)
            .plaintext_u32(encrypted_positions.len() as u32);

        // plaintext stakes
        for s in stakes.iter() {
            args = args.plaintext_u64(*s);
        }
        // encrypted side
        for ct in encrypted_positions.iter() {
            args = args.encrypted_u8(*ct);
        }

        queue_computation(
            ctx.accounts,
            computation_offset,
            args.build(),
            vec![SettleYesnoCallback::callback_ix(
                computation_offset,
                &ctx.accounts.mxe_account,
                &[],
            )?],
            1,
            0,
        )?;

        ctx.accounts.pool.status = PoolStatus::Settling;

        let mut job_id = [0u8; 32];
        job_id[..8].copy_from_slice(&computation_offset.to_le_bytes());

        emit!(SettlementQueued {
            market: ctx.accounts.market.key(),
            pool: ctx.accounts.pool.key(),
            pool_index: ctx.accounts.pool.pool_index,
            arcium_job_id: job_id,
        });

        Ok(())
    }

    //  7b. QUEUE SETTLEMENT — MULTI-OUTCOME
    //  Same pattern as YesNo. Passes positions from all outcome
    //  pools combined into one Arcium job.

    pub fn queue_settlement_multioutcome(
        ctx: Context<QueueSettlementMultiOutcome>,
        computation_offset: u64,
        encrypted_positions: Vec<[u8; 32]>,
        stakes: Vec<u64>,
        pubkey: [u8; 32],
        nonce: u128,
        resolved_outcome: u8,
    ) -> Result<()> {
        let clock = Clock::get()?;

        require!(
            ctx.accounts.market_group.status == GroupStatus::Resolving,
            CyperError::MarketNotResolving
        );
        require!(
            ctx.accounts.pool.status == PoolStatus::Locked,
            CyperError::PoolAlreadyQueued
        );
        require!(
            clock.unix_timestamp > ctx.accounts.market_group.dispute_deadline.unwrap_or(0),
            CyperError::DisputeWindowActive
        );
        require!(
            encrypted_positions.len() == stakes.len(),
            CyperError::PayoutTableMismatch
        );

        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;

        let mut args = ArgBuilder::new()
            .x25519_pubkey(pubkey)
            .plaintext_u128(nonce)
            .plaintext_u8(resolved_outcome)
            .plaintext_u16(ctx.accounts.market.lp_fee_bps)
            .plaintext_u16(ctx.accounts.market.protocol_fee_bps)
            .plaintext_u32(encrypted_positions.len() as u32);

        for s in stakes.iter() {
            args = args.plaintext_u64(*s);
        }
        for ct in encrypted_positions.iter() {
            args = args.encrypted_u8(*ct);
        }

        queue_computation(
            ctx.accounts,
            computation_offset,
            args.build(),
            vec![SettleMultioutcomeCallback::callback_ix(
                computation_offset,
                &ctx.accounts.mxe_account,
                &[],
            )?],
            1,
            0,
        )?;

        ctx.accounts.pool.status = PoolStatus::Settling;

        Ok(())
    }

    //  7c. QUEUE SETTLEMENT — ACCURACY
    //  Fixed stakes — no stakes array needed (all = market.bet_size).

    pub fn queue_settlement_accuracy(
        ctx: Context<QueueSettlementAccuracy>,
        computation_offset: u64,
        encrypted_positions: Vec<[u8; 32]>, // encrypted predicted value per position
        pubkey: [u8; 32],
        nonce: u128,
        resolved_value: u64, // oracle answer × 1000
        decay_exponent: u8,  // default 6
    ) -> Result<()> {
        let clock = Clock::get()?;

        require!(
            ctx.accounts.market_group.status == GroupStatus::Resolving,
            CyperError::MarketNotResolving
        );
        require!(
            ctx.accounts.pool.status == PoolStatus::Locked,
            CyperError::PoolAlreadyQueued
        );
        require!(
            clock.unix_timestamp > ctx.accounts.market_group.dispute_deadline.unwrap_or(0),
            CyperError::DisputeWindowActive
        );

        ctx.accounts.sign_pda_account.bump = ctx.bumps.sign_pda_account;

        let mut args = ArgBuilder::new()
            .x25519_pubkey(pubkey)
            .plaintext_u128(nonce)
            .plaintext_u64(resolved_value)
            .plaintext_u64(ctx.accounts.market.bet_size) // fixed entry fee
            .plaintext_u16(ctx.accounts.market.protocol_fee_bps) // = accuracy_platform_fee_bps
            .plaintext_u8(decay_exponent)
            .plaintext_u32(encrypted_positions.len() as u32);

        for ct in encrypted_positions.iter() {
            args = args.encrypted_u64(*ct);
        }

        queue_computation(
            ctx.accounts,
            computation_offset,
            args.build(),
            vec![SettleAccuracyCallback::callback_ix(
                computation_offset,
                &ctx.accounts.mxe_account,
                &[],
            )?],
            1,
            0,
        )?;

        ctx.accounts.pool.status = PoolStatus::Settling;

        Ok(())
    }

    //  8a. SETTLEMENT CALLBACK — YES/NO
    //  Called by Arcium MXE after encrypted compute.
    //  Verifies ZK proof. Sends fees. Marks pool settled.
    //  Position payouts written separately in write_position_payouts.

    #[arcium_callback(encrypted_ix = "settle_yesno")]
    pub fn settle_yesno_callback(
        ctx: Context<SettleYesnoCallback>,
        output: SignedComputationOutputs<SettleYesnoOutput>,
    ) -> Result<()> {
        // verify ZK proof via raw path (avoids BPF stack overflow)
        let _raw = output
            .verify_output_raw(
                &ctx.accounts.cluster_account,
                &ctx.accounts.computation_account,
            )
            .map_err(|_| CyperError::InvalidZkProof)?;

        let pool = &mut ctx.accounts.pool;
        let market = &ctx.accounts.market;
        let clock = Clock::get()?;

        // Fees are deterministic from on-chain state — compute here
        let total_staked = pool.total_staked;
        let lp_fee = total_staked * market.lp_fee_bps as u64 / 10_000;
        let protocol_fee = total_staked * market.protocol_fee_bps as u64 / 10_000;
        let prize_pool = total_staked - lp_fee - protocol_fee;

        // Send LP fee to creator
        if lp_fee > 0 {
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.key(),
                    Transfer {
                        from: ctx.accounts.pool_vault.to_account_info(),
                        to: ctx.accounts.creator_usdc.to_account_info(),
                        authority: ctx.accounts.pool_vault_authority.to_account_info(),
                    },
                    &[&[
                        b"vault_authority",
                        pool.key().as_ref(),
                        &[ctx.bumps.pool_vault_authority],
                    ]],
                ),
                lp_fee,
            )?;
        }

        // Send protocol fee to treasury
        if protocol_fee > 0 {
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.key(),
                    Transfer {
                        from: ctx.accounts.pool_vault.to_account_info(),
                        to: ctx.accounts.treasury_usdc.to_account_info(),
                        authority: ctx.accounts.pool_vault_authority.to_account_info(),
                    },
                    &[&[
                        b"vault_authority",
                        pool.key().as_ref(),
                        &[ctx.bumps.pool_vault_authority],
                    ]],
                ),
                protocol_fee,
            )?;
        }

        pool.status = PoolStatus::Settled;

        emit!(PoolSettled {
            pool: pool.key(),
            market: market.key(),
            group: ctx.accounts.market_group.key(),
            total_staked,
            total_winners: 0, // written by backend after decrypting Arcium output
            total_losers: 0,
            prize_pool,
            protocol_fee,
            lp_fee,
            settled_at: clock.unix_timestamp,
        });

        // NOTE: Position payouts written by write_position_payouts (batched).
        // Backend decrypts Arcium output to get per-position payout amounts.

        Ok(())
    }

    // ═══════════════════════════════════════════════════════════════
    //  8b. SETTLEMENT CALLBACK — MULTI-OUTCOME
    //  Identical pattern to YesNo callback.
    // ═══════════════════════════════════════════════════════════════

    #[arcium_callback(encrypted_ix = "settle_multioutcome")]
    pub fn settle_multioutcome_callback(
        ctx: Context<SettleMultioutcomeCallback>,
        output: SignedComputationOutputs<SettleMultioutcomeOutput>,
    ) -> Result<()> {
        let _raw = output
            .verify_output_raw(
                &ctx.accounts.cluster_account,
                &ctx.accounts.computation_account,
            )
            .map_err(|_| CyperError::InvalidZkProof)?;

        let pool = &mut ctx.accounts.pool;
        let market = &ctx.accounts.market;
        let clock = Clock::get()?;

        let total_staked = pool.total_staked;
        let lp_fee = total_staked * market.lp_fee_bps as u64 / 10_000;
        let protocol_fee = total_staked * market.protocol_fee_bps as u64 / 10_000;
        let prize_pool = total_staked - lp_fee - protocol_fee;

        if lp_fee > 0 {
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.key(),
                    Transfer {
                        from: ctx.accounts.pool_vault.to_account_info(),
                        to: ctx.accounts.creator_usdc.to_account_info(),
                        authority: ctx.accounts.pool_vault_authority.to_account_info(),
                    },
                    &[&[
                        b"vault_authority",
                        pool.key().as_ref(),
                        &[ctx.bumps.pool_vault_authority],
                    ]],
                ),
                lp_fee,
            )?;
        }
        if protocol_fee > 0 {
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.key(),
                    Transfer {
                        from: ctx.accounts.pool_vault.to_account_info(),
                        to: ctx.accounts.treasury_usdc.to_account_info(),
                        authority: ctx.accounts.pool_vault_authority.to_account_info(),
                    },
                    &[&[
                        b"vault_authority",
                        pool.key().as_ref(),
                        &[ctx.bumps.pool_vault_authority],
                    ]],
                ),
                protocol_fee,
            )?;
        }

        pool.status = PoolStatus::Settled;

        emit!(PoolSettled {
            pool: pool.key(),
            market: market.key(),
            group: ctx.accounts.market_group.key(),
            total_staked,
            total_winners: 0,
            total_losers: 0,
            prize_pool,
            protocol_fee,
            lp_fee,
            settled_at: clock.unix_timestamp,
        });

        Ok(())
    }

    //  8c. SETTLEMENT CALLBACK — ACCURACY
    //  Accuracy fee comes from loser pool, not total pool.
    //  lp_fee = 0 for accuracy (no LP fee).
    //  protocol_fee_bps here = accuracy_platform_fee_bps (stored in market).

    #[arcium_callback(encrypted_ix = "settle_accuracy")]
    pub fn settle_accuracy_callback(
        ctx: Context<SettleAccuracyCallback>,
        output: SignedComputationOutputs<SettleAccuracyOutput>,
    ) -> Result<()> {
        let _raw = output
            .verify_output_raw(
                &ctx.accounts.cluster_account,
                &ctx.accounts.computation_account,
            )
            .map_err(|_| CyperError::InvalidZkProof)?;

        let pool = &mut ctx.accounts.pool;
        let market = &ctx.accounts.market;
        let clock = Clock::get()?;

        let total_staked = pool.total_staked;

        // Accuracy fee: platform_fee = accuracy_platform_fee_bps % of loser pool
        // We don't know loser count here — Arcium computed it.
        // Backend passes platform_fee as a parameter via write_position_payouts
        // but we can compute it deterministically:
        // loser_pool = total_staked × (loser_count / total_participants)
        // Since we can't know loser_count here, we send 0 fees now
        // and let write_position_payouts handle it — OR we trust the circuit output.
        // Simplest correct approach: fees handled entirely in write_position_payouts
        // after backend decrypts Arcium output and learns loser_count.

        // For now mark settled, fee transfer happens in a separate accuracy_send_fees ix
        // called by backend once it decrypts the Arcium output.

        pool.status = PoolStatus::Settled;

        emit!(PoolSettled {
            pool: pool.key(),
            market: market.key(),
            group: ctx.accounts.market_group.key(),
            total_staked,
            total_winners: 0, // determined after backend decrypts Arcium output
            total_losers: 0,
            prize_pool: 0,   // determined after decryption
            protocol_fee: 0, // sent in accuracy_send_fees
            lp_fee: 0,       // accuracy has no LP fee
            settled_at: clock.unix_timestamp,
        });

        Ok(())
    }

    //  8d. ACCURACY SEND FEES
    //  Called by backend after decrypting Arcium output.
    //  Sends the platform fee (% of loser pool) to treasury.
    //  Called once per accuracy pool after settle_accuracy_callback.

    pub fn accuracy_send_fees(
        ctx: Context<AccuracySendFees>,
        platform_fee: u64, // computed by backend from Arcium output
    ) -> Result<()> {
        let pool = &ctx.accounts.pool;
        require!(
            pool.status == PoolStatus::Settled,
            CyperError::PoolNotSettled
        );

        if platform_fee > 0 {
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.key(),
                    Transfer {
                        from: ctx.accounts.pool_vault.to_account_info(),
                        to: ctx.accounts.treasury_usdc.to_account_info(),
                        authority: ctx.accounts.pool_vault_authority.to_account_info(),
                    },
                    &[&[
                        b"vault_authority",
                        pool.key().as_ref(),
                        &[ctx.bumps.pool_vault_authority],
                    ]],
                ),
                platform_fee,
            )?;
        }

        Ok(())
    }
}

// all the accounts structures below

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        init, payer = authority,
        space = 8 + CyperMarket::INIT_SPACE,
        seeds = [b"cyper_market"], bump,
    )]
    pub cyper_market: Account<'info, CyperMarket>,
    /// CHECK: treasury wallet — just a pubkey
    pub treasury: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CreateMarketGroup<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(mut, seeds = [b"cyper_market"], bump = cyper_market.bump)]
    pub cyper_market: Account<'info, CyperMarket>,
    #[account(
        init, payer = creator,
        space = 8 + MarketGroup::INIT_SPACE,
        seeds = [
            b"market_group",
            cyper_market.key().as_ref(),
            &cyper_market.market_count.to_le_bytes(),
        ], bump,
    )]
    pub market_group: Account<'info, MarketGroup>,
    #[account(
        init, payer = creator,
        space = 8 + Bond::INIT_SPACE,
        seeds = [b"bond", market_group.key().as_ref()], bump,
    )]
    pub bond: Account<'info, Bond>,
    #[account(
        init, payer = creator,
        token::mint = usdc_mint,
        token::authority = bond_vault_authority,
        seeds = [b"bond_vault", market_group.key().as_ref()], bump,
    )]
    pub bond_vault: Account<'info, TokenAccount>,
    #[account(seeds = [b"bond_authority", bond.key().as_ref()], bump)]
    /// CHECK: PDA authority for bond vault
    pub bond_vault_authority: UncheckedAccount<'info>,
    #[account(mut)]
    pub creator_usdc: Account<'info, TokenAccount>,
    pub usdc_mint: Account<'info, anchor_spl::token::Mint>,
    /// CHECK: oracle feed — validated inside instruction
    pub oracle_feed: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CreateFlatMarket<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(seeds = [b"cyper_market"], bump = cyper_market.bump)]
    pub cyper_market: Account<'info, CyperMarket>,
    #[account(
        mut,
        seeds = [b"market_group", cyper_market.key().as_ref(), &market_group.group_index.to_le_bytes()],
        bump = market_group.bump, has_one = creator,
    )]
    pub market_group: Account<'info, MarketGroup>,
    #[account(
        init, payer = creator,
        space = 8 + Market::INIT_SPACE,
        // tier_byte = 0 for flat market
        seeds = [b"market", market_group.key().as_ref(), &[0u8]], bump,
    )]
    pub market: Account<'info, Market>,
    pub usdc_mint: Account<'info, anchor_spl::token::Mint>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(tier: Tier)]
pub struct CreateTierMarket<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(seeds = [b"cyper_market"], bump = cyper_market.bump)]
    pub cyper_market: Account<'info, CyperMarket>,
    #[account(
        mut,
        seeds = [b"market_group", cyper_market.key().as_ref(), &market_group.group_index.to_le_bytes()],
        bump = market_group.bump, has_one = creator,
    )]
    pub market_group: Account<'info, MarketGroup>,
    #[account(
        init, payer = creator,
        space = 8 + Market::INIT_SPACE,
        seeds = [b"market", market_group.key().as_ref(), &[tier as u8]], bump,
    )]
    pub market: Account<'info, Market>,
    pub usdc_mint: Account<'info, anchor_spl::token::Mint>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(pool_index: u8)]
pub struct CreatePool<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(seeds = [b"cyper_market"], bump = cyper_market.bump)]
    pub cyper_market: Account<'info, CyperMarket>,
    #[account(
        seeds = [b"market_group", cyper_market.key().as_ref(), &market_group.group_index.to_le_bytes()],
        bump = market_group.bump, has_one = creator,
    )]
    pub market_group: Account<'info, MarketGroup>,
    #[account(
        mut,
        constraint = market.group == market_group.key() @ CyperError::InvalidResolvedValue,
    )]
    pub market: Box<Account<'info, Market>>,
    #[account(
        init, payer = creator,
        space = 8 + Pool::INIT_SPACE,
        seeds = [b"pool", market.key().as_ref(), &[pool_index]], bump,
    )]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        init, payer = creator,
        token::mint = usdc_mint,
        token::authority = vault_authority,
        seeds = [b"vault", pool.key().as_ref()], bump,
    )]
    pub pool_vault: Account<'info, TokenAccount>,
    /// CHECK: PDA authority for pool vault — no data needed
    #[account(seeds = [b"vault_authority", pool.key().as_ref()], bump)]
    pub vault_authority: UncheckedAccount<'info>,
    pub usdc_mint: Account<'info, anchor_spl::token::Mint>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(pool_index: u8)]
pub struct PlaceBet<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(seeds = [b"cyper_market"], bump = cyper_market.bump)]
    pub cyper_market: Account<'info, CyperMarket>,
    #[account(
        seeds = [b"market_group", cyper_market.key().as_ref(), &market_group.group_index.to_le_bytes()],
        bump = market_group.bump,
    )]
    pub market_group: Box<Account<'info, MarketGroup>>,
    #[account(
        mut,
        seeds = [b"market", market_group.key().as_ref(), &[0u8]], // flat market = tier byte 0
        bump = market.bump,
        constraint = market.group == market_group.key(),
    )]
    pub market: Box<Account<'info, Market>>,
    #[account(
        mut,
        seeds = [b"pool", market.key().as_ref(), &[pool_index]],
        bump = pool.bump,
        constraint = pool.market == market.key(),
    )]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        init, payer = user,
        space = 8 + Position::INIT_SPACE,
        seeds = [b"position", pool.key().as_ref(), user.key().as_ref()], bump,
    )]
    pub position: Account<'info, Position>,
    #[account(mut, address = pool.vault)]
    pub pool_vault: Account<'info, TokenAccount>,
    #[account(mut)]
    pub user_usdc: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct PlaceBetAccuracy<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(seeds = [b"cyper_market"], bump = cyper_market.bump)]
    pub cyper_market: Account<'info, CyperMarket>,
    #[account(
        seeds = [b"market_group", cyper_market.key().as_ref(), &market_group.group_index.to_le_bytes()],
        bump = market_group.bump,
    )]
    pub market_group: Box<Account<'info, MarketGroup>>,
    #[account(
        mut,
        seeds = [b"market", market_group.key().as_ref(), &[market.tier as u8]],
        bump = market.bump,
        constraint = market.group == market_group.key(),
    )]
    pub market: Box<Account<'info, Market>>,
    #[account(
        mut,
        seeds = [b"pool", market.key().as_ref(), &[0u8]], // accuracy = single pool, index 0
        bump = pool.bump,
        constraint = pool.market == market.key(),
    )]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        init, payer = user,
        space = 8 + Position::INIT_SPACE,
        seeds = [b"position", pool.key().as_ref(), user.key().as_ref()], bump,
    )]
    pub position: Account<'info, Position>,
    #[account(mut, address = pool.vault)]
    pub pool_vault: Account<'info, TokenAccount>,
    #[account(mut)]
    pub user_usdc: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct LockMarket<'info> {
    #[account(
        mut,
        seeds = [b"market_group", cyper_market.key().as_ref(), &market_group.group_index.to_le_bytes()],
        bump = market_group.bump,
    )]
    pub market_group: Account<'info, MarketGroup>,
    #[account(seeds = [b"cyper_market"], bump = cyper_market.bump)]
    pub cyper_market: Account<'info, CyperMarket>,
    // any market reference for participant count (optional)
    pub market_ref: Option<Account<'info, Market>>,
}

#[derive(Accounts)]
pub struct PostResolution<'info> {
    pub oracle_signer: Signer<'info>,
    #[account(
        mut,
        seeds = [b"market_group", cyper_market.key().as_ref(), &market_group.group_index.to_le_bytes()],
        bump = market_group.bump,
    )]
    pub market_group: Account<'info, MarketGroup>,
    #[account(seeds = [b"cyper_market"], bump = cyper_market.bump)]
    pub cyper_market: Account<'info, CyperMarket>,
}

// Arcium queue settlement

#[queue_computation_accounts("settle_yesno", payer)]
#[derive(Accounts)]
#[instruction(computation_offset: u64)]
pub struct QueueSettlementYesNo<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub market_group: Box<Account<'info, MarketGroup>>,
    #[account(mut)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        init_if_needed, space = 9, payer = payer,
        seeds = [&SIGN_PDA_SEED], bump, address = derive_sign_pda!(),
    )]
    pub sign_pda_account: Account<'info, ArciumSignerAccount>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut, address = derive_mempool_pda!(mxe_account))]
    /// CHECK: checked by arcium
    pub mempool_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_execpool_pda!(mxe_account))]
    /// CHECK: checked by arcium
    pub executing_pool: UncheckedAccount<'info>,
    #[account(mut, address = derive_comp_pda!(computation_offset, mxe_account))]
    /// CHECK: checked by arcium
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_YESNO))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(mut, address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(mut, address = ARCIUM_FEE_POOL_ACCOUNT_ADDRESS)]
    pub pool_account: Account<'info, FeePool>,
    #[account(mut, address = ARCIUM_CLOCK_ACCOUNT_ADDRESS)]
    pub clock_account: Account<'info, ClockAccount>,
    pub system_program: Program<'info, System>,
    pub arcium_program: Program<'info, Arcium>,
}

#[callback_accounts("settle_yesno")]
#[derive(Accounts)]
pub struct SettleYesnoCallback<'info> {
    pub arcium_program: Program<'info, Arcium>,
    #[account(mut)]
    pub market_group: Box<Account<'info, MarketGroup>>,
    #[account(mut)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub pool_vault: Box<Account<'info, TokenAccount>>,
    #[account(seeds = [b"vault_authority", pool.key().as_ref()], bump)]
    /// CHECK: PDA authority for pool vault
    pub pool_vault_authority: UncheckedAccount<'info>,
    #[account(mut)]
    pub creator_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub treasury_usdc: Box<Account<'info, TokenAccount>>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_YESNO))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    /// CHECK: checked by arcium
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(address = ::arcium_anchor::solana_instructions_sysvar::ID)]
    /// CHECK: sysvar
    pub instructions_sysvar: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

// QueueSettlementMultiOutcome — same pattern as QueueSettlementYesNo

#[queue_computation_accounts("settle_multioutcome", payer)]
#[derive(Accounts)]
#[instruction(computation_offset: u64)]
pub struct QueueSettlementMultiOutcome<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub market_group: Box<Account<'info, MarketGroup>>,
    #[account(mut)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        init_if_needed, space = 9, payer = payer,
        seeds = [&SIGN_PDA_SEED], bump, address = derive_sign_pda!(),
    )]
    pub sign_pda_account: Account<'info, ArciumSignerAccount>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut, address = derive_mempool_pda!(mxe_account))]
    /// CHECK: checked by arcium
    pub mempool_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_execpool_pda!(mxe_account))]
    /// CHECK: checked by arcium
    pub executing_pool: UncheckedAccount<'info>,
    #[account(mut, address = derive_comp_pda!(computation_offset, mxe_account))]
    /// CHECK: checked by arcium
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_MULTIOUTCOME))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(mut, address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(mut, address = ARCIUM_FEE_POOL_ACCOUNT_ADDRESS)]
    pub pool_account: Account<'info, FeePool>,
    #[account(mut, address = ARCIUM_CLOCK_ACCOUNT_ADDRESS)]
    pub clock_account: Account<'info, ClockAccount>,
    pub system_program: Program<'info, System>,
    pub arcium_program: Program<'info, Arcium>,
}

// QueueSettlementAccuracy — same pattern as QueueSettlementYesNo

#[queue_computation_accounts("settle_accuracy", payer)]
#[derive(Accounts)]
#[instruction(computation_offset: u64)]
pub struct QueueSettlementAccuracy<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub market_group: Box<Account<'info, MarketGroup>>,
    #[account(mut)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(
        init_if_needed, space = 9, payer = payer,
        seeds = [&SIGN_PDA_SEED], bump, address = derive_sign_pda!(),
    )]
    pub sign_pda_account: Account<'info, ArciumSignerAccount>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut, address = derive_mempool_pda!(mxe_account))]
    /// CHECK: checked by arcium
    pub mempool_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_execpool_pda!(mxe_account))]
    /// CHECK: checked by arcium
    pub executing_pool: UncheckedAccount<'info>,
    #[account(mut, address = derive_comp_pda!(computation_offset, mxe_account))]
    /// CHECK: checked by arcium
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_ACCURACY))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(mut, address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(mut, address = ARCIUM_FEE_POOL_ACCOUNT_ADDRESS)]
    pub pool_account: Account<'info, FeePool>,
    #[account(mut, address = ARCIUM_CLOCK_ACCOUNT_ADDRESS)]
    pub clock_account: Account<'info, ClockAccount>,
    pub system_program: Program<'info, System>,
    pub arcium_program: Program<'info, Arcium>,
}

// SettleMultioutcomeCallback — same pattern as SettleYesnoCallback (with token transfers)

#[callback_accounts("settle_multioutcome")]
#[derive(Accounts)]
pub struct SettleMultioutcomeCallback<'info> {
    pub arcium_program: Program<'info, Arcium>,
    #[account(mut)]
    pub market_group: Box<Account<'info, MarketGroup>>,
    #[account(mut)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub pool_vault: Box<Account<'info, TokenAccount>>,
    #[account(seeds = [b"vault_authority", pool.key().as_ref()], bump)]
    /// CHECK: PDA authority for pool vault
    pub pool_vault_authority: UncheckedAccount<'info>,
    #[account(mut)]
    pub creator_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub treasury_usdc: Box<Account<'info, TokenAccount>>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_MULTIOUTCOME))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    /// CHECK: checked by arcium
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(address = ::arcium_anchor::solana_instructions_sysvar::ID)]
    /// CHECK: sysvar
    pub instructions_sysvar: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

// SettleAccuracyCallback — no token transfers (fees sent in separate accuracy_send_fees ix)

#[callback_accounts("settle_accuracy")]
#[derive(Accounts)]
pub struct SettleAccuracyCallback<'info> {
    pub arcium_program: Program<'info, Arcium>,
    #[account(mut)]
    pub market_group: Box<Account<'info, MarketGroup>>,
    pub market: Box<Account<'info, Market>>,
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(address = derive_comp_def_pda!(COMP_DEF_OFFSET_ACCURACY))]
    pub comp_def_account: Box<Account<'info, ComputationDefinitionAccount>>,
    #[account(address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    /// CHECK: checked by arcium
    pub computation_account: UncheckedAccount<'info>,
    #[account(address = derive_cluster_pda!(mxe_account))]
    pub cluster_account: Box<Account<'info, Cluster>>,
    #[account(address = ::arcium_anchor::solana_instructions_sysvar::ID)]
    /// CHECK: sysvar
    pub instructions_sysvar: UncheckedAccount<'info>,
}

// AccuracySendFees — sends platform fee from pool vault to treasury after accuracy settlement

#[derive(Accounts)]
pub struct AccuracySendFees<'info> {
    #[account(mut)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub pool_vault: Box<Account<'info, TokenAccount>>,
    #[account(seeds = [b"vault_authority", pool.key().as_ref()], bump)]
    /// CHECK: PDA authority for pool vault
    pub pool_vault_authority: UncheckedAccount<'info>,
    #[account(mut)]
    pub treasury_usdc: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

// all comp defs structs below

#[init_computation_definition_accounts("settle_yesno", payer)]
#[derive(Accounts)]
pub struct InitYesNoCompDef<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut)]
    /// CHECK: not initialized yet
    pub comp_def_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_mxe_lut_pda!(mxe_account.lut_offset_slot))]
    /// CHECK: lut
    pub address_lookup_table: UncheckedAccount<'info>,
    #[account(address = LUT_PROGRAM_ID)]
    /// CHECK: lut program
    pub lut_program: UncheckedAccount<'info>,
    pub arcium_program: Program<'info, Arcium>,
    pub system_program: Program<'info, System>,
}

#[init_computation_definition_accounts("settle_multioutcome", payer)]
#[derive(Accounts)]
pub struct InitMultiOutcomeCompDef<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut)]
    /// CHECK: not initialized yet
    pub comp_def_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_mxe_lut_pda!(mxe_account.lut_offset_slot))]
    /// CHECK: lut
    pub address_lookup_table: UncheckedAccount<'info>,
    #[account(address = LUT_PROGRAM_ID)]
    /// CHECK: lut program
    pub lut_program: UncheckedAccount<'info>,
    pub arcium_program: Program<'info, Arcium>,
    pub system_program: Program<'info, System>,
}

#[init_computation_definition_accounts("settle_accuracy", payer)]
#[derive(Accounts)]
pub struct InitAccuracyCompDef<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, address = derive_mxe_pda!())]
    pub mxe_account: Box<Account<'info, MXEAccount>>,
    #[account(mut)]
    /// CHECK: not initialized yet
    pub comp_def_account: UncheckedAccount<'info>,
    #[account(mut, address = derive_mxe_lut_pda!(mxe_account.lut_offset_slot))]
    /// CHECK: lut
    pub address_lookup_table: UncheckedAccount<'info>,
    #[account(address = LUT_PROGRAM_ID)]
    /// CHECK: lut program
    pub lut_program: UncheckedAccount<'info>,
    pub arcium_program: Program<'info, Arcium>,
    pub system_program: Program<'info, System>,
}
