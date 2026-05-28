import * as anchor from "@anchor-lang/core";
import { Program } from "@anchor-lang/core";
import { PublicKey, SystemProgram, Keypair } from "@solana/web3.js";
import { CypherProgram } from "../target/types/cypher_program";
import * as fs from "fs";
import * as os from "os";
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

    const protocolFeeBps = 50;   // 0.5%
    const lpFeeBps = 150;        // 1.5%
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

    console.log("CyperMarket initialized successfully:", cyperMarketPda.toBase58());
  });
});
