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

describe("CypherProgram", () => {
  anchor.setProvider(anchor.AnchorProvider.env());
  const program = anchor.workspace.CypherProgram as Program<CypherProgram>;
  const provider = anchor.getProvider() as anchor.AnchorProvider;

  const [cyperMarketPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("cyper_market")],
    program.programId
  );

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
    // $200 covers all test bonds (20 groups × $10)
    await mintTo(
      provider.connection,
      payer,
      usdcMint,
      creatorUsdcAccount,
      provider.wallet.publicKey,
      200_000_000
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
});
