import { PublicKey } from "@solana/web3.js";
import BN from "bn.js";

// ── Enums ────────────────────────────────────────────────────────────

export type MarketType = { yesNo: {} } | { multiOutcome: {} } | { accuracy: {} };

export type MarketCategory =
  | { crypto: {} }
  | { politics: {} }
  | { sports: {} }
  | { tech: {} }
  | { economy: {} }
  | { culture: {} }
  | { beyond: {} };

export type OracleType = { pyth: {} } | { creatorResolved: {} };

export type Tier = { micro: {} } | { standard: {} } | { whale: {} };

export type PoolType =
  | { yes: {} }
  | { no: {} }
  | { outcome: { "0": number } }
  | { accuracy: {} };

export type GroupStatus =
  | { open: {} }
  | { locked: {} }
  | { resolving: {} }
  | { settled: {} }
  | { voided: {} };

export type MarketStatus =
  | { open: {} }
  | { locked: {} }
  | { settling: {} }
  | { settled: {} }
  | { voided: {} };

export type PoolStatus =
  | { open: {} }
  | { locked: {} }
  | { settling: {} }
  | { settled: {} }
  | { voided: {} };

export type PositionStatus =
  | { open: {} }
  | { settled: {} }
  | { claimed: {} }
  | { voided: {} };

export type BondStatus = { locked: {} } | { returned: {} } | { slashed: {} };

export type ResolvedValue =
  | { yesNo: { "0": boolean } }
  | { outcome: { "0": number } }
  | { numeric: { "0": BN } };

// ── Account types (deserialized on-chain state) ──────────────────────

export interface CyperMarketAccount {
  bump: number;
  authority: PublicKey;
  treasury: PublicKey;
  defaultProtocolFeeBps: number;
  defaultLpFeeBps: number;
  accuracyPlatformFeeBps: number;
  marketCount: BN;
  isPaused: boolean;
}

export interface MarketGroupAccount {
  bump: number;
  groupIndex: BN;
  creator: PublicKey;
  marketType: MarketType;
  category: MarketCategory;
  question: string;
  oracleType: OracleType;
  oracleFeed: PublicKey;
  lockTimestamp: BN;
  resolveDeadline: BN;
  creatorBond: BN;
  bondStatus: BondStatus;
  singleMarket: PublicKey | null;
  marketTier1: PublicKey | null;
  marketTier2: PublicKey | null;
  marketTier3: PublicKey | null;
  resolvedValue: ResolvedValue | null;
  resolvedAt: BN | null;
  disputeDeadline: BN | null;
  outcomeLabels: number[][];
  status: GroupStatus;
  createdAt: BN;
}

export interface MarketAccount {
  bump: number;
  group: PublicKey;
  marketType: MarketType;
  tier: Tier;
  betSize: BN;
  tokenMint: PublicKey;
  lpFeeBps: number;
  protocolFeeBps: number;
  pools: PublicKey[];
  totalParticipants: number;
  totalVolume: BN;
  status: MarketStatus;
  createdAt: BN;
  settledAt: BN | null;
}

export interface PoolAccount {
  bump: number;
  market: PublicKey;
  poolIndex: number;
  poolType: PoolType;
  vault: PublicKey;
  participantCount: number;
  totalStaked: BN;
  status: PoolStatus;
}

export interface PositionAccount {
  bump: number;
  pool: PublicKey;
  market: PublicKey;
  group: PublicKey;
  user: PublicKey;
  encryptedPayload: number[];
  stake: BN;
  placedAt: BN;
  payout: BN;
  status: PositionStatus;
}

export interface BondAccount {
  bump: number;
  group: PublicKey;
  creator: PublicKey;
  amount: BN;
  vault: PublicKey;
  status: BondStatus;
}
