use anchor_lang::prelude::*;
use arcium_anchor::prelude::*;

pub mod states;
use states::*;

declare_id!("EwgTS4gJjuoZzD8Pcp2yNyAFJTi5FXBhnHjEBBnEe2rX");

// // Computation definition offsets — one per market type
// const COMP_DEF_OFFSET_YESNO: u32 = comp_def_offset("settle_yesno");
// const COMP_DEF_OFFSET_MULTIOUTCOME: u32 = comp_def_offset("settle_multioutcome");
// const COMP_DEF_OFFSET_ACCURACY: u32 = comp_def_offset("settle_accuracy");

// // Minimum bond to create a market ($10 USDC)
// const MIN_BOND: u64 = 10_000_000;

// // Minimum stake for variable-stake markets ($0.10 USDC — anti-spam)
// const MIN_VARIABLE_STAKE: u64 = 100_000;

// // Minimum lock time from now
// const MIN_LOCK_OFFSET: i64 = 3600; // 1 hour

// // Dispute window after oracle posts
// const DISPUTE_WINDOW: i64 = 3600; // 1 hour

#[arcium_program]
pub mod cypher_program {
    use super::*;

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
}

// all the account s strucutes below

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

#[event]
pub struct SumEvent {
    pub sum: [u8; 32],
    pub nonce: [u8; 16],
}
