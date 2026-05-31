/**
 * CypherClient — covers all working instructions.
 *
 * WHO CALLS WHAT:
 *
 *  Admin (you, backend, one-time setup)
 *    initialize()             — sets treasury + fees. Call ONCE after deploy.
 *    initYesnoCompDef()       — registers Arcium circuit. Call ONCE after deploy.
 *    initMultioutcomeCompDef()
 *    initAccuracyCompDef()
 *
 *  Market Creator (any user on the frontend who wants to create a market)
 *    createMarketGroup()      — locks 10 USDC bond from creator's wallet
 *    createFlatMarket()       — only the group creator can call this
 *    createTierMarket()       — only the group creator can call this
 *    createPool()             — only the group creator can call this
 *    postResolution()         — only the group creator (if creatorResolved oracle)
 *
 *  Bettor (any user on the frontend who wants to bet)
 *    placeBet()               — any user, any amount >= $0.10
 *    placeBetAccuracy()       — any user, fixed stake by tier
 *
 *  Permissionless (anyone, usually a backend crank)
 *    lockMarket()             — callable once clock >= group.lock_timestamp
 */

import * as anchor from "@anchor-lang/core";
import { Program, AnchorProvider } from "@anchor-lang/core";
import { PublicKey, SystemProgram, Connection } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import BN from "bn.js";
import {
  getArciumAccountBaseSeed,
  getCompDefAccOffset,
  getArciumProgramId,
  getArciumProgram,
  getMXEAccAddress,
  getLookupTableAddress,
} from "@arcium-hq/client";
import { PROGRAM_ID } from "./constants.js";
import {
  getCyperMarketPda,
  getMarketGroupPda,
  getBondPda,
  getBondVaultPda,
  getBondVaultAuthorityPda,
  getMarketPda,
  getPoolPda,
  getVaultPda,
  getVaultAuthorityPda,
  getPositionPda,
} from "./pda.js";
import type {
  MarketType,
  MarketCategory,
  OracleType,
  Tier,
  PoolType,
  ResolvedValue,
  CyperMarketAccount,
  MarketGroupAccount,
  MarketAccount,
  PoolAccount,
  PositionAccount,
} from "./types.js";
import IDL from "../../target/idl/cypher_program.json";

export const DEVNET_RPC = "https://api.devnet.solana.com";
const ARCIUM_PROGRAM_ID = getArciumProgramId();

export class CypherClient {
  readonly program: Program;
  readonly provider: AnchorProvider;
  readonly cyperMarketPda: PublicKey;

  /**
   * @param wallet  - The connected wallet (Phantom, Solflare, or a Keypair wallet)
   * @param rpcUrl  - defaults to devnet; pass your RPC for mainnet/localnet
   *
   * @example
   * // Frontend (React + wallet adapter)
   * const client = new CypherClient(wallet);
   *
   * // Backend / admin script
   * const keypair = Keypair.fromSecretKey(...);
   * const client = new CypherClient(new anchor.Wallet(keypair));
   */
  constructor(wallet: anchor.Wallet, rpcUrl: string = DEVNET_RPC) {
    const connection = new Connection(rpcUrl, "confirmed");
    this.provider = new AnchorProvider(connection, wallet, {
      commitment: "confirmed",
    });
    this.program = new Program(IDL as any, this.provider);
    this.cyperMarketPda = getCyperMarketPda();
  }

  // ════════════════════════════════════════════════════════════════════
  // ADMIN INSTRUCTIONS — run once after deploying, from a backend script
  // ════════════════════════════════════════════════════════════════════

  /**
   * One-time protocol setup. Sets treasury address and default fees.
   * Signer: platform authority (you).
   */
  async initialize(params: {
    treasury: PublicKey;
    protocolFeeBps: number;       // e.g. 50  (0.5%)
    lpFeeBps: number;             // e.g. 150 (1.5%)
    accuracyPlatformFeeBps: number; // e.g. 2000 (20%)
  }): Promise<string> {
    return (this.program.methods as any)
      .initialize(params.protocolFeeBps, params.lpFeeBps, params.accuracyPlatformFeeBps)
      .accounts({
        authority: this.provider.wallet.publicKey,
        cyperMarket: this.cyperMarketPda,
        treasury: params.treasury,
        systemProgram: SystemProgram.programId,
      })
      .rpc({ commitment: "confirmed" });
  }

  /**
   * Registers the YesNo settlement circuit with Arcium. Call once after deploy.
   * Signer: payer (you).
   */
  async initYesnoCompDef(): Promise<{ sig: string; compDefPda: PublicKey }> {
    return this._initCompDef("settle_yesno");
  }

  /**
   * Registers the MultiOutcome settlement circuit with Arcium. Call once after deploy.
   * Signer: payer (you).
   */
  async initMultioutcomeCompDef(): Promise<{ sig: string; compDefPda: PublicKey }> {
    return this._initCompDef("settle_multioutcome");
  }

  /**
   * Registers the Accuracy settlement circuit with Arcium. Call once after deploy.
   * Signer: payer (you).
   */
  async initAccuracyCompDef(): Promise<{ sig: string; compDefPda: PublicKey }> {
    return this._initCompDef("settle_accuracy");
  }

  // ════════════════════════════════════════════════════════════════════
  // MARKET CREATOR INSTRUCTIONS — called from frontend by market creator
  // ════════════════════════════════════════════════════════════════════

  /**
   * Creates a new prediction market group. Locks 10 USDC bond from creator.
   * Signer: creator (wallet connected on frontend).
   *
   * @example
   * const { marketGroupPda } = await client.createMarketGroup({
   *   marketType: { yesNo: {} },
   *   category: { crypto: {} },
   *   question: "Will BTC hit $200k by end of 2025?",
   *   oracleType: { creatorResolved: {} },
   *   lockTimestamp: Math.floor(Date.now() / 1000) + 7200, // 2h from now (min 1h)
   *   resolveDeadline: Math.floor(Date.now() / 1000) + 7200 + 86400,
   *   outcomeLabels: [],  // empty for YesNo; [Buffer(32), ...] for MultiOutcome
   *   oracleFeed: PublicKey.default,   // Pyth feed address or dummy for creatorResolved
   *   creatorUsdc: creatorUsdcTokenAccount,
   *   usdcMint: USDC_MINT,
   * });
   */
  async createMarketGroup(params: {
    marketType: MarketType;
    category: MarketCategory;
    question: string;             // max 200 bytes
    oracleType: OracleType;
    lockTimestamp: number;        // unix seconds, must be >= now + 3600
    resolveDeadline: number;      // unix seconds, must be > lockTimestamp
    outcomeLabels: Buffer[];      // empty for YesNo; 2–4 x Buffer(32) for MultiOutcome
    oracleFeed: PublicKey;        // Pyth feed pubkey or any pubkey for creatorResolved
    creatorUsdc: PublicKey;       // creator's USDC token account (will pay 10 USDC bond)
    usdcMint: PublicKey;
  }): Promise<{ sig: string; marketGroupPda: PublicKey; bondPda: PublicKey }> {
    const config = await this.fetchCyperMarket();
    const marketGroupPda = getMarketGroupPda(this.cyperMarketPda, config.marketCount);
    const bondPda = getBondPda(marketGroupPda);
    const bondVaultPda = getBondVaultPda(marketGroupPda);
    const bondVaultAuthority = getBondVaultAuthorityPda(bondPda);

    const sig = await (this.program.methods as any)
      .createMarketGroup(
        params.marketType,
        params.category,
        params.question,
        params.oracleType,
        new BN(params.lockTimestamp),
        new BN(params.resolveDeadline),
        params.outcomeLabels,
      )
      .accounts({
        creator: this.provider.wallet.publicKey,
        cyperMarket: this.cyperMarketPda,
        marketGroup: marketGroupPda,
        bond: bondPda,
        bondVault: bondVaultPda,
        bondVaultAuthority,
        creatorUsdc: params.creatorUsdc,
        usdcMint: params.usdcMint,
        oracleFeed: params.oracleFeed,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .rpc({ commitment: "confirmed" });

    return { sig, marketGroupPda, bondPda };
  }

  /**
   * Creates the single flat market for a YesNo or MultiOutcome group.
   * Signer: must be the same wallet that created the group.
   */
  async createFlatMarket(params: {
    marketGroupPda: PublicKey;
    usdcMint: PublicKey;
  }): Promise<{ sig: string; marketPda: PublicKey }> {
    const marketPda = getMarketPda(params.marketGroupPda, 0);
    const sig = await (this.program.methods as any)
      .createFlatMarket()
      .accounts({
        creator: this.provider.wallet.publicKey,
        cyperMarket: this.cyperMarketPda,
        marketGroup: params.marketGroupPda,
        market: marketPda,
        usdcMint: params.usdcMint,
        systemProgram: SystemProgram.programId,
      })
      .rpc({ commitment: "confirmed" });
    return { sig, marketPda };
  }

  /**
   * Creates one Accuracy tier market. Call three times (Micro/Standard/Whale).
   * Signer: must be the same wallet that created the group.
   */
  async createTierMarket(params: {
    marketGroupPda: PublicKey;
    tier: Tier;   // { micro: {} } | { standard: {} } | { whale: {} }
    usdcMint: PublicKey;
  }): Promise<{ sig: string; marketPda: PublicKey }> {
    const tierByte = "micro" in params.tier ? 0 : "standard" in params.tier ? 1 : 2;
    const marketPda = getMarketPda(params.marketGroupPda, tierByte);
    const sig = await (this.program.methods as any)
      .createTierMarket(params.tier)
      .accounts({
        creator: this.provider.wallet.publicKey,
        cyperMarket: this.cyperMarketPda,
        marketGroup: params.marketGroupPda,
        market: marketPda,
        usdcMint: params.usdcMint,
        systemProgram: SystemProgram.programId,
      })
      .rpc({ commitment: "confirmed" });
    return { sig, marketPda };
  }

  /**
   * Creates a pool inside a market.
   * YesNo needs 2 pools: poolIndex=0 poolType={yes:{}}, poolIndex=1 poolType={no:{}}.
   * MultiOutcome needs N pools: poolType={outcome:{"0": i}}.
   * Accuracy needs 1 pool per tier: poolType={accuracy:{}}.
   * Signer: must be the same wallet that created the group.
   */
  async createPool(params: {
    marketGroupPda: PublicKey;
    marketPda: PublicKey;
    poolIndex: number;   // 0-based
    poolType: PoolType;  // {yes:{}} | {no:{}} | {outcome:{"0":n}} | {accuracy:{}}
    usdcMint: PublicKey;
  }): Promise<{ sig: string; poolPda: PublicKey; vaultPda: PublicKey }> {
    const poolPda = getPoolPda(params.marketPda, params.poolIndex);
    const vaultPda = getVaultPda(poolPda);
    const vaultAuthority = getVaultAuthorityPda(poolPda);
    const sig = await (this.program.methods as any)
      .createPool(params.poolIndex, params.poolType)
      .accounts({
        creator: this.provider.wallet.publicKey,
        cyperMarket: this.cyperMarketPda,
        marketGroup: params.marketGroupPda,
        market: params.marketPda,
        pool: poolPda,
        poolVault: vaultPda,
        vaultAuthority,
        usdcMint: params.usdcMint,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .rpc({ commitment: "confirmed" });
    return { sig, poolPda, vaultPda };
  }

  /**
   * Posts the real-world outcome after the group is Locked.
   * Signer: oracle (creatorResolved → must be the group creator's wallet).
   *
   * resolvedValue examples:
   *   YesNo:        { yesNo: { "0": true } }
   *   MultiOutcome: { outcome: { "0": 2 } }   // index of winning outcome
   *   Accuracy:     { numeric: { "0": new BN(152_500) } }
   */
  async postResolution(params: {
    marketGroupPda: PublicKey;
    resolvedValue: ResolvedValue;
  }): Promise<string> {
    return (this.program.methods as any)
      .postResolution(params.resolvedValue)
      .accounts({
        oracleSigner: this.provider.wallet.publicKey,
        marketGroup: params.marketGroupPda,
        cyperMarket: this.cyperMarketPda,
      })
      .rpc({ commitment: "confirmed" });
  }

  // ════════════════════════════════════════════════════════════════════
  // BETTOR INSTRUCTIONS — called from frontend by any user
  // ════════════════════════════════════════════════════════════════════

  /**
   * Places a variable-stake bet on a YesNo or MultiOutcome flat market.
   * Signer: the bettor's wallet (connected on frontend).
   *
   * poolIndex: which pool to bet on (0=Yes/1=No for YesNo; 0..N for MultiOutcome)
   * encryptedPayload: your prediction encrypted for Arcium (see encrypt() helper)
   * stakeAmount: lamports of USDC (min 100_000 = $0.10)
   *
   * @example
   * const { positionPda } = await client.placeBet({
   *   marketGroupPda,
   *   marketPda,
   *   poolPda: yesPoolPda,
   *   poolVault: yesVaultPda,
   *   userUsdc: userUsdcTokenAccount,
   *   poolIndex: 0,                         // YES pool
   *   encryptedPayload: Buffer.from([1]),   // placeholder; use encrypt() for real bets
   *   stakeAmount: 5_000_000,               // $5
   * });
   */
  async placeBet(params: {
    marketGroupPda: PublicKey;
    marketPda: PublicKey;
    poolPda: PublicKey;
    poolVault: PublicKey;
    userUsdc: PublicKey;       // bettor's USDC token account
    poolIndex: number;
    encryptedPayload: Buffer;  // max 256 bytes
    stakeAmount: number;       // USDC lamports, min 100_000
  }): Promise<{ sig: string; positionPda: PublicKey }> {
    const user = this.provider.wallet.publicKey;
    const positionPda = getPositionPda(params.poolPda, user);
    const sig = await (this.program.methods as any)
      .placeBet(params.poolIndex, params.encryptedPayload, new BN(params.stakeAmount))
      .accounts({
        user,
        cyperMarket: this.cyperMarketPda,
        marketGroup: params.marketGroupPda,
        market: params.marketPda,
        pool: params.poolPda,
        position: positionPda,
        poolVault: params.poolVault,
        userUsdc: params.userUsdc,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .rpc({ commitment: "confirmed" });
    return { sig, positionPda };
  }

  /**
   * Places a fixed-stake accuracy bet. Stake = tier bet size ($1/$10/$100).
   * Signer: the bettor's wallet (connected on frontend).
   *
   * encryptedPayload: your numeric prediction encrypted for Arcium
   *
   * @example
   * const { positionPda } = await client.placeBetAccuracy({
   *   marketGroupPda,
   *   marketPda: microMarketPda,    // Micro tier = $1
   *   poolPda: microPoolPda,
   *   poolVault: microVaultPda,
   *   userUsdc: userUsdcTokenAccount,
   *   encryptedPayload: Buffer.from([42]),  // placeholder; use encrypt() for real bets
   * });
   */
  async placeBetAccuracy(params: {
    marketGroupPda: PublicKey;
    marketPda: PublicKey;
    poolPda: PublicKey;
    poolVault: PublicKey;
    userUsdc: PublicKey;
    encryptedPayload: Buffer;  // max 256 bytes
  }): Promise<{ sig: string; positionPda: PublicKey }> {
    const user = this.provider.wallet.publicKey;
    const positionPda = getPositionPda(params.poolPda, user);
    const sig = await (this.program.methods as any)
      .placeBetAccuracy(params.encryptedPayload)
      .accounts({
        user,
        cyperMarket: this.cyperMarketPda,
        marketGroup: params.marketGroupPda,
        market: params.marketPda,
        pool: params.poolPda,
        position: positionPda,
        poolVault: params.poolVault,
        userUsdc: params.userUsdc,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .rpc({ commitment: "confirmed" });
    return { sig, positionPda };
  }

  // ════════════════════════════════════════════════════════════════════
  // PERMISSIONLESS — anyone (usually a backend crank)
  // ════════════════════════════════════════════════════════════════════

  /**
   * Locks a market once clock >= group.lock_timestamp.
   * Anyone can call this — no special signer required.
   */
  async lockMarket(params: {
    marketGroupPda: PublicKey;
    marketRef?: PublicKey;   // optional: any market PDA in the group
  }): Promise<string> {
    return (this.program.methods as any)
      .lockMarket()
      .accounts({
        marketGroup: params.marketGroupPda,
        cyperMarket: this.cyperMarketPda,
        ...(params.marketRef ? { marketRef: params.marketRef } : {}),
      })
      .rpc({ commitment: "confirmed" });
  }

  // ════════════════════════════════════════════════════════════════════
  // FETCH HELPERS — read on-chain state
  // ════════════════════════════════════════════════════════════════════

  async fetchCyperMarket(): Promise<CyperMarketAccount> {
    return (this.program.account as any).cyperMarket.fetch(this.cyperMarketPda);
  }

  async fetchMarketGroup(pda: PublicKey): Promise<MarketGroupAccount> {
    return (this.program.account as any).marketGroup.fetch(pda);
  }

  async fetchMarket(pda: PublicKey): Promise<MarketAccount> {
    return (this.program.account as any).market.fetch(pda);
  }

  async fetchPool(pda: PublicKey): Promise<PoolAccount> {
    return (this.program.account as any).pool.fetch(pda);
  }

  async fetchPosition(pda: PublicKey): Promise<PositionAccount> {
    return (this.program.account as any).position.fetch(pda);
  }

  // ════════════════════════════════════════════════════════════════════
  // PDA HELPERS — derive addresses without fetching
  // ════════════════════════════════════════════════════════════════════

  deriveMarketGroupPdas(marketCount: BN) {
    const marketGroupPda = getMarketGroupPda(this.cyperMarketPda, marketCount);
    const bondPda = getBondPda(marketGroupPda);
    const bondVaultAuthority = getBondVaultAuthorityPda(bondPda);
    const bondVaultPda = getBondVaultPda(marketGroupPda);
    return { marketGroupPda, bondPda, bondVaultAuthority, bondVaultPda };
  }

  // ════════════════════════════════════════════════════════════════════
  // PRIVATE
  // ════════════════════════════════════════════════════════════════════

  private async _initCompDef(
    circuitName: "settle_yesno" | "settle_multioutcome" | "settle_accuracy"
  ): Promise<{ sig: string; compDefPda: PublicKey }> {
    const payer = this.provider.wallet.publicKey;
    const baseSeed = getArciumAccountBaseSeed("ComputationDefinitionAccount");
    const offset = getCompDefAccOffset(circuitName);

    const compDefPda = PublicKey.findProgramAddressSync(
      [baseSeed, PROGRAM_ID.toBuffer(), offset],
      ARCIUM_PROGRAM_ID
    )[0];

    const mxeAccount = getMXEAccAddress(PROGRAM_ID);
    const arciumProgram = getArciumProgram(this.provider as AnchorProvider);
    const mxeAcc = await arciumProgram.account.mxeAccount.fetch(mxeAccount);
    const lutAddress = getLookupTableAddress(PROGRAM_ID, mxeAcc.lutOffsetSlot);

    const accounts = { payer, mxeAccount, compDefAccount: compDefPda, addressLookupTable: lutAddress };
    const rpcOpts = { commitment: "confirmed" as anchor.web3.Commitment };

    let sig: string;
    if (circuitName === "settle_yesno") {
      sig = await (this.program.methods as any).initYesnoCompDef().accounts(accounts).rpc(rpcOpts);
    } else if (circuitName === "settle_multioutcome") {
      sig = await (this.program.methods as any).initMultioutcomeCompDef().accounts(accounts).rpc(rpcOpts);
    } else {
      sig = await (this.program.methods as any).initAccuracyCompDef().accounts(accounts).rpc(rpcOpts);
    }

    return { sig, compDefPda };
  }
}
