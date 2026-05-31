import { PublicKey } from "@solana/web3.js";

export const PROGRAM_ID = new PublicKey(
  "CYPHERKLYj1bZtWv7Xut6Snw13ab1DwdJia5ZSEeVeej"
);

export const TOKEN_PROGRAM_ID = new PublicKey(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
);

// Pool capacity limits (tied to circuit array sizes)
export const YESNO_POOL_CAP = 8;
export const ACCURACY_POOL_CAP = 4;

// Minimum stake for flat markets ($0.10 USDC)
export const MIN_STAKE = 100_000;

// Fixed tier bet sizes (USDC with 6 decimals)
export const MICRO_BET_SIZE = 1_000_000; // $1
export const STANDARD_BET_SIZE = 10_000_000; // $10
export const WHALE_BET_SIZE = 100_000_000; // $100

// Creator bond amount
export const CREATOR_BOND = 10_000_000; // $10 USDC

// Max encrypted payload size
export const MAX_PAYLOAD_SIZE = 256;

// Min lock offset (1 hour)
export const MIN_LOCK_OFFSET_SECS = 3600;
