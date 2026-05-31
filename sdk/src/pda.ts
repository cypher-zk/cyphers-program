import { PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import { PROGRAM_ID } from "./constants.js";

export function getCyperMarketPda(): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("cyper_market")],
    PROGRAM_ID
  )[0];
}

export function getMarketGroupPda(
  cyperMarket: PublicKey,
  marketCount: BN
): PublicKey {
  return PublicKey.findProgramAddressSync(
    [
      Buffer.from("market_group"),
      cyperMarket.toBuffer(),
      marketCount.toArrayLike(Buffer, "le", 8),
    ],
    PROGRAM_ID
  )[0];
}

export function getBondPda(marketGroup: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("bond"), marketGroup.toBuffer()],
    PROGRAM_ID
  )[0];
}

export function getBondVaultPda(marketGroup: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("bond_vault"), marketGroup.toBuffer()],
    PROGRAM_ID
  )[0];
}

export function getBondVaultAuthorityPda(bond: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("bond_authority"), bond.toBuffer()],
    PROGRAM_ID
  )[0];
}

/**
 * Market PDA. Tier byte: Micro=0, Standard=1, Whale=2.
 * For flat markets (YesNo/MultiOutcome), always use tierByte=0.
 */
export function getMarketPda(
  marketGroup: PublicKey,
  tierByte: number
): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("market"), marketGroup.toBuffer(), Buffer.from([tierByte])],
    PROGRAM_ID
  )[0];
}

export function getPoolPda(market: PublicKey, poolIndex: number): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("pool"), market.toBuffer(), Buffer.from([poolIndex])],
    PROGRAM_ID
  )[0];
}

export function getVaultPda(pool: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), pool.toBuffer()],
    PROGRAM_ID
  )[0];
}

export function getVaultAuthorityPda(pool: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("vault_authority"), pool.toBuffer()],
    PROGRAM_ID
  )[0];
}

export function getPositionPda(pool: PublicKey, user: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("position"), pool.toBuffer(), user.toBuffer()],
    PROGRAM_ID
  )[0];
}
