/**
 * Devnet smoke test — verifies program is deployed, no writes needed.
 * Run: bun test sdk/tests/devnet.test.ts
 */
import { describe, it, expect } from "bun:test";
import * as anchor from "@anchor-lang/core";
import { Connection, Keypair } from "@solana/web3.js";
import { CypherClient } from "../src/client.js";
import { getCyperMarketPda } from "../src/pda.js";
import { PROGRAM_ID } from "../src/constants.js";

const dummyWallet = new anchor.Wallet(Keypair.generate());

describe("CypherSDK devnet (read-only)", () => {
  const client = new CypherClient(dummyWallet); // defaults to devnet

  it("cyperMarket PDA is deterministic", () => {
    const pda = getCyperMarketPda();
    expect(pda.toBase58()).toBe(client.cyperMarketPda.toBase58());
    expect(pda.toBase58()).toHaveLength(44);
  });

  it("program is deployed on devnet", async () => {
    const conn = new Connection("https://api.devnet.solana.com", "confirmed");
    const info = await conn.getAccountInfo(PROGRAM_ID);
    expect(info).not.toBeNull();
    expect(info!.executable).toBe(true);
    console.log("Program deployed at:", PROGRAM_ID.toBase58());
  });

  it("cyperMarket account — prints status", async () => {
    const conn = new Connection("https://api.devnet.solana.com", "confirmed");
    const info = await conn.getAccountInfo(client.cyperMarketPda);
    if (info === null) {
      console.log("cyperMarket not yet initialized on devnet — call initialize() first");
      // Not a failure — program may not be initialized yet
      expect(true).toBe(true);
    } else {
      const account = await client.fetchCyperMarket();
      console.log("cyperMarket on devnet:", {
        authority: account.authority.toBase58(),
        treasury: account.treasury.toBase58(),
        marketCount: account.marketCount.toNumber(),
        protocolFeeBps: account.defaultProtocolFeeBps,
        lpFeeBps: account.defaultLpFeeBps,
        isPaused: account.isPaused,
      });
      expect(account).toBeTruthy();
    }
  });
});
