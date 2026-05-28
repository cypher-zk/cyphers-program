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

  it("Is initialized!", async () => {
    const authority = provider.wallet.publicKey;
    const treasury = Keypair.generate().publicKey;

    const protocolFeeBps = 50; // 0.5%
    const lpFeeBps = 150; // 1.5%
    const accuracyFeeBps = 2000; // 20%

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

    console.log(
      "CyperMarket initialized successfully:",
      cyperMarketPda.toBase58()
    );
  });

  describe("create_market_group", () => {
    let usdcMint: PublicKey;
    let creatorUsdcAccount: PublicKey;
    const oracleFeed = Keypair.generate().publicKey;
    const payer = (provider.wallet as anchor.Wallet).payer;

    // 2 hours from now — satisfies MIN_LOCK_OFFSET of 1 hour
    const lockTs = Math.floor(Date.now() / 1000) + 7200;
    const resolveDeadline = lockTs + 86400; // 1 day after lock

    before(async () => {
      usdcMint = await createMint(
        provider.connection,
        payer,
        provider.wallet.publicKey,
        null,
        6 // 6 decimals, matching USDC
      );

      creatorUsdcAccount = await createAccount(
        provider.connection,
        payer,
        usdcMint,
        provider.wallet.publicKey
      );

      // Mint enough USDC for all tests (10 markets × $10 bond)
      await mintTo(
        provider.connection,
        payer,
        usdcMint,
        creatorUsdcAccount,
        provider.wallet.publicKey,
        100_000_000 // $100 USDC
      );

      // Let the localnet validator produce a few fresh blocks after the SPL
      // token setup transactions. Without this, anchor's blockhash fetch can
      // land on a slot the validator hasn't yet indexed for simulation,
      // causing "Blockhash not found" on the first few tests.
      await new Promise((r) => setTimeout(r, 2000));
    });

    // Derive all PDAs needed for a market group at the given market_count index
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
      const outcomeLabels = [Buffer.alloc(32, 1), Buffer.alloc(32, 2)];

      const { marketGroupPda } = await createMarketGroup(
        { multiOutcome: {} },
        { politics: {} },
        "Who wins the 2026 US election?",
        { creatorResolved: {} },
        lockTs,
        resolveDeadline,
        outcomeLabels
      );

      const group = await program.account.marketGroup.fetch(marketGroupPda);
      expect(group.marketType).to.deep.equal({ multiOutcome: {} });
      expect(group.outcomeLabels).to.have.length(2);
    });

    it("creates a MultiOutcome market group with 4 outcomes", async () => {
      const outcomeLabels = [
        Buffer.alloc(32, 1),
        Buffer.alloc(32, 2),
        Buffer.alloc(32, 3),
        Buffer.alloc(32, 4),
      ];

      const { marketGroupPda } = await createMarketGroup(
        { multiOutcome: {} },
        { sports: {} },
        "Which team wins the 2026 World Cup?",
        { creatorResolved: {} },
        lockTs,
        resolveDeadline,
        outcomeLabels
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
      const tooSoonLock = Math.floor(Date.now() / 1000) + 1800; // 30 mins

      try {
        await createMarketGroup(
          { yesNo: {} },
          { crypto: {} },
          "Will ETH flip BTC?",
          { creatorResolved: {} },
          tooSoonLock,
          tooSoonLock + 86400,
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
          lockTs, // equal — not strictly greater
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
      const longQuestion = "A".repeat(201);

      try {
        await createMarketGroup(
          { yesNo: {} },
          { tech: {} },
          longQuestion,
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
          [Buffer.alloc(32)] // only 1 label
        );
        expect.fail("Expected InvalidOutcomeCount error");
      } catch (err: any) {
        expect(err.error.errorCode.code).to.equal("InvalidOutcomeCount");
      }
    });

    it("rejects MultiOutcome with more than 4 outcomes", async () => {
      const fiveLabels = Array.from({ length: 5 }, (_, i) =>
        Buffer.alloc(32, i + 1)
      );

      try {
        await createMarketGroup(
          { multiOutcome: {} },
          { sports: {} },
          "Who wins the Champions League?",
          { creatorResolved: {} },
          lockTs,
          resolveDeadline,
          fiveLabels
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
});
