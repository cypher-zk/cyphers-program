import * as anchor from "@anchor-lang/core";
import { Program } from "@anchor-lang/core";
import { PublicKey, SystemProgram, Keypair } from "@solana/web3.js";
import { CypherProgram } from "../target/types/cypher_program";
import {
  createMint,
  createAccount,
  mintTo,
  getAccount,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { expect } from "chai";
import { randomBytes } from "crypto";
import * as fs from "fs";
import * as os from "os";
import {
  getArciumEnv,
  getCompDefAccOffset,
  getArciumAccountBaseSeed,
  getArciumProgramId,
  getArciumProgram,
  uploadCircuit,
  getMXEAccAddress,
  getMempoolAccAddress,
  getCompDefAccAddress,
  getExecutingPoolAccAddress,
  getComputationAccAddress,
  getClusterAccAddress,
  getLookupTableAddress,
} from "@arcium-hq/client";

describe("CypherProgram", () => {
  // Use disableBlockhashCaching to avoid "Blockhash not found" errors on fast
  // Arcium localnet validators where cached blockhashes expire in ~5 seconds.
  const envProvider = anchor.AnchorProvider.env();
  const connection = new anchor.web3.Connection(
    envProvider.connection.rpcEndpoint,
    { commitment: "confirmed", disableBlockhashCaching: true }
  );
  const provider = new anchor.AnchorProvider(connection, envProvider.wallet, {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });
  anchor.setProvider(provider);
  const program = anchor.workspace.CypherProgram as Program<CypherProgram>;

  const [cyperMarketPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("cyper_market")],
    program.programId
  );

  const arciumProgram = getArciumProgram(provider as anchor.AnchorProvider);
  const arciumEnv = getArciumEnv();

  const payer = (provider.wallet as anchor.Wallet).payer;
  const oracleFeed = Keypair.generate().publicKey;
  // 2 hours from now — satisfies MIN_LOCK_OFFSET of 1 hour
  const lockTs = Math.floor(Date.now() / 1000) + 7200;
  const resolveDeadline = lockTs + 86400; // 1 day after lock

  // Shared USDC accounts — set up once for all suites
  let usdcMint: PublicKey;
  let creatorUsdcAccount: PublicKey;

  before(async () => {
    usdcMint = await createMint(
      provider.connection,
      payer,
      provider.wallet.publicKey,
      null,
      6
    );
    creatorUsdcAccount = await createAccount(
      provider.connection,
      payer,
      usdcMint,
      provider.wallet.publicKey
    );
    // $500 covers all test bonds and bets across all suites
    await mintTo(
      provider.connection,
      payer,
      usdcMint,
      creatorUsdcAccount,
      provider.wallet.publicKey,
      500_000_000
    );
    // Let the localnet validator produce fresh blocks after setup transactions
    // to avoid "Blockhash not found" on the first few RPC calls.
    await new Promise((r) => setTimeout(r, 2000));
  });

  // ── Shared helpers ──────────────────────────────────────────────────

  function deriveMarketGroupPdas(marketCount: anchor.BN) {
    const [marketGroupPda] = PublicKey.findProgramAddressSync(
      [
        Buffer.from("market_group"),
        cyperMarketPda.toBuffer(),
        marketCount.toArrayLike(Buffer, "le", 8),
      ],
      program.programId
    );
    const [bondPda] = PublicKey.findProgramAddressSync(
      [Buffer.from("bond"), marketGroupPda.toBuffer()],
      program.programId
    );
    const [bondVaultAuthority] = PublicKey.findProgramAddressSync(
      [Buffer.from("bond_authority"), bondPda.toBuffer()],
      program.programId
    );
    const [bondVaultPda] = PublicKey.findProgramAddressSync(
      [Buffer.from("bond_vault"), marketGroupPda.toBuffer()],
      program.programId
    );
    return { marketGroupPda, bondPda, bondVaultAuthority, bondVaultPda };
  }

  async function createMarketGroup(
    marketType: any,
    category: any,
    question: string,
    oracleType: any,
    lock: number,
    deadline: number,
    outcomeLabels: Buffer[]
  ) {
    const config = await program.account.cyperMarket.fetch(cyperMarketPda);
    const { marketGroupPda, bondPda, bondVaultAuthority, bondVaultPda } =
      deriveMarketGroupPdas(config.marketCount);

    const sig = await program.methods
      .createMarketGroup(
        marketType,
        category,
        question,
        oracleType,
        new anchor.BN(lock),
        new anchor.BN(deadline),
        outcomeLabels
      )
      .accounts({
        creator: provider.wallet.publicKey,
        cyperMarket: cyperMarketPda,
        marketGroup: marketGroupPda,
        bond: bondPda,
        bondVault: bondVaultPda,
        bondVaultAuthority,
        creatorUsdc: creatorUsdcAccount,
        usdcMint,
        oracleFeed,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .rpc({ commitment: "confirmed" });

    return { sig, marketGroupPda, bondPda, bondVaultPda };
  }

  // Seeds: ["market", market_group, tier_byte]
  // Flat market always uses tier_byte = 0
  function marketPda(groupPda: PublicKey, tierByte: number) {
    const [pda] = PublicKey.findProgramAddressSync(
      [Buffer.from("market"), groupPda.toBuffer(), Buffer.from([tierByte])],
      program.programId
    );
    return pda;
  }

  function derivePoolPda(mktPda: PublicKey, poolIndex: number) {
    const [pda] = PublicKey.findProgramAddressSync(
      [Buffer.from("pool"), mktPda.toBuffer(), Buffer.from([poolIndex])],
      program.programId
    );
    return pda;
  }

  function deriveVaultPda(pool: PublicKey) {
    const [pda] = PublicKey.findProgramAddressSync(
      [Buffer.from("vault"), pool.toBuffer()],
      program.programId
    );
    return pda;
  }

  function deriveVaultAuthPda(pool: PublicKey) {
    const [pda] = PublicKey.findProgramAddressSync(
      [Buffer.from("vault_authority"), pool.toBuffer()],
      program.programId
    );
    return pda;
  }

  function derivePositionPda(pool: PublicKey, user: PublicKey) {
    const [pda] = PublicKey.findProgramAddressSync(
      [Buffer.from("position"), pool.toBuffer(), user.toBuffer()],
      program.programId
    );
    return pda;
  }

  // Creates N funded keypairs for pool-capacity tests.
  //
  // Root-cause note on "Blockhash not found":
  //   web3.js Connection caches the recent blockhash for 30 seconds.
  //   On a fast localnet (~35 ms/block) blockhashes expire in ~5 seconds
  //   (150 blocks × 35 ms).  By the time the Accuracy before-hook runs
  //   (~7 s into the suite) the cached blockhash is >150 blocks old and
  //   every SPL sendAndConfirmTransaction fails in simulation.
  //   Fix: use a dedicated Connection with disableBlockhashCaching:true so
  //   every sendTransaction always fetches a fresh blockhash.
  async function createFundedUsers(
    n: number,
    usdcAmount: number = 5_000_000
  ): Promise<{ user: Keypair; usdcAccount: PublicKey }[]> {
    const conn = new anchor.web3.Connection(
      provider.connection.rpcEndpoint,
      { commitment: "confirmed", disableBlockhashCaching: true }
    );
    const confirmOpts = {
      commitment: "confirmed" as anchor.web3.Commitment,
      preflightCommitment: "confirmed" as anchor.web3.Commitment,
    };
    const result: { user: Keypair; usdcAccount: PublicKey }[] = [];
    for (let i = 0; i < n; i++) {
      const user = Keypair.generate();
      const sig = await conn.requestAirdrop(user.publicKey, 2e9);
      await conn.confirmTransaction(sig, "confirmed");
      const usdcAccount = await createAccount(
        conn, payer, usdcMint, user.publicKey,
        undefined, confirmOpts
      );
      await mintTo(
        conn, payer, usdcMint, usdcAccount,
        provider.wallet.publicKey, usdcAmount,
        [], confirmOpts
      );
      result.push({ user, usdcAccount });
    }
    return result;
  }

  async function createPool(
    marketGroupPda: PublicKey,
    mktPda: PublicKey,
    poolIndex: number,
    poolType: any
  ): Promise<{ pool: PublicKey; vault: PublicKey }> {
    const pool = derivePoolPda(mktPda, poolIndex);
    const vault = deriveVaultPda(pool);
    const auth = deriveVaultAuthPda(pool);

    await program.methods
      .createPool(poolIndex, poolType)
      .accounts({
        creator: provider.wallet.publicKey,
        cyperMarket: cyperMarketPda,
        marketGroup: marketGroupPda,
        market: mktPda,
        pool,
        poolVault: vault,
        vaultAuthority: auth,
        usdcMint,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .rpc({ commitment: "confirmed" });

    return { pool, vault };
  }

  // ── initialize ──────────────────────────────────────────────────────

  it("Is initialized!", async () => {
    const authority = provider.wallet.publicKey;
    const treasury = Keypair.generate().publicKey;
    const protocolFeeBps = 50;
    const lpFeeBps = 150;
    const accuracyFeeBps = 2000;

    const sig = await program.methods
      .initialize(protocolFeeBps, lpFeeBps, accuracyFeeBps)
      .accounts({
        authority,
        cyperMarket: cyperMarketPda,
        treasury,
        systemProgram: SystemProgram.programId,
      })
      .rpc({ commitment: "confirmed" });

    console.log("Initialize tx:", sig);

    const account = await program.account.cyperMarket.fetch(cyperMarketPda);
    expect(account.authority.toBase58()).to.equal(authority.toBase58());
    expect(account.treasury.toBase58()).to.equal(treasury.toBase58());
    expect(account.defaultProtocolFeeBps).to.equal(protocolFeeBps);
    expect(account.defaultLpFeeBps).to.equal(lpFeeBps);
    expect(account.accuracyPlatformFeeBps).to.equal(accuracyFeeBps);
    expect(account.marketCount.toNumber()).to.equal(0);
    expect(account.isPaused).to.equal(false);
    console.log("CyperMarket initialized:", cyperMarketPda.toBase58());
  });

  // ── create_market_group ─────────────────────────────────────────────

  describe("create_market_group", () => {
    it("creates a YesNo market group and stores correct state", async () => {
      const countBefore = (
        await program.account.cyperMarket.fetch(cyperMarketPda)
      ).marketCount.toNumber();

      const { sig, marketGroupPda, bondPda, bondVaultPda } =
        await createMarketGroup(
          { yesNo: {} },
          { crypto: {} },
          "Will BTC reach $200k by end of 2025?",
          { creatorResolved: {} },
          lockTs,
          resolveDeadline,
          []
        );

      console.log("CreateMarketGroup (YesNo) tx:", sig);

      const group = await program.account.marketGroup.fetch(marketGroupPda);
      expect(group.creator.toBase58()).to.equal(
        provider.wallet.publicKey.toBase58()
      );
      expect(group.marketType).to.deep.equal({ yesNo: {} });
      expect(group.category).to.deep.equal({ crypto: {} });
      expect(group.question).to.equal("Will BTC reach $200k by end of 2025?");
      expect(group.oracleType).to.deep.equal({ creatorResolved: {} });
      expect(group.lockTimestamp.toNumber()).to.equal(lockTs);
      expect(group.resolveDeadline.toNumber()).to.equal(resolveDeadline);
      expect(group.creatorBond.toNumber()).to.equal(10_000_000);
      expect(group.bondStatus).to.deep.equal({ locked: {} });
      expect(group.status).to.deep.equal({ open: {} });
      expect(group.outcomeLabels).to.have.length(0);
      expect(group.singleMarket).to.be.null;
      expect(group.resolvedValue).to.be.null;
      expect(group.resolvedAt).to.be.null;
      expect(group.groupIndex.toNumber()).to.equal(countBefore);

      const bond = await program.account.bond.fetch(bondPda);
      expect(bond.group.toBase58()).to.equal(marketGroupPda.toBase58());
      expect(bond.creator.toBase58()).to.equal(
        provider.wallet.publicKey.toBase58()
      );
      expect(bond.amount.toNumber()).to.equal(10_000_000);
      expect(bond.status).to.deep.equal({ locked: {} });

      const vaultAccount = await getAccount(provider.connection, bondVaultPda);
      expect(Number(vaultAccount.amount)).to.equal(10_000_000);

      const config = await program.account.cyperMarket.fetch(cyperMarketPda);
      expect(config.marketCount.toNumber()).to.equal(countBefore + 1);
    });

    it("creates a MultiOutcome market group with 2 outcomes", async () => {
      const { marketGroupPda } = await createMarketGroup(
        { multiOutcome: {} },
        { politics: {} },
        "Who wins the 2026 US election?",
        { creatorResolved: {} },
        lockTs,
        resolveDeadline,
        [Buffer.alloc(32, 1), Buffer.alloc(32, 2)]
      );
      const group = await program.account.marketGroup.fetch(marketGroupPda);
      expect(group.marketType).to.deep.equal({ multiOutcome: {} });
      expect(group.outcomeLabels).to.have.length(2);
    });

    it("creates a MultiOutcome market group with 4 outcomes", async () => {
      const { marketGroupPda } = await createMarketGroup(
        { multiOutcome: {} },
        { sports: {} },
        "Which team wins the 2026 World Cup?",
        { creatorResolved: {} },
        lockTs,
        resolveDeadline,
        [
          Buffer.alloc(32, 1),
          Buffer.alloc(32, 2),
          Buffer.alloc(32, 3),
          Buffer.alloc(32, 4),
        ]
      );
      const group = await program.account.marketGroup.fetch(marketGroupPda);
      expect(group.marketType).to.deep.equal({ multiOutcome: {} });
      expect(group.outcomeLabels).to.have.length(4);
    });

    it("creates an Accuracy market group with empty outcome_labels", async () => {
      const { marketGroupPda } = await createMarketGroup(
        { accuracy: {} },
        { economy: {} },
        "What will US CPI be in December 2025?",
        { pyth: {} },
        lockTs,
        resolveDeadline,
        []
      );
      const group = await program.account.marketGroup.fetch(marketGroupPda);
      expect(group.marketType).to.deep.equal({ accuracy: {} });
      expect(group.oracleType).to.deep.equal({ pyth: {} });
      expect(group.outcomeLabels).to.have.length(0);
    });

    it("transfers exactly 10 USDC bond from creator to vault", async () => {
      const beforeBalance = Number(
        (await getAccount(provider.connection, creatorUsdcAccount)).amount
      );
      const { bondVaultPda } = await createMarketGroup(
        { yesNo: {} },
        { tech: {} },
        "Will GPT-5 be released in 2025?",
        { creatorResolved: {} },
        lockTs,
        resolveDeadline,
        []
      );
      const afterBalance = Number(
        (await getAccount(provider.connection, creatorUsdcAccount)).amount
      );
      const vaultBalance = Number(
        (await getAccount(provider.connection, bondVaultPda)).amount
      );
      expect(beforeBalance - afterBalance).to.equal(10_000_000);
      expect(vaultBalance).to.equal(10_000_000);
    });

    it("increments market_count by 1 on each creation", async () => {
      const countBefore = (
        await program.account.cyperMarket.fetch(cyperMarketPda)
      ).marketCount.toNumber();
      await createMarketGroup(
        { yesNo: {} },
        { beyond: {} },
        "Will there be contact with extraterrestrial life by 2030?",
        { creatorResolved: {} },
        lockTs,
        resolveDeadline,
        []
      );
      const countAfter = (
        await program.account.cyperMarket.fetch(cyperMarketPda)
      ).marketCount.toNumber();
      expect(countAfter).to.equal(countBefore + 1);
    });

    it("rejects lock_timestamp less than 1 hour from now", async () => {
      try {
        await createMarketGroup(
          { yesNo: {} },
          { crypto: {} },
          "Will ETH flip BTC?",
          { creatorResolved: {} },
          Math.floor(Date.now() / 1000) + 1800, // 30 mins
          lockTs + 86400,
          []
        );
        expect.fail("Expected LockTooSoon error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("LockTooSoon");
      }
    });

    it("rejects resolve_deadline equal to lock_timestamp", async () => {
      try {
        await createMarketGroup(
          { yesNo: {} },
          { crypto: {} },
          "Will Solana flip Ethereum?",
          { creatorResolved: {} },
          lockTs,
          lockTs,
          []
        );
        expect.fail("Expected InvalidDeadline error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("InvalidDeadline");
      }
    });

    it("rejects resolve_deadline before lock_timestamp", async () => {
      try {
        await createMarketGroup(
          { yesNo: {} },
          { crypto: {} },
          "Will Solana flip Ethereum?",
          { creatorResolved: {} },
          lockTs,
          lockTs - 1,
          []
        );
        expect.fail("Expected InvalidDeadline error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("InvalidDeadline");
      }
    });

    it("rejects question longer than 200 bytes", async () => {
      try {
        await createMarketGroup(
          { yesNo: {} },
          { tech: {} },
          "A".repeat(201),
          { creatorResolved: {} },
          lockTs,
          resolveDeadline,
          []
        );
        expect.fail("Expected QuestionTooLong error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("QuestionTooLong");
      }
    });

    it("rejects MultiOutcome with fewer than 2 outcomes", async () => {
      try {
        await createMarketGroup(
          { multiOutcome: {} },
          { sports: {} },
          "Who wins the Champions League?",
          { creatorResolved: {} },
          lockTs,
          resolveDeadline,
          [Buffer.alloc(32)]
        );
        expect.fail("Expected InvalidOutcomeCount error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("InvalidOutcomeCount");
      }
    });

    it("rejects MultiOutcome with more than 4 outcomes", async () => {
      try {
        await createMarketGroup(
          { multiOutcome: {} },
          { sports: {} },
          "Who wins the Champions League?",
          { creatorResolved: {} },
          lockTs,
          resolveDeadline,
          Array.from({ length: 5 }, (_, i) => Buffer.alloc(32, i + 1))
        );
        expect.fail("Expected InvalidOutcomeCount error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("InvalidOutcomeCount");
      }
    });

    it("accepts question at exactly 200 bytes", async () => {
      const exactQuestion = "A".repeat(200);
      const { marketGroupPda } = await createMarketGroup(
        { yesNo: {} },
        { culture: {} },
        exactQuestion,
        { creatorResolved: {} },
        lockTs,
        resolveDeadline,
        []
      );
      const group = await program.account.marketGroup.fetch(marketGroupPda);
      expect(group.question).to.equal(exactQuestion);
    });
  });

  // ── create_flat_market ──────────────────────────────────────────────
  // Called once after create_market_group for YesNo or MultiOutcome groups.
  // Seeds: ["market", market_group, &[0u8]]

  describe("create_flat_market", () => {
    let yesnoGroupPda: PublicKey;
    let multiGroupPda: PublicKey;
    let accuracyGroupPda: PublicKey; // used for wrong-type error test

    before(async () => {
      ({ marketGroupPda: yesnoGroupPda } = await createMarketGroup(
        { yesNo: {} },
        { crypto: {} },
        "Will BTC hit $300k in 2026?",
        { creatorResolved: {} },
        lockTs,
        resolveDeadline,
        []
      ));
      ({ marketGroupPda: multiGroupPda } = await createMarketGroup(
        { multiOutcome: {} },
        { sports: {} },
        "Who wins the 2026 Champions League?",
        { creatorResolved: {} },
        lockTs,
        resolveDeadline,
        [Buffer.alloc(32, 1), Buffer.alloc(32, 2), Buffer.alloc(32, 3)]
      ));
      ({ marketGroupPda: accuracyGroupPda } = await createMarketGroup(
        { accuracy: {} },
        { economy: {} },
        "What will US CPI be in Jan 2026?",
        { pyth: {} },
        lockTs,
        resolveDeadline,
        []
      ));
    });

    it("creates flat market for a YesNo group with correct state", async () => {
      const mktPda = marketPda(yesnoGroupPda, 0);
      const config = await program.account.cyperMarket.fetch(cyperMarketPda);

      const sig = await program.methods
        .createFlatMarket()
        .accounts({
          creator: provider.wallet.publicKey,
          cyperMarket: cyperMarketPda,
          marketGroup: yesnoGroupPda,
          market: mktPda,
          usdcMint,
          systemProgram: SystemProgram.programId,
        })
        .rpc({ commitment: "confirmed" });

      console.log("CreateFlatMarket (YesNo) tx:", sig);

      const market = await program.account.market.fetch(mktPda);
      expect(market.group.toBase58()).to.equal(yesnoGroupPda.toBase58());
      expect(market.marketType).to.deep.equal({ yesNo: {} });
      // Flat markets use Tier::Micro as a placeholder; bet_size = 0 (variable stakes)
      expect(market.tier).to.deep.equal({ micro: {} });
      expect(market.betSize.toNumber()).to.equal(0);
      expect(market.tokenMint.toBase58()).to.equal(usdcMint.toBase58());
      // Fees inherited from global config
      expect(market.lpFeeBps).to.equal(config.defaultLpFeeBps);
      expect(market.protocolFeeBps).to.equal(config.defaultProtocolFeeBps);
      expect(market.totalParticipants).to.equal(0);
      expect(market.totalVolume.toNumber()).to.equal(0);
      expect(market.status).to.deep.equal({ open: {} });
      expect(market.pools).to.have.length(0);
      expect(market.settledAt).to.be.null;

      // group.single_market must point to the new market PDA
      const group = await program.account.marketGroup.fetch(yesnoGroupPda);
      expect(group.singleMarket?.toBase58()).to.equal(mktPda.toBase58());
    });

    it("creates flat market for a MultiOutcome group", async () => {
      const mktPda = marketPda(multiGroupPda, 0);

      await program.methods
        .createFlatMarket()
        .accounts({
          creator: provider.wallet.publicKey,
          cyperMarket: cyperMarketPda,
          marketGroup: multiGroupPda,
          market: mktPda,
          usdcMint,
          systemProgram: SystemProgram.programId,
        })
        .rpc({ commitment: "confirmed" });

      const market = await program.account.market.fetch(mktPda);
      expect(market.marketType).to.deep.equal({ multiOutcome: {} });
      expect(market.betSize.toNumber()).to.equal(0);

      const group = await program.account.marketGroup.fetch(multiGroupPda);
      expect(group.singleMarket?.toBase58()).to.equal(mktPda.toBase58());
    });

    it("rejects Accuracy market type", async () => {
      const mktPda = marketPda(accuracyGroupPda, 0);
      try {
        await program.methods
          .createFlatMarket()
          .accounts({
            creator: provider.wallet.publicKey,
            cyperMarket: cyperMarketPda,
            marketGroup: accuracyGroupPda,
            market: mktPda,
            usdcMint,
            systemProgram: SystemProgram.programId,
          })
          .rpc();
        expect.fail("Expected InvalidResolvedValue error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("InvalidResolvedValue");
      }
    });

    it("rejects a second call on the same group", async () => {
      // yesnoGroupPda already has a flat market from the test above.
      // The exact error (AccountAlreadyInitialized, PoolAlreadySettled, 0x0)
      // depends on which guard fires first and the anchor version — so we
      // flip the logic: track success, assert it didn't succeed, then verify
      // the on-chain state is unchanged.
      const mktPda = marketPda(yesnoGroupPda, 0);

      let succeeded = false;
      try {
        await program.methods
          .createFlatMarket()
          .accounts({
            creator: provider.wallet.publicKey,
            cyperMarket: cyperMarketPda,
            marketGroup: yesnoGroupPda,
            market: mktPda,
            usdcMint,
            systemProgram: SystemProgram.programId,
          })
          .rpc({ skipPreflight: true, commitment: "confirmed" });
        succeeded = true;
      } catch {
        // expected — swallow
      }

      expect(succeeded, "Duplicate flat market creation must be rejected").to.be
        .false;

      // On-chain state must be unchanged: group still points to the original market
      const group = await program.account.marketGroup.fetch(yesnoGroupPda);
      expect(group.singleMarket?.toBase58()).to.equal(mktPda.toBase58());
    });

    it("rejects a signer who is not the group creator", async () => {
      // Create a fresh group so the market PDA is unclaimed
      const { marketGroupPda: freshGroup } = await createMarketGroup(
        { yesNo: {} },
        { tech: {} },
        "Will Claude 5 be released in 2026?",
        { creatorResolved: {} },
        lockTs,
        resolveDeadline,
        []
      );
      const mktPda = marketPda(freshGroup, 0);

      const nonCreator = Keypair.generate();
      const airdropSig = await provider.connection.requestAirdrop(
        nonCreator.publicKey,
        2e9
      );
      await provider.connection.confirmTransaction(airdropSig, "confirmed");

      try {
        await program.methods
          .createFlatMarket()
          .accounts({
            creator: nonCreator.publicKey,
            cyperMarket: cyperMarketPda,
            marketGroup: freshGroup,
            market: mktPda,
            usdcMint,
            systemProgram: SystemProgram.programId,
          })
          .signers([nonCreator])
          .rpc();
        expect.fail("Expected ConstraintHasOne error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("ConstraintHasOne");
      }
    });
  });

  // ── create_tier_market ──────────────────────────────────────────────
  // Called 3 times (Micro / Standard / Whale) after create_market_group
  // for Accuracy groups only.
  // Seeds: ["market", market_group, &[tier as u8]]
  //   Micro = 0, Standard = 1, Whale = 2

  describe("create_tier_market", () => {
    let accuracyGroupPda: PublicKey;
    let yesnoGroupPda: PublicKey; // used for wrong-type error test

    before(async () => {
      ({ marketGroupPda: accuracyGroupPda } = await createMarketGroup(
        { accuracy: {} },
        { economy: {} },
        "What will ETH price be on Jan 1 2026?",
        { pyth: {} },
        lockTs,
        resolveDeadline,
        []
      ));
      ({ marketGroupPda: yesnoGroupPda } = await createMarketGroup(
        { yesNo: {} },
        { crypto: {} },
        "Will Bitcoin ETF AUM exceed $100B?",
        { creatorResolved: {} },
        lockTs,
        resolveDeadline,
        []
      ));
    });

    it("creates Micro tier market with $1 fixed stake", async () => {
      const mktPda = marketPda(accuracyGroupPda, 0); // Tier::Micro = 0
      const config = await program.account.cyperMarket.fetch(cyperMarketPda);

      const sig = await program.methods
        .createTierMarket({ micro: {} })
        .accounts({
          creator: provider.wallet.publicKey,
          cyperMarket: cyperMarketPda,
          marketGroup: accuracyGroupPda,
          market: mktPda,
          usdcMint,
          systemProgram: SystemProgram.programId,
        })
        .rpc({ commitment: "confirmed" });

      console.log("CreateTierMarket (Micro) tx:", sig);

      const market = await program.account.market.fetch(mktPda);
      expect(market.group.toBase58()).to.equal(accuracyGroupPda.toBase58());
      expect(market.marketType).to.deep.equal({ accuracy: {} });
      expect(market.tier).to.deep.equal({ micro: {} });
      expect(market.betSize.toNumber()).to.equal(1_000_000); // $1 USDC
      // Accuracy markets have no LP fee — only a platform cut from the loser pool
      expect(market.lpFeeBps).to.equal(0);
      expect(market.protocolFeeBps).to.equal(config.accuracyPlatformFeeBps);
      expect(market.tokenMint.toBase58()).to.equal(usdcMint.toBase58());
      expect(market.totalParticipants).to.equal(0);
      expect(market.totalVolume.toNumber()).to.equal(0);
      expect(market.status).to.deep.equal({ open: {} });

      // group.market_tier1 should be set; tier2 and tier3 still null
      const group = await program.account.marketGroup.fetch(accuracyGroupPda);
      expect(group.marketTier1?.toBase58()).to.equal(mktPda.toBase58());
      expect(group.marketTier2).to.be.null;
      expect(group.marketTier3).to.be.null;
    });

    it("creates Standard tier market with $10 fixed stake", async () => {
      const mktPda = marketPda(accuracyGroupPda, 1); // Tier::Standard = 1

      await program.methods
        .createTierMarket({ standard: {} })
        .accounts({
          creator: provider.wallet.publicKey,
          cyperMarket: cyperMarketPda,
          marketGroup: accuracyGroupPda,
          market: mktPda,
          usdcMint,
          systemProgram: SystemProgram.programId,
        })
        .rpc({ commitment: "confirmed" });

      const market = await program.account.market.fetch(mktPda);
      expect(market.tier).to.deep.equal({ standard: {} });
      expect(market.betSize.toNumber()).to.equal(10_000_000); // $10 USDC
      expect(market.lpFeeBps).to.equal(0);

      const group = await program.account.marketGroup.fetch(accuracyGroupPda);
      expect(group.marketTier2?.toBase58()).to.equal(mktPda.toBase58());
    });

    it("creates Whale tier market with $100 fixed stake", async () => {
      const mktPda = marketPda(accuracyGroupPda, 2); // Tier::Whale = 2

      await program.methods
        .createTierMarket({ whale: {} })
        .accounts({
          creator: provider.wallet.publicKey,
          cyperMarket: cyperMarketPda,
          marketGroup: accuracyGroupPda,
          market: mktPda,
          usdcMint,
          systemProgram: SystemProgram.programId,
        })
        .rpc({ commitment: "confirmed" });

      const market = await program.account.market.fetch(mktPda);
      expect(market.tier).to.deep.equal({ whale: {} });
      expect(market.betSize.toNumber()).to.equal(100_000_000); // $100 USDC
      expect(market.lpFeeBps).to.equal(0);

      const group = await program.account.marketGroup.fetch(accuracyGroupPda);
      expect(group.marketTier3?.toBase58()).to.equal(mktPda.toBase58());
    });

    it("all three tier markets are linked on the group after creation", async () => {
      // Verifies the combined state of the Micro/Standard/Whale tests above
      const group = await program.account.marketGroup.fetch(accuracyGroupPda);
      expect(group.marketTier1).to.not.be.null;
      expect(group.marketTier2).to.not.be.null;
      expect(group.marketTier3).to.not.be.null;
      expect(group.singleMarket).to.be.null; // Accuracy groups never set single_market
    });

    it("rejects wrong market type (YesNo group)", async () => {
      const mktPda = marketPda(yesnoGroupPda, 0);
      try {
        await program.methods
          .createTierMarket({ micro: {} })
          .accounts({
            creator: provider.wallet.publicKey,
            cyperMarket: cyperMarketPda,
            marketGroup: yesnoGroupPda,
            market: mktPda,
            usdcMint,
            systemProgram: SystemProgram.programId,
          })
          .rpc();
        expect.fail("Expected InvalidResolvedValue error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("InvalidResolvedValue");
      }
    });

    it("rejects a signer who is not the group creator", async () => {
      // Fresh accuracy group so the Micro PDA doesn't already exist
      const { marketGroupPda: freshGroup } = await createMarketGroup(
        { accuracy: {} },
        { economy: {} },
        "What will SPX be on Dec 31 2026?",
        { pyth: {} },
        lockTs,
        resolveDeadline,
        []
      );
      const mktPda = marketPda(freshGroup, 0);

      const nonCreator = Keypair.generate();
      const airdropSig = await provider.connection.requestAirdrop(
        nonCreator.publicKey,
        2e9
      );
      await provider.connection.confirmTransaction(airdropSig, "confirmed");

      try {
        await program.methods
          .createTierMarket({ micro: {} })
          .accounts({
            creator: nonCreator.publicKey,
            cyperMarket: cyperMarketPda,
            marketGroup: freshGroup,
            market: mktPda,
            usdcMint,
            systemProgram: SystemProgram.programId,
          })
          .signers([nonCreator])
          .rpc();
        expect.fail("Expected ConstraintHasOne error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("ConstraintHasOne");
      }
    });
  });

  // ── place_bet ───────────────────────────────────────────────────────
  // Variable-stake bets on YesNo / MultiOutcome flat markets.
  // Position PDA uniqueness enforces one bet per user per pool.

  describe("place_bet", () => {
    let yesnoGroupPda: PublicKey;
    let flatMktPda: PublicKey;
    let yesPool: PublicKey;
    let noPool: PublicKey;
    let yesVault: PublicKey;
    let noVault: PublicKey;
    let user2: Keypair;
    let user2Usdc: PublicKey;

    before(async () => {
      ({ marketGroupPda: yesnoGroupPda } = await createMarketGroup(
        { yesNo: {} },
        { crypto: {} },
        "Will BTC hit $150k in 2026?",
        { creatorResolved: {} },
        lockTs,
        resolveDeadline,
        []
      ));

      flatMktPda = marketPda(yesnoGroupPda, 0);
      await program.methods
        .createFlatMarket()
        .accounts({
          creator: provider.wallet.publicKey,
          cyperMarket: cyperMarketPda,
          marketGroup: yesnoGroupPda,
          market: flatMktPda,
          usdcMint,
          systemProgram: SystemProgram.programId,
        })
        .rpc({ commitment: "confirmed" });

      ({ pool: yesPool, vault: yesVault } = await createPool(
        yesnoGroupPda,
        flatMktPda,
        0,
        { yes: {} }
      ));
      ({ pool: noPool, vault: noVault } = await createPool(
        yesnoGroupPda,
        flatMktPda,
        1,
        { no: {} }
      ));

      // Second user for NO-side bet test
      user2 = Keypair.generate();
      const sig = await provider.connection.requestAirdrop(
        user2.publicKey,
        2e9
      );
      await provider.connection.confirmTransaction(sig, "confirmed");
      user2Usdc = await createAccount(
        provider.connection,
        payer,
        usdcMint,
        user2.publicKey
      );
      await mintTo(
        provider.connection,
        payer,
        usdcMint,
        user2Usdc,
        provider.wallet.publicKey,
        50_000_000 // $50
      );
      // Let the validator produce fresh blocks after setup transactions
      await new Promise((r) => setTimeout(r, 2000));
    });

    it("places a YES bet and records correct position + pool state", async () => {
      const stakeAmount = 5_000_000; // $5
      const positionPda = derivePositionPda(yesPool, provider.wallet.publicKey);

      const vaultBefore = Number(
        (await getAccount(provider.connection, yesVault)).amount
      );

      const sig = await program.methods
        .placeBet(0, Buffer.from([1]), new anchor.BN(stakeAmount))
        .accounts({
          user: provider.wallet.publicKey,
          cyperMarket: cyperMarketPda,
          marketGroup: yesnoGroupPda,
          market: flatMktPda,
          pool: yesPool,
          position: positionPda,
          poolVault: yesVault,
          userUsdc: creatorUsdcAccount,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .rpc({ commitment: "confirmed" });

      console.log("PlaceBet (YES) tx:", sig);

      const position = await program.account.position.fetch(positionPda);
      expect(position.user.toBase58()).to.equal(
        provider.wallet.publicKey.toBase58()
      );
      expect(position.pool.toBase58()).to.equal(yesPool.toBase58());
      expect(position.market.toBase58()).to.equal(flatMktPda.toBase58());
      expect(position.stake.toNumber()).to.equal(stakeAmount);
      expect(position.payout.toNumber()).to.equal(0);
      expect(position.status).to.deep.equal({ open: {} });
      expect(position.encryptedPayload).to.have.length(1);

      const pool = await program.account.pool.fetch(yesPool);
      expect(pool.participantCount).to.equal(1);
      expect(pool.totalStaked.toNumber()).to.equal(stakeAmount);

      const market = await program.account.market.fetch(flatMktPda);
      expect(market.totalParticipants).to.equal(1);
      expect(market.totalVolume.toNumber()).to.equal(stakeAmount);

      const vaultAfter = Number(
        (await getAccount(provider.connection, yesVault)).amount
      );
      expect(vaultAfter - vaultBefore).to.equal(stakeAmount);
    });

    it("places a NO bet with a second user and updates pool + market totals", async () => {
      const stakeAmount = 10_000_000; // $10
      const positionPda = derivePositionPda(noPool, user2.publicKey);

      await program.methods
        .placeBet(1, Buffer.from([0]), new anchor.BN(stakeAmount))
        .accounts({
          user: user2.publicKey,
          cyperMarket: cyperMarketPda,
          marketGroup: yesnoGroupPda,
          market: flatMktPda,
          pool: noPool,
          position: positionPda,
          poolVault: noVault,
          userUsdc: user2Usdc,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([user2])
        .rpc({ commitment: "confirmed" });

      const noPoolAcc = await program.account.pool.fetch(noPool);
      expect(noPoolAcc.participantCount).to.equal(1);
      expect(noPoolAcc.totalStaked.toNumber()).to.equal(stakeAmount);

      // Market totals should reflect both bets (5 + 10 = 15)
      const market = await program.account.market.fetch(flatMktPda);
      expect(market.totalParticipants).to.equal(2);
      expect(market.totalVolume.toNumber()).to.equal(5_000_000 + stakeAmount);
    });

    it("rejects stake below minimum ($0.10)", async () => {
      // Use noPool — user1 has not bet there yet so position PDA is fresh
      const positionPda = derivePositionPda(noPool, provider.wallet.publicKey);
      try {
        await program.methods
          .placeBet(1, Buffer.from([0]), new anchor.BN(50_000)) // $0.05 — below $0.10 min
          .accounts({
            user: provider.wallet.publicKey,
            cyperMarket: cyperMarketPda,
            marketGroup: yesnoGroupPda,
            market: flatMktPda,
            pool: noPool,
            position: positionPda,
            poolVault: noVault,
            userUsdc: creatorUsdcAccount,
            tokenProgram: TOKEN_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .rpc();
        expect.fail("Expected StakeTooLow error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("StakeTooLow");
      }
    });

    it("rejects encrypted payload larger than 256 bytes", async () => {
      // noPool / user1 position is still un-initialised after the failed StakeTooLow tx
      const positionPda = derivePositionPda(noPool, provider.wallet.publicKey);
      try {
        await program.methods
          .placeBet(1, Buffer.alloc(257, 0xab), new anchor.BN(1_000_000))
          .accounts({
            user: provider.wallet.publicKey,
            cyperMarket: cyperMarketPda,
            marketGroup: yesnoGroupPda,
            market: flatMktPda,
            pool: noPool,
            position: positionPda,
            poolVault: noVault,
            userUsdc: creatorUsdcAccount,
            tokenProgram: TOKEN_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .rpc();
        expect.fail("Expected InvalidPayloadSize error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("InvalidPayloadSize");
      }
    });

    it("rejects a duplicate bet from the same user on the same pool", async () => {
      // provider.wallet already placed a YES bet in the first test.
      // Position PDA already exists → AccountAlreadyInitialized (or similar).
      const positionPda = derivePositionPda(yesPool, provider.wallet.publicKey);

      let succeeded = false;
      try {
        await program.methods
          .placeBet(0, Buffer.from([1]), new anchor.BN(1_000_000))
          .accounts({
            user: provider.wallet.publicKey,
            cyperMarket: cyperMarketPda,
            marketGroup: yesnoGroupPda,
            market: flatMktPda,
            pool: yesPool,
            position: positionPda,
            poolVault: yesVault,
            userUsdc: creatorUsdcAccount,
            tokenProgram: TOKEN_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .rpc({ skipPreflight: true, commitment: "confirmed" });
        succeeded = true;
      } catch {
        // expected
      }
      expect(succeeded, "Duplicate bet must be rejected").to.be.false;

      // YES pool participant count must remain unchanged at 1
      const pool = await program.account.pool.fetch(yesPool);
      expect(pool.participantCount).to.equal(1);
    });
  });

  // ── place_bet_accuracy ──────────────────────────────────────────────
  // Fixed-stake bets on Accuracy tier markets.
  // Stake is always exactly market.bet_size; prediction stays encrypted.

  describe("place_bet_accuracy", () => {
    let accGroupPda: PublicKey;
    let microMktPda: PublicKey;
    let standardMktPda: PublicKey;
    let whaleMktPda: PublicKey;
    let microPool: PublicKey;
    let standardPool: PublicKey;
    let whalePool: PublicKey;
    let microVault: PublicKey;
    let standardVault: PublicKey;
    let whaleVault: PublicKey;
    // For wrong-market-type error test
    let yesnoErrGroupPda: PublicKey;
    let flatErrMktPda: PublicKey;
    let errPool: PublicKey;
    let errVault: PublicKey;

    before(async () => {
      // Accuracy group: 3 tier markets + one Accuracy pool per market
      ({ marketGroupPda: accGroupPda } = await createMarketGroup(
        { accuracy: {} },
        { economy: {} },
        "What will BTC price be on Jul 1 2026?",
        { pyth: {} },
        lockTs,
        resolveDeadline,
        []
      ));

      microMktPda = marketPda(accGroupPda, 0);
      standardMktPda = marketPda(accGroupPda, 1);
      whaleMktPda = marketPda(accGroupPda, 2);

      for (const [mktPda, tier] of [
        [microMktPda, { micro: {} }],
        [standardMktPda, { standard: {} }],
        [whaleMktPda, { whale: {} }],
      ] as [PublicKey, any][]) {
        await program.methods
          .createTierMarket(tier)
          .accounts({
            creator: provider.wallet.publicKey,
            cyperMarket: cyperMarketPda,
            marketGroup: accGroupPda,
            market: mktPda,
            usdcMint,
            systemProgram: SystemProgram.programId,
          })
          .rpc({ commitment: "confirmed" });
      }

      ({ pool: microPool, vault: microVault } = await createPool(
        accGroupPda,
        microMktPda,
        0,
        { accuracy: {} }
      ));
      ({ pool: standardPool, vault: standardVault } = await createPool(
        accGroupPda,
        standardMktPda,
        0,
        { accuracy: {} }
      ));
      ({ pool: whalePool, vault: whaleVault } = await createPool(
        accGroupPda,
        whaleMktPda,
        0,
        { accuracy: {} }
      ));

      // YesNo group + pool used for the "wrong market type" error test
      ({ marketGroupPda: yesnoErrGroupPda } = await createMarketGroup(
        { yesNo: {} },
        { crypto: {} },
        "Will ETH hit $10k in 2026?",
        { creatorResolved: {} },
        lockTs,
        resolveDeadline,
        []
      ));
      flatErrMktPda = marketPda(yesnoErrGroupPda, 0);
      await program.methods
        .createFlatMarket()
        .accounts({
          creator: provider.wallet.publicKey,
          cyperMarket: cyperMarketPda,
          marketGroup: yesnoErrGroupPda,
          market: flatErrMktPda,
          usdcMint,
          systemProgram: SystemProgram.programId,
        })
        .rpc({ commitment: "confirmed" });
      ({ pool: errPool, vault: errVault } = await createPool(
        yesnoErrGroupPda,
        flatErrMktPda,
        0,
        { yes: {} }
      ));
    });

    it("places a Micro accuracy bet ($1 fixed stake)", async () => {
      const positionPda = derivePositionPda(microPool, provider.wallet.publicKey);
      const vaultBefore = Number(
        (await getAccount(provider.connection, microVault)).amount
      );

      const sig = await program.methods
        .placeBetAccuracy(Buffer.from([42]))
        .accounts({
          user: provider.wallet.publicKey,
          cyperMarket: cyperMarketPda,
          marketGroup: accGroupPda,
          market: microMktPda,
          pool: microPool,
          position: positionPda,
          poolVault: microVault,
          userUsdc: creatorUsdcAccount,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .rpc({ commitment: "confirmed" });

      console.log("PlaceBetAccuracy (Micro) tx:", sig);

      const position = await program.account.position.fetch(positionPda);
      expect(position.stake.toNumber()).to.equal(1_000_000); // $1 fixed
      expect(position.status).to.deep.equal({ open: {} });
      expect(position.payout.toNumber()).to.equal(0);

      const pool = await program.account.pool.fetch(microPool);
      expect(pool.participantCount).to.equal(1);
      expect(pool.totalStaked.toNumber()).to.equal(1_000_000);

      const vaultAfter = Number(
        (await getAccount(provider.connection, microVault)).amount
      );
      expect(vaultAfter - vaultBefore).to.equal(1_000_000);
    });

    it("places a Standard accuracy bet ($10 fixed stake)", async () => {
      const positionPda = derivePositionPda(
        standardPool,
        provider.wallet.publicKey
      );

      await program.methods
        .placeBetAccuracy(Buffer.from([99]))
        .accounts({
          user: provider.wallet.publicKey,
          cyperMarket: cyperMarketPda,
          marketGroup: accGroupPda,
          market: standardMktPda,
          pool: standardPool,
          position: positionPda,
          poolVault: standardVault,
          userUsdc: creatorUsdcAccount,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .rpc({ commitment: "confirmed" });

      const position = await program.account.position.fetch(positionPda);
      expect(position.stake.toNumber()).to.equal(10_000_000); // $10 fixed

      const pool = await program.account.pool.fetch(standardPool);
      expect(pool.participantCount).to.equal(1);
      expect(pool.totalStaked.toNumber()).to.equal(10_000_000);
    });

    it("places a Whale accuracy bet ($100 fixed stake)", async () => {
      const positionPda = derivePositionPda(
        whalePool,
        provider.wallet.publicKey
      );

      await program.methods
        .placeBetAccuracy(Buffer.from([200]))
        .accounts({
          user: provider.wallet.publicKey,
          cyperMarket: cyperMarketPda,
          marketGroup: accGroupPda,
          market: whaleMktPda,
          pool: whalePool,
          position: positionPda,
          poolVault: whaleVault,
          userUsdc: creatorUsdcAccount,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .rpc({ commitment: "confirmed" });

      const position = await program.account.position.fetch(positionPda);
      expect(position.stake.toNumber()).to.equal(100_000_000); // $100 fixed

      const pool = await program.account.pool.fetch(whalePool);
      expect(pool.participantCount).to.equal(1);
      expect(pool.totalStaked.toNumber()).to.equal(100_000_000);
    });

    it("rejects place_bet_accuracy on a non-Accuracy market type", async () => {
      // flatErrMktPda is a YesNo market — instruction must reject with InvalidPoolIndex
      const positionPda = derivePositionPda(errPool, provider.wallet.publicKey);
      try {
        await program.methods
          .placeBetAccuracy(Buffer.from([1]))
          .accounts({
            user: provider.wallet.publicKey,
            cyperMarket: cyperMarketPda,
            marketGroup: yesnoErrGroupPda,
            market: flatErrMktPda,
            pool: errPool,
            position: positionPda,
            poolVault: errVault,
            userUsdc: creatorUsdcAccount,
            tokenProgram: TOKEN_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .rpc();
        expect.fail("Expected InvalidPoolIndex error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("InvalidPoolIndex");
      }
    });

    it("rejects encrypted payload larger than 256 bytes", async () => {
      // Use a fresh signer so the position PDA on microPool is uninitialised.
      // The payload check fires before any USDC transfer, so no USDC is needed.
      const freshUser = Keypair.generate();
      const airdropSig = await provider.connection.requestAirdrop(
        freshUser.publicKey,
        2e9 // SOL for rent
      );
      await provider.connection.confirmTransaction(airdropSig, "confirmed");

      const positionPda = derivePositionPda(microPool, freshUser.publicKey);
      try {
        await program.methods
          .placeBetAccuracy(Buffer.alloc(257, 0xcd))
          .accounts({
            user: freshUser.publicKey,
            cyperMarket: cyperMarketPda,
            marketGroup: accGroupPda,
            market: microMktPda,
            pool: microPool,
            position: positionPda,
            poolVault: microVault,
            userUsdc: creatorUsdcAccount, // never reached — payload check fires first
            tokenProgram: TOKEN_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .signers([freshUser])
          .rpc();
        expect.fail("Expected InvalidPayloadSize error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("InvalidPayloadSize");
      }
    });

    it("rejects a duplicate accuracy bet from the same user on the same pool", async () => {
      // provider.wallet already placed a Micro bet in the first accuracy test.
      const positionPda = derivePositionPda(microPool, provider.wallet.publicKey);

      let succeeded = false;
      try {
        await program.methods
          .placeBetAccuracy(Buffer.from([1]))
          .accounts({
            user: provider.wallet.publicKey,
            cyperMarket: cyperMarketPda,
            marketGroup: accGroupPda,
            market: microMktPda,
            pool: microPool,
            position: positionPda,
            poolVault: microVault,
            userUsdc: creatorUsdcAccount,
            tokenProgram: TOKEN_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .rpc({ skipPreflight: true, commitment: "confirmed" });
        succeeded = true;
      } catch {
        // expected
      }
      expect(succeeded, "Duplicate accuracy bet must be rejected").to.be.false;

      // Micro pool participant count must remain unchanged at 1
      const pool = await program.account.pool.fetch(microPool);
      expect(pool.participantCount).to.equal(1);
    });
  });

  // ── post_resolution ─────────────────────────────────────────────────
  // Oracle or creator posts the real-world answer after the group is locked.
  // Transitions status: Locked → Resolving. Opens a 1-hour dispute window.
  //
  // Checks (in order):
  //   1. group.status == Locked              → MarketNotLocked
  //   2. resolved_value type matches market  → InvalidResolvedValue / OutcomeOutOfRange
  //   3. oracle_signer matches oracle_feed   → UnauthorizedOracle
  //
  // Happy-path tests and error tests that fire after check #1 all require a
  // Locked group.  A group can only be locked via lock_market, which requires
  // clock.unix_timestamp >= lock_timestamp (= now + 7200 here).  That threshold
  // is never reached during a normal anchor test run, so only MarketNotLocked
  // (check #1 on an Open group) is feasible without BanksClient time-warp.

  describe("post_resolution", () => {
    let yesnoGroupPda: PublicKey;
    let multiGroupPda: PublicKey;
    let accuracyGroupPda: PublicKey;

    before(async () => {
      ({ marketGroupPda: yesnoGroupPda } = await createMarketGroup(
        { yesNo: {} },
        { crypto: {} },
        "Will SOL hit $1000 in 2026?",
        { creatorResolved: {} },
        lockTs,
        resolveDeadline,
        []
      ));
      ({ marketGroupPda: multiGroupPda } = await createMarketGroup(
        { multiOutcome: {} },
        { sports: {} },
        "Who wins the 2026 World Series?",
        { creatorResolved: {} },
        lockTs,
        resolveDeadline,
        [Buffer.alloc(32, 1), Buffer.alloc(32, 2), Buffer.alloc(32, 3)]
      ));
      ({ marketGroupPda: accuracyGroupPda } = await createMarketGroup(
        { accuracy: {} },
        { economy: {} },
        "What will ETH price be on Dec 31 2026?",
        { pyth: {} },
        lockTs,
        resolveDeadline,
        []
      ));
    });

    it("rejects post_resolution on an Open YesNo group (MarketNotLocked)", async () => {
      // oracle_signer identity doesn't matter — MarketNotLocked fires first.
      // Tuple variant encoding: { yesNo: { "0": bool } } (field index as key).
      try {
        await program.methods
          .postResolution({ yesNo: { "0": true } })
          .accounts({
            oracleSigner: provider.wallet.publicKey,
            marketGroup: yesnoGroupPda,
            cyperMarket: cyperMarketPda,
          })
          .rpc();
        expect.fail("Expected MarketNotLocked error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("MarketNotLocked");
      }
    });

    it("rejects post_resolution on an Open MultiOutcome group (MarketNotLocked)", async () => {
      try {
        await program.methods
          .postResolution({ outcome: { "0": 1 } })
          .accounts({
            oracleSigner: provider.wallet.publicKey,
            marketGroup: multiGroupPda,
            cyperMarket: cyperMarketPda,
          })
          .rpc();
        expect.fail("Expected MarketNotLocked error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("MarketNotLocked");
      }
    });

    it("rejects post_resolution on an Open Accuracy group (MarketNotLocked)", async () => {
      try {
        await program.methods
          .postResolution({ numeric: { "0": new anchor.BN(152_500) } })
          .accounts({
            oracleSigner: provider.wallet.publicKey,
            marketGroup: accuracyGroupPda,
            cyperMarket: cyperMarketPda,
          })
          .rpc();
        expect.fail("Expected MarketNotLocked error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("MarketNotLocked");
      }
    });

    it("group state is unchanged after failed post_resolution calls", async () => {
      // Verify none of the three failed calls above mutated group state.
      const group = await program.account.marketGroup.fetch(yesnoGroupPda);
      expect(group.resolvedValue).to.be.null;
      expect(group.resolvedAt).to.be.null;
      expect(group.disputeDeadline).to.be.null;
      expect(group.status).to.deep.equal({ open: {} });
    });
  });

  // ── lock_market ─────────────────────────────────────────────────────
  // Transitions a MarketGroup from Open → Locked once clock.unix_timestamp
  // reaches group.lock_timestamp.
  //
  // Happy-path tests (status becomes Locked, GroupLocked event emitted) are not
  // achievable in a standard `anchor test` run because create_market_group
  // enforces lock_timestamp >= now + MIN_LOCK_OFFSET (3600 s), so no group can
  // have a past lock_timestamp when tests execute.  Only the error paths that
  // fire before the clock check are reachable here.

  describe("lock_market", () => {
    let lockGroupPda: PublicKey;
    let lockMktPda: PublicKey;

    before(async () => {
      // Fresh YesNo group — lock_timestamp is 2 h in the future (lockTs)
      ({ marketGroupPda: lockGroupPda } = await createMarketGroup(
        { yesNo: {} },
        { crypto: {} },
        "Will ADA hit $5 in 2026?",
        { creatorResolved: {} },
        lockTs,
        resolveDeadline,
        []
      ));
      // Create a flat market so we have a valid Market account to pass as
      // the optional market_ref argument in one of the tests below.
      lockMktPda = marketPda(lockGroupPda, 0);
      await program.methods
        .createFlatMarket()
        .accounts({
          creator: provider.wallet.publicKey,
          cyperMarket: cyperMarketPda,
          marketGroup: lockGroupPda,
          market: lockMktPda,
          usdcMint,
          systemProgram: SystemProgram.programId,
        })
        .rpc({ commitment: "confirmed" });
    });

    it("rejects lock_market before lock_timestamp", async () => {
      // lock_market has no Signer account, so Anchor v1 may throw a
      // SendTransactionError (no .error.errorCode) rather than AnchorError.
      // Use the succeeded-flag pattern: verify the call is rejected and state
      // is unchanged, rather than relying on a specific error structure.
      let succeeded = false;
      try {
        await program.methods
          .lockMarket()
          .accounts({
            marketGroup: lockGroupPda,
            cyperMarket: cyperMarketPda,
          })
          .rpc({ skipPreflight: true, commitment: "confirmed" });
        succeeded = true;
      } catch {
        // expected — lock_timestamp is 2 h in the future
      }
      expect(succeeded, "lock_market must be rejected before lock_timestamp").to.be
        .false;
    });

    it("group status remains Open after a failed lock attempt", async () => {
      // Confirm the failed call above did NOT mutate the group state.
      const group = await program.account.marketGroup.fetch(lockGroupPda);
      expect(group.status).to.deep.equal({ open: {} });
    });

    it("rejects lock_market with optional market_ref provided before lock_timestamp", async () => {
      let succeeded = false;
      try {
        await program.methods
          .lockMarket()
          .accounts({
            marketGroup: lockGroupPda,
            cyperMarket: cyperMarketPda,
            marketRef: lockMktPda,
          })
          .rpc({ skipPreflight: true, commitment: "confirmed" });
        succeeded = true;
      } catch {
        // expected
      }
      expect(succeeded, "lock_market with market_ref must be rejected before lock_timestamp").to.be
        .false;
    });
  });

  // ── pool capacity limits ────────────────────────────────────────────
  //
  // place_bet (YesNo / MultiOutcome) : hard cap = 16 per pool
  // place_bet_accuracy (Accuracy)    : hard cap =  8 per pool
  //
  // Caps mirror the fixed circuit array sizes in encrypted-ixs/src/lib.rs:
  //   YesNoInput.positions: [u8; 16]   → 16 slots
  //   AccuracyInput.positions: [u64; 8] →  8 slots
  //
  // Without the guard, bet 17 (or 9) would be silently skipped at settlement
  // and the user's USDC would be locked forever.

  describe("pool capacity limits", () => {
    // ── YesNo YES pool — 8-slot cap ──────────────────────────────────

    describe("YesNo YES pool — 8-slot cap on place_bet", () => {
      let groupPda: PublicKey;
      let mktPda: PublicKey;
      let yesPool: PublicKey;
      let yesVault: PublicKey;
      // 9 users created in before() so it blocks only place bets with fresh blockhashes
      let funded: { user: Keypair; usdcAccount: PublicKey }[];

      before(async () => {
        ({ marketGroupPda: groupPda } = await createMarketGroup(
          { yesNo: {} },
          { crypto: {} },
          "Cap test: Will BTC hit $500k by 2028?",
          { creatorResolved: {} },
          lockTs,
          resolveDeadline,
          []
        ));
        mktPda = marketPda(groupPda, 0);
        await program.methods
          .createFlatMarket()
          .accounts({
            creator: provider.wallet.publicKey,
            cyperMarket: cyperMarketPda,
            marketGroup: groupPda,
            market: mktPda,
            usdcMint,
            systemProgram: SystemProgram.programId,
          })
          .rpc({ commitment: "confirmed" });
        ({ pool: yesPool, vault: yesVault } = await createPool(
          groupPda,
          mktPda,
          0,
          { yes: {} }
        ));
        // Create all 9 users (8 to fill + 1 for rejection test) here so
        // the it blocks only call rpc() with a fresh validator-state.
        funded = await createFundedUsers(9, 5_000_000);
        await new Promise((r) => setTimeout(r, 2000));
      });

      it("accepts exactly 8 bets filling the YES pool to circuit capacity", async () => {
        for (const { user, usdcAccount } of funded.slice(0, 8)) {
          const positionPda = derivePositionPda(yesPool, user.publicKey);
          await program.methods
            .placeBet(0, Buffer.from([1]), new anchor.BN(1_000_000))
            .accounts({
              user: user.publicKey,
              cyperMarket: cyperMarketPda,
              marketGroup: groupPda,
              market: mktPda,
              pool: yesPool,
              position: positionPda,
              poolVault: yesVault,
              userUsdc: usdcAccount,
              tokenProgram: TOKEN_PROGRAM_ID,
              systemProgram: SystemProgram.programId,
            })
            .signers([user])
            .rpc({ commitment: "confirmed" });
        }
        const pool = await program.account.pool.fetch(yesPool);
        expect(pool.participantCount).to.equal(8);
      });

      it("rejects the 9th bet on a full YES pool with PoolFull", async () => {
        const { user, usdcAccount } = funded[8];
        const positionPda = derivePositionPda(yesPool, user.publicKey);
        try {
          await program.methods
            .placeBet(0, Buffer.from([1]), new anchor.BN(1_000_000))
            .accounts({
              user: user.publicKey,
              cyperMarket: cyperMarketPda,
              marketGroup: groupPda,
              market: mktPda,
              pool: yesPool,
              position: positionPda,
              poolVault: yesVault,
              userUsdc: usdcAccount,
              tokenProgram: TOKEN_PROGRAM_ID,
              systemProgram: SystemProgram.programId,
            })
            .signers([user])
            .rpc();
          expect.fail("Expected PoolFull error");
        } catch (err: any) {
          expect(err.error.errorCode.code).to.equal("PoolFull");
        }
        // Pool count must remain exactly 8 — no partial state mutation
        const pool = await program.account.pool.fetch(yesPool);
        expect(pool.participantCount).to.equal(8);
      });
    });

    // ── Accuracy Micro pool — 4-slot cap ─────────────────────────────

    describe("Accuracy Micro pool — 4-slot cap on place_bet_accuracy", () => {
      let accGroupPda: PublicKey;
      let microMktPda: PublicKey;
      let microPool: PublicKey;
      let microVault: PublicKey;
      // 5 users created in before() so it blocks only place bets with fresh blockhashes
      let funded: { user: Keypair; usdcAccount: PublicKey }[];

      before(async () => {
        ({ marketGroupPda: accGroupPda } = await createMarketGroup(
          { accuracy: {} },
          { economy: {} },
          "Cap test: What will ETH be on Jan 1 2028?",
          { pyth: {} },
          lockTs,
          resolveDeadline,
          []
        ));
        microMktPda = marketPda(accGroupPda, 0);
        await program.methods
          .createTierMarket({ micro: {} })
          .accounts({
            creator: provider.wallet.publicKey,
            cyperMarket: cyperMarketPda,
            marketGroup: accGroupPda,
            market: microMktPda,
            usdcMint,
            systemProgram: SystemProgram.programId,
          })
          .rpc({ commitment: "confirmed" });
        ({ pool: microPool, vault: microVault } = await createPool(
          accGroupPda,
          microMktPda,
          0,
          { accuracy: {} }
        ));
        // Create all 5 users (4 to fill + 1 for rejection test) here so
        // the it blocks only call rpc() with a fresh validator-state.
        funded = await createFundedUsers(5, 5_000_000);
        await new Promise((r) => setTimeout(r, 2000));
      });

      it("accepts exactly 4 bets filling the Accuracy pool to circuit capacity", async () => {
        for (const { user, usdcAccount } of funded.slice(0, 4)) {
          const positionPda = derivePositionPda(microPool, user.publicKey);
          await program.methods
            .placeBetAccuracy(Buffer.from([42]))
            .accounts({
              user: user.publicKey,
              cyperMarket: cyperMarketPda,
              marketGroup: accGroupPda,
              market: microMktPda,
              pool: microPool,
              position: positionPda,
              poolVault: microVault,
              userUsdc: usdcAccount,
              tokenProgram: TOKEN_PROGRAM_ID,
              systemProgram: SystemProgram.programId,
            })
            .signers([user])
            .rpc({ commitment: "confirmed" });
        }
        const pool = await program.account.pool.fetch(microPool);
        expect(pool.participantCount).to.equal(4);
      });

      it("rejects the 5th bet on a full Accuracy pool with PoolFull", async () => {
        const { user, usdcAccount } = funded[4];
        const positionPda = derivePositionPda(microPool, user.publicKey);
        try {
          await program.methods
            .placeBetAccuracy(Buffer.from([99]))
            .accounts({
              user: user.publicKey,
              cyperMarket: cyperMarketPda,
              marketGroup: accGroupPda,
              market: microMktPda,
              pool: microPool,
              position: positionPda,
              poolVault: microVault,
              userUsdc: usdcAccount,
              tokenProgram: TOKEN_PROGRAM_ID,
              systemProgram: SystemProgram.programId,
            })
            .signers([user])
            .rpc();
          expect.fail("Expected PoolFull error");
        } catch (err: any) {
          expect(err.error.errorCode.code).to.equal("PoolFull");
        }
        // Pool count must remain exactly 4 — no partial state mutation
        const pool = await program.account.pool.fetch(microPool);
        expect(pool.participantCount).to.equal(4);
      });
    });
  });

  // ── init comp defs ─────────────────────────────────────────────────
  // Initializes the three Arcium computation definitions (settle_yesno,
  // settle_multioutcome, settle_accuracy) and uploads their circuits.
  // These must run before any queue_settlement instruction can be called.

  describe("init comp defs", () => {
    async function initCompDef(circuitName: string): Promise<{
      compDefPDA: PublicKey;
      sig: string;
    }> {
      const baseSeed = getArciumAccountBaseSeed(
        "ComputationDefinitionAccount"
      );
      const offset = getCompDefAccOffset(circuitName);
      const compDefPDA = PublicKey.findProgramAddressSync(
        [baseSeed, program.programId.toBuffer(), offset],
        getArciumProgramId()
      )[0];

      const mxeAccount = getMXEAccAddress(program.programId);
      const mxeAcc = await arciumProgram.account.mxeAccount.fetch(mxeAccount);
      const lutAddress = getLookupTableAddress(
        program.programId,
        mxeAcc.lutOffsetSlot
      );

      // Map circuit name to the init method
      let sig: string;
      const accounts = {
        compDefAccount: compDefPDA,
        payer: payer.publicKey,
        mxeAccount,
        addressLookupTable: lutAddress,
      };
      const rpcOpts = { commitment: "confirmed" as anchor.web3.Commitment };

      if (circuitName === "settle_yesno") {
        sig = await program.methods
          .initYesnoCompDef()
          .accounts(accounts)
          .signers([payer])
          .rpc(rpcOpts);
      } else if (circuitName === "settle_multioutcome") {
        sig = await program.methods
          .initMultioutcomeCompDef()
          .accounts(accounts)
          .signers([payer])
          .rpc(rpcOpts);
      } else {
        sig = await program.methods
          .initAccuracyCompDef()
          .accounts(accounts)
          .signers([payer])
          .rpc(rpcOpts);
      }

      console.log(`Init ${circuitName} comp def tx:`, sig);

      // Upload circuit binary
      const rawCircuit = fs.readFileSync(`build/${circuitName}.arcis`);
      await uploadCircuit(
        provider as anchor.AnchorProvider,
        circuitName,
        program.programId,
        rawCircuit,
        true,
        500,
        {
          skipPreflight: true,
          preflightCommitment: "confirmed",
          commitment: "confirmed",
        }
      );
      console.log(`Uploaded ${circuitName} circuit`);

      return { compDefPDA, sig };
    }

    // Simplified circuits now fit within Arcium's CU limit:
    //   settle_yesno:        ~525M ACUs  (was ~15.9B)
    //   settle_multioutcome: ~525M ACUs  (was ~15.9B)
    //   settle_accuracy:     ~536M ACUs  (was ~34.7B)

    it("initializes settle_yesno comp def and uploads circuit", async () => {
      const { compDefPDA } = await initCompDef("settle_yesno");
      const acc = await arciumProgram.account.computationDefinitionAccount.fetch(compDefPDA);
      expect(acc).to.not.be.null;
    });

    it("initializes settle_multioutcome comp def and uploads circuit", async () => {
      const { compDefPDA } = await initCompDef("settle_multioutcome");
      const acc = await arciumProgram.account.computationDefinitionAccount.fetch(compDefPDA);
      expect(acc).to.not.be.null;
    });

    it("initializes settle_accuracy comp def and uploads circuit", async () => {
      const { compDefPDA } = await initCompDef("settle_accuracy");
      const acc = await arciumProgram.account.computationDefinitionAccount.fetch(compDefPDA);
      expect(acc).to.not.be.null;
    });
  });

  // ── queue settlement error paths ───────────────────────────────────
  // queue_settlement_yesno/multioutcome/accuracy all require:
  //   1. Comp defs initialized (done above)
  //   2. Group in Resolving status (instruction body check)
  // We can't reach Resolving state (lock_timestamp in future), so we
  // verify the calls are rejected and group state is unchanged.
  // Current expected error: AccountNotInitialized (comp def not init'd).

  describe("queue settlement error paths", () => {
    let yesnoGroupPda: PublicKey;
    let yesnoMktPda: PublicKey;
    let yesnoPool: PublicKey;

    let multiGroupPda: PublicKey;
    let multiMktPda: PublicKey;
    let multiPool: PublicKey;

    let accGroupPda: PublicKey;
    let accMktPda: PublicKey;
    let accPool: PublicKey;

    before(async () => {
      // YesNo setup
      ({ marketGroupPda: yesnoGroupPda } = await createMarketGroup(
        { yesNo: {} },
        { crypto: {} },
        "Queue test: Will BTC hit $200k?",
        { creatorResolved: {} },
        lockTs,
        resolveDeadline,
        []
      ));
      yesnoMktPda = marketPda(yesnoGroupPda, 0);
      await program.methods
        .createFlatMarket()
        .accounts({
          creator: provider.wallet.publicKey,
          cyperMarket: cyperMarketPda,
          marketGroup: yesnoGroupPda,
          market: yesnoMktPda,
          usdcMint,
          systemProgram: SystemProgram.programId,
        })
        .rpc({ commitment: "confirmed" });
      ({ pool: yesnoPool } = await createPool(
        yesnoGroupPda,
        yesnoMktPda,
        0,
        { yes: {} }
      ));

      // MultiOutcome setup
      ({ marketGroupPda: multiGroupPda } = await createMarketGroup(
        { multiOutcome: {} },
        { sports: {} },
        "Queue test: Who wins 2026 World Cup?",
        { creatorResolved: {} },
        lockTs,
        resolveDeadline,
        [Buffer.alloc(32, 1), Buffer.alloc(32, 2), Buffer.alloc(32, 3)]
      ));
      multiMktPda = marketPda(multiGroupPda, 0);
      await program.methods
        .createFlatMarket()
        .accounts({
          creator: provider.wallet.publicKey,
          cyperMarket: cyperMarketPda,
          marketGroup: multiGroupPda,
          market: multiMktPda,
          usdcMint,
          systemProgram: SystemProgram.programId,
        })
        .rpc({ commitment: "confirmed" });
      ({ pool: multiPool } = await createPool(
        multiGroupPda,
        multiMktPda,
        0,
        { outcome: { "0": 0 } }
      ));

      // Accuracy setup
      ({ marketGroupPda: accGroupPda } = await createMarketGroup(
        { accuracy: {} },
        { economy: {} },
        "Queue test: What will ETH price be?",
        { pyth: {} },
        lockTs,
        resolveDeadline,
        []
      ));
      accMktPda = marketPda(accGroupPda, 0);
      await program.methods
        .createTierMarket({ micro: {} })
        .accounts({
          creator: provider.wallet.publicKey,
          cyperMarket: cyperMarketPda,
          marketGroup: accGroupPda,
          market: accMktPda,
          usdcMint,
          systemProgram: SystemProgram.programId,
        })
        .rpc({ commitment: "confirmed" });
      ({ pool: accPool } = await createPool(
        accGroupPda,
        accMktPda,
        0,
        { accuracy: {} }
      ));
    });

    it("rejects queue_settlement_yesno on an Open group", async () => {
      const computationOffset = new anchor.BN(randomBytes(8), "hex");
      const mxeAccount = getMXEAccAddress(program.programId);
      const compDefOffset = Buffer.from(
        getCompDefAccOffset("settle_yesno")
      ).readUInt32LE();

      let succeeded = false;
      try {
        await program.methods
          .queueSettlementYesno(
            computationOffset,
            [[...Buffer.alloc(32, 1)]],        // encrypted_positions
            [...Buffer.alloc(32, 0xaa)],        // pubkey
            new anchor.BN(0),                   // nonce
            0                                   // resolved_side
          )
          .accountsPartial({
            payer: payer.publicKey,
            marketGroup: yesnoGroupPda,
            market: yesnoMktPda,
            pool: yesnoPool,
            mxeAccount,
            mempoolAccount: getMempoolAccAddress(
              arciumEnv.arciumClusterOffset
            ),
            executingPool: getExecutingPoolAccAddress(
              arciumEnv.arciumClusterOffset
            ),
            computationAccount: getComputationAccAddress(
              arciumEnv.arciumClusterOffset,
              computationOffset
            ),
            compDefAccount: getCompDefAccAddress(
              program.programId,
              compDefOffset
            ),
            clusterAccount: getClusterAccAddress(
              arciumEnv.arciumClusterOffset
            ),
          })
          .signers([payer])
          .rpc({ skipPreflight: true, commitment: "confirmed" });
        succeeded = true;
      } catch {
        // Expected — AccountNotInitialized (comp def not init'd) or
        // MarketNotResolving (if comp def were init'd)
      }
      expect(succeeded, "queue_settlement_yesno must be rejected").to.be.false;
    });

    it("rejects queue_settlement_multioutcome on an Open group", async () => {
      const computationOffset = new anchor.BN(randomBytes(8), "hex");
      const mxeAccount = getMXEAccAddress(program.programId);
      const compDefOffset = Buffer.from(
        getCompDefAccOffset("settle_multioutcome")
      ).readUInt32LE();

      let succeeded = false;
      try {
        await program.methods
          .queueSettlementMultioutcome(
            computationOffset,
            [[...Buffer.alloc(32, 1)]],        // encrypted_positions
            [...Buffer.alloc(32, 0xbb)],        // pubkey
            new anchor.BN(0),                   // nonce
            0                                   // resolved_outcome
          )
          .accountsPartial({
            payer: payer.publicKey,
            marketGroup: multiGroupPda,
            market: multiMktPda,
            pool: multiPool,
            mxeAccount,
            mempoolAccount: getMempoolAccAddress(
              arciumEnv.arciumClusterOffset
            ),
            executingPool: getExecutingPoolAccAddress(
              arciumEnv.arciumClusterOffset
            ),
            computationAccount: getComputationAccAddress(
              arciumEnv.arciumClusterOffset,
              computationOffset
            ),
            compDefAccount: getCompDefAccAddress(
              program.programId,
              compDefOffset
            ),
            clusterAccount: getClusterAccAddress(
              arciumEnv.arciumClusterOffset
            ),
          })
          .signers([payer])
          .rpc({ skipPreflight: true, commitment: "confirmed" });
        succeeded = true;
      } catch {
        // Expected — AccountNotInitialized (comp def not init'd) or
        // MarketNotResolving (if comp def were init'd)
      }
      expect(succeeded, "queue_settlement_multioutcome must be rejected").to.be
        .false;
    });

    it("rejects queue_settlement_accuracy on an Open group", async () => {
      const computationOffset = new anchor.BN(randomBytes(8), "hex");
      const mxeAccount = getMXEAccAddress(program.programId);
      const compDefOffset = Buffer.from(
        getCompDefAccOffset("settle_accuracy")
      ).readUInt32LE();

      let succeeded = false;
      try {
        await program.methods
          .queueSettlementAccuracy(
            computationOffset,
            [[...Buffer.alloc(32, 1)]],        // encrypted_positions
            [...Buffer.alloc(32, 0xcc)],        // pubkey
            new anchor.BN(0),                   // nonce
            new anchor.BN(152_500)              // resolved_value
          )
          .accountsPartial({
            payer: payer.publicKey,
            marketGroup: accGroupPda,
            market: accMktPda,
            pool: accPool,
            mxeAccount,
            mempoolAccount: getMempoolAccAddress(
              arciumEnv.arciumClusterOffset
            ),
            executingPool: getExecutingPoolAccAddress(
              arciumEnv.arciumClusterOffset
            ),
            computationAccount: getComputationAccAddress(
              arciumEnv.arciumClusterOffset,
              computationOffset
            ),
            compDefAccount: getCompDefAccAddress(
              program.programId,
              compDefOffset
            ),
            clusterAccount: getClusterAccAddress(
              arciumEnv.arciumClusterOffset
            ),
          })
          .signers([payer])
          .rpc({ skipPreflight: true, commitment: "confirmed" });
        succeeded = true;
      } catch {
        // Expected — AccountNotInitialized (comp def not init'd) or
        // MarketNotResolving (if comp def were init'd)
      }
      expect(succeeded, "queue_settlement_accuracy must be rejected").to.be
        .false;
    });

    it("group status unchanged after failed queue settlement calls", async () => {
      const yesnoGroup = await program.account.marketGroup.fetch(
        yesnoGroupPda
      );
      expect(yesnoGroup.status).to.deep.equal({ open: {} });

      const multiGroup = await program.account.marketGroup.fetch(
        multiGroupPda
      );
      expect(multiGroup.status).to.deep.equal({ open: {} });

      const accGroup = await program.account.marketGroup.fetch(accGroupPda);
      expect(accGroup.status).to.deep.equal({ open: {} });
    });
  });

  // ── accuracy_send_fees ─────────────────────────────────────────────
  // Called by backend after settle_accuracy_callback to send platform
  // fees from pool vault to treasury.  Requires pool.status == Settled.

  describe("accuracy_send_fees", () => {
    let accGroupPda: PublicKey;
    let accMktPda: PublicKey;
    let accPool: PublicKey;
    let accVault: PublicKey;

    before(async () => {
      ({ marketGroupPda: accGroupPda } = await createMarketGroup(
        { accuracy: {} },
        { economy: {} },
        "Fee test: What will gold price be?",
        { pyth: {} },
        lockTs,
        resolveDeadline,
        []
      ));
      accMktPda = marketPda(accGroupPda, 0);
      await program.methods
        .createTierMarket({ micro: {} })
        .accounts({
          creator: provider.wallet.publicKey,
          cyperMarket: cyperMarketPda,
          marketGroup: accGroupPda,
          market: accMktPda,
          usdcMint,
          systemProgram: SystemProgram.programId,
        })
        .rpc({ commitment: "confirmed" });
      ({ pool: accPool, vault: accVault } = await createPool(
        accGroupPda,
        accMktPda,
        0,
        { accuracy: {} }
      ));
    });

    it("rejects accuracy_send_fees on a non-settled pool (PoolNotSettled)", async () => {
      const vaultAuth = deriveVaultAuthPda(accPool);

      try {
        await program.methods
          .accuracySendFees(new anchor.BN(1_000_000))
          .accounts({
            pool: accPool,
            poolVault: accVault,
            poolVaultAuthority: vaultAuth,
            treasuryUsdc: creatorUsdcAccount, // reuse existing USDC account
            tokenProgram: TOKEN_PROGRAM_ID,
          })
          .rpc();
        expect.fail("Expected PoolNotSettled error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("PoolNotSettled");
      }
    });

    it("pool status unchanged after failed accuracy_send_fees call", async () => {
      const pool = await program.account.pool.fetch(accPool);
      expect(pool.status).to.deep.equal({ open: {} });
    });
  });
});
