import { describe, it, expect, beforeAll } from "bun:test";
import * as anchor from "@anchor-lang/core";
import { PublicKey, Keypair, Connection } from "@solana/web3.js";
import { createMint, createAccount, mintTo } from "@solana/spl-token";
import { CypherClient } from "../src/client.js";
import { getCyperMarketPda } from "../src/pda.js";
import * as fs from "fs";
import * as os from "os";

// Load wallet from default solana keypair
const keypairPath = `${os.homedir()}/.config/solana/id.json`;
const secretKey = Uint8Array.from(JSON.parse(fs.readFileSync(keypairPath, "utf-8")));
const payer = Keypair.fromSecretKey(secretKey);
const wallet = new anchor.Wallet(payer);

// Tests require a running localnet:  arcium localnet --skip-build --skip-keygen
// For devnet smoke test run:         RPC_URL=https://api.devnet.solana.com bun test sdk/tests/devnet.test.ts
const RPC = process.env.RPC_URL || "http://127.0.0.1:8899";

describe("CypherSDK", () => {
  const client = new CypherClient(wallet, RPC);
  const connection = client.provider.connection;

  let usdcMint: PublicKey;
  let creatorUsdcAccount: PublicKey;
  const oracleFeed = Keypair.generate().publicKey;
  const lockTs = Math.floor(Date.now() / 1000) + 7200;
  const resolveDeadline = lockTs + 86400;

  beforeAll(async () => {
    usdcMint = await createMint(connection, payer, payer.publicKey, null, 6);
    creatorUsdcAccount = await createAccount(
      connection, payer, usdcMint, payer.publicKey
    );
    await mintTo(
      connection, payer, usdcMint, creatorUsdcAccount,
      payer.publicKey, 500_000_000
    );
    await new Promise((r) => setTimeout(r, 2000));
  });

  it("initialize", async () => {
    const treasury = Keypair.generate().publicKey;
    const sig = await client.initialize({
      treasury,
      protocolFeeBps: 50,
      lpFeeBps: 150,
      accuracyPlatformFeeBps: 2000,
    });
    expect(sig).toBeTruthy();

    const account = await client.fetchCyperMarket();
    expect(account.authority.toBase58()).toBe(payer.publicKey.toBase58());
    expect(account.marketCount.toNumber()).toBe(0);
  });

  it("create market group (YesNo)", async () => {
    const { sig, marketGroupPda } = await client.createMarketGroup({
      marketType: { yesNo: {} },
      category: { crypto: {} },
      question: "Will BTC reach $200k by end of 2025?",
      oracleType: { creatorResolved: {} },
      lockTimestamp: lockTs,
      resolveDeadline,
      outcomeLabels: [],
      oracleFeed,
      creatorUsdc: creatorUsdcAccount,
      usdcMint,
    });
    expect(sig).toBeTruthy();

    const group = await client.fetchMarketGroup(marketGroupPda);
    expect(group.question).toBe("Will BTC reach $200k by end of 2025?");
    expect(group.status).toEqual({ open: {} });
    expect(group.creatorBond.toNumber()).toBe(10_000_000);
  });

  it("create flat market", async () => {
    const { marketGroupPda } = await client.createMarketGroup({
      marketType: { yesNo: {} },
      category: { tech: {} },
      question: "SDK test flat market?",
      oracleType: { creatorResolved: {} },
      lockTimestamp: lockTs,
      resolveDeadline,
      outcomeLabels: [],
      oracleFeed,
      creatorUsdc: creatorUsdcAccount,
      usdcMint,
    });

    const { sig, marketPda } = await client.createFlatMarket({
      marketGroupPda,
      usdcMint,
    });
    expect(sig).toBeTruthy();

    const market = await client.fetchMarket(marketPda);
    expect(market.marketType).toEqual({ yesNo: {} });
    expect(market.betSize.toNumber()).toBe(0);
  });

  it("create tier market (Accuracy)", async () => {
    const { marketGroupPda } = await client.createMarketGroup({
      marketType: { accuracy: {} },
      category: { economy: {} },
      question: "SDK test tier market?",
      oracleType: { pyth: {} },
      lockTimestamp: lockTs,
      resolveDeadline,
      outcomeLabels: [],
      oracleFeed,
      creatorUsdc: creatorUsdcAccount,
      usdcMint,
    });

    const { sig, marketPda } = await client.createTierMarket({
      marketGroupPda,
      tier: { micro: {} },
      usdcMint,
    });
    expect(sig).toBeTruthy();

    const market = await client.fetchMarket(marketPda);
    expect(market.tier).toEqual({ micro: {} });
    expect(market.betSize.toNumber()).toBe(1_000_000);
  });

  it("create pool + place bet", async () => {
    const { marketGroupPda } = await client.createMarketGroup({
      marketType: { yesNo: {} },
      category: { crypto: {} },
      question: "SDK pool + bet test?",
      oracleType: { creatorResolved: {} },
      lockTimestamp: lockTs,
      resolveDeadline,
      outcomeLabels: [],
      oracleFeed,
      creatorUsdc: creatorUsdcAccount,
      usdcMint,
    });

    const { marketPda } = await client.createFlatMarket({
      marketGroupPda,
      usdcMint,
    });

    const { poolPda, vaultPda } = await client.createPool({
      marketGroupPda,
      marketPda,
      poolIndex: 0,
      poolType: { yes: {} },
      usdcMint,
    });

    const pool = await client.fetchPool(poolPda);
    expect(pool.poolType).toEqual({ yes: {} });
    expect(pool.participantCount).toBe(0);

    const { sig, positionPda } = await client.placeBet({
      marketGroupPda,
      marketPda,
      poolPda,
      poolVault: vaultPda,
      userUsdc: creatorUsdcAccount,
      poolIndex: 0,
      encryptedPayload: Buffer.from([1]),
      stakeAmount: 5_000_000,
    });
    expect(sig).toBeTruthy();

    const position = await client.fetchPosition(positionPda);
    expect(position.stake.toNumber()).toBe(5_000_000);
    expect(position.status).toEqual({ open: {} });
  });

  it("place bet accuracy", async () => {
    const { marketGroupPda } = await client.createMarketGroup({
      marketType: { accuracy: {} },
      category: { economy: {} },
      question: "SDK accuracy bet test?",
      oracleType: { pyth: {} },
      lockTimestamp: lockTs,
      resolveDeadline,
      outcomeLabels: [],
      oracleFeed,
      creatorUsdc: creatorUsdcAccount,
      usdcMint,
    });

    const { marketPda } = await client.createTierMarket({
      marketGroupPda,
      tier: { micro: {} },
      usdcMint,
    });

    const { poolPda, vaultPda } = await client.createPool({
      marketGroupPda,
      marketPda,
      poolIndex: 0,
      poolType: { accuracy: {} },
      usdcMint,
    });

    const { sig, positionPda } = await client.placeBetAccuracy({
      marketGroupPda,
      marketPda,
      poolPda,
      poolVault: vaultPda,
      userUsdc: creatorUsdcAccount,
      encryptedPayload: Buffer.from([42]),
    });
    expect(sig).toBeTruthy();

    const position = await client.fetchPosition(positionPda);
    expect(position.stake.toNumber()).toBe(1_000_000);
    expect(position.status).toEqual({ open: {} });
  });

  it("PDA derivation matches on-chain", async () => {
    const cyperMarket = getCyperMarketPda();
    const account = await client.fetchCyperMarket();
    expect(account).toBeTruthy();
    expect(cyperMarket.toBase58()).toBe(client.cyperMarketPda.toBase58());
  });
});
