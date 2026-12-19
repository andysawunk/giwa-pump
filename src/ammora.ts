import {
  AmmoraV4ActivationType,
  AmmoraV4FeeSchedulerMode,
  AmmoraV4GraduatedCollectFeeMode,
  AmmoraV4LaunchCollectFeeMode,
  AmmoraV4MigrationMode,
  assertAmmoraV4Config,
  giwaSepoliaAutoRouteDeployment,
  giwaSepoliaAutoRouteDeploymentCatalog,
  type AmmoraV4Config,
  type AmmoraV4Segment,
} from '@ammora-protocol/sdk';
import { defineChain, type Address } from 'viem';

export const GIWA_CHAIN_ID = 91342;
export const PREFERRED_OPERATOR_FEE_PERCENT = 1.5;

const catalogDeployment = giwaSepoliaAutoRouteDeploymentCatalog[GIWA_CHAIN_ID];
if (!catalogDeployment) {
  throw new Error(`Ammora SDK deployment catalog has no entry for chain ${GIWA_CHAIN_ID}`);
}

/**
 * The app uses the pinned SDK catalog entry for GIWA Sepolia. The typed
 * auto-route deployment export is cross-checked against that catalog entry so
 * a future SDK change cannot silently point the UI at different contracts.
 */
export const deployment = giwaSepoliaAutoRouteDeployment;
if (
  catalogDeployment.chain.id !== GIWA_CHAIN_ID ||
  catalogDeployment.contracts.launch.factory !== deployment.contracts.launch.factory ||
  catalogDeployment.contracts.launch.configRegistry !== deployment.contracts.launch.configRegistry ||
  catalogDeployment.contracts.launch.feePolicy !== deployment.contracts.launch.feePolicy
) {
  throw new Error('Pinned Ammora catalog entry does not match the GIWA auto-route deployment export');
}

export const RPC_URL = import.meta.env.VITE_GIWA_RPC_URL || deployment.chain.rpcUrls[0];
export const EXPLORER_URL = deployment.chain.blockExplorerUrl;
export const WETH = deployment.contracts.tokens.wrappedNative as Address;
export const REGISTRY = deployment.contracts.launch.configRegistry as Address;
export const FACTORY = deployment.contracts.launch.factory as Address;
export const FEE_POLICY = deployment.contracts.launch.feePolicy as Address;
export const GRADUATION_ADAPTER = deployment.contracts.launch.graduationAdapter as Address;

export const giwaSepolia = defineChain({
  id: GIWA_CHAIN_ID,
  name: deployment.chain.name,
  nativeCurrency: deployment.chain.nativeCurrency,
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: 'GIWA Sepolia Explorer', url: EXPLORER_URL } },
  testnet: true,
});

export interface FeePreset {
  id: string;
  label: string;
  description: string;
  /** Total bonding-curve trading fee, in basis points of trade notional. */
  cliffFeeBps: number;
  /** Creator share of the non-protocol portion, in basis points. */
  creatorShareOfNonProtocolBps: number;
  /** Total post-graduation pool fee, in basis points. */
  postMigrationFeeBps: number;
  preferred?: boolean;
}

/**
 * Ammora AMMORA_FEE_V1 fixes the protocol share at 20% of the total trading
 * fee. The remaining 80% is split by creatorShareOfNonProtocolBps.
 *
 * Preferred operator fee = 1.50% of notional:
 *   total fee 2.50% × 80% non-protocol × 75% Partner share = 1.50%.
 * That is cliffFeeBps=250 and creatorShareOfNonProtocolBps=2500.
 * Every preset below is checked with assertAmmoraV4Config before it can be
 * selected, and registration is additionally simulated on-chain in preview.
 */
export const FEE_PRESETS: readonly FeePreset[] = [
  {
    id: 'giwa-pump-preferred',
    label: 'GIWA PUMP preferred · operator 1.50%',
    description: 'Total curve fee 2.50%: operator/Partner 1.50%, Creator 0.50%, protocol 0.50%. Post-graduation fee 1.50%.',
    cliffFeeBps: 250,
    creatorShareOfNonProtocolBps: 2500,
    postMigrationFeeBps: 150,
    preferred: true,
  },
  {
    id: 'balanced',
    label: 'Balanced · operator 0.56%',
    description: 'Total curve fee 1.00%: operator/Partner 0.56%, Creator 0.24%, protocol 0.20%. Post-graduation fee 1.00%.',
    cliffFeeBps: 100,
    creatorShareOfNonProtocolBps: 3000,
    postMigrationFeeBps: 100,
  },
  {
    id: 'creator-first',
    label: 'Creator-first · operator 0.20%',
    description: 'Total curve fee 1.25%: operator/Partner 0.20%, Creator 0.80%, protocol 0.25%. Post-graduation fee 1.00%.',
    cliffFeeBps: 125,
    creatorShareOfNonProtocolBps: 8000,
    postMigrationFeeBps: 100,
  },
  {
    id: 'low-fee',
    label: 'Low fee · operator 0.42%',
    description: 'Total curve fee 0.75%: operator/Partner 0.42%, Creator 0.18%, protocol 0.15%. Post-graduation fee 0.75%.',
    cliffFeeBps: 75,
    creatorShareOfNonProtocolBps: 3000,
    postMigrationFeeBps: 75,
  },
] as const;

export function feeSplitBps(cliffFeeBps: number, creatorShareOfNonProtocolBps: number) {
  const protocolBps = (cliffFeeBps * 2000) / 10_000;
  const nonProtocolBps = cliffFeeBps - protocolBps;
  const creatorBps = (nonProtocolBps * creatorShareOfNonProtocolBps) / 10_000;
  const partnerBps = nonProtocolBps - creatorBps;
  return { totalBps: cliffFeeBps, protocolBps, creatorBps, partnerBps };
}

const Q64 = 1n << 64n;

/**
 * Bonding-curve segment for the GIWA PUMP template. These economics mirror a
 * live enabled GIWA Config template (2,000,000 supply at 9 decimals,
 * 0.0005 WETH graduation quote threshold, concentrated migration), with the
 * operator wallet substituted as Partner/leftover/LP recipient and the fee
 * preset applied. Registration preview simulates the exact Config on-chain.
 */
export const GIWA_PUMP_SEGMENTS: readonly AmmoraV4Segment[] = [
  {
    lowerSqrtPrice: Q64,
    upperSqrtPrice: 2n * Q64,
    liquidity: 18_446_744_073_709_551_616_000_000_000_000_000n,
  },
];

export function buildGiwaPumpConfig(operator: Address, preset: FeePreset): AmmoraV4Config {
  const zeroVesting = {
    allocationBps: 0,
    bpsPerPeriod: 0,
    numberOfPeriods: 0,
    periodFrequency: 0,
    cliffDuration: 0,
  };
  const config: AmmoraV4Config = {
    quoteToken: WETH,
    partnerRecipient: operator,
    poolCreationFee: 0n,
    totalSupply: 2_000_000_000_000_000n,
    tokenDecimals: 9,
    startSqrtPrice: Q64,
    cliffFeeBps: preset.cliffFeeBps,
    creatorShareOfNonProtocolBps: preset.creatorShareOfNonProtocolBps,
    feeNumberOfPeriods: 0,
    feePeriodFrequency: 0,
    feeReductionFactorBps: 0,
    feeSchedulerMode: AmmoraV4FeeSchedulerMode.Static,
    rateLimiterEnabled: false,
    rateLimiterFeeIncrementBps: 0,
    rateLimiterDuration: 0,
    rateLimiterReferenceAmount: 0n,
    dynamicFeeEnabled: false,
    maxVolatilityAccumulator: 0,
    variableFeeControl: 0,
    dynamicFeeBinStepBps: 0,
    dynamicFeeFilterPeriod: 0,
    dynamicFeeDecayPeriod: 0,
    dynamicFeeReductionFactorBps: 0,
    dynamicFeeBinStepQ64: 0n,
    collectFeeMode: AmmoraV4LaunchCollectFeeMode.QuoteToken,
    enableFirstSwapWithMinFee: false,
    migrationQuoteThreshold: 500_000_000_000_000n,
    migrationBaseThreshold: 0n,
    leftoverReceiver: operator,
    migrationQuoteFeeBps: 0,
    creatorMigrationFeeShareBps: 0,
    postMigrationFeeBps: preset.postMigrationFeeBps,
    postMigrationCompoundingFeeBps: 0,
    postMigrationCollectFeeMode: AmmoraV4GraduatedCollectFeeMode.BothTokens,
    migrationMode: AmmoraV4MigrationMode.Concentrated,
    postMigrationSqrtMinPrice: Q64,
    postMigrationSqrtMaxPrice: 4n * Q64,
    postMigrationLiquidity: 3_689_348_814_741_910_323_200_000_000_000_000n,
    liquidityDistribution: {
      partner: operator,
      partnerUnlockedBps: 0,
      partnerPermanentLockedBps: 6250,
      creatorPermanentLockedBps: 3750,
      partnerVesting: zeroVesting,
      creatorVesting: zeroVesting,
    },
    lockedBaseVesting: {
      cliffUnlockAmount: 0n,
      amountPerPeriod: 0n,
      numberOfPeriods: 0,
      frequency: 0n,
      cliffDuration: 0n,
    },
    postMigrationFeeNumberOfPeriods: 0,
    postMigrationFeePeriodFrequency: 0,
    postMigrationFeeReductionFactorBps: 0,
    postMigrationFeeSchedulerMode: AmmoraV4FeeSchedulerMode.Static,
    activationDelay: 0,
    activationType: AmmoraV4ActivationType.Timestamp,
  };
  assertAmmoraV4Config(config, GIWA_PUMP_SEGMENTS);
  return config;
}

/** Local SDK validation for every preset shown in the UI. */
export function validateFeePresets(): Map<string, string | null> {
  const dummyOperator = '0x1111111111111111111111111111111111111111' as Address;
  const results = new Map<string, string | null>();
  for (const preset of FEE_PRESETS) {
    try {
      buildGiwaPumpConfig(dummyOperator, preset);
      results.set(preset.id, null);
    } catch (error) {
      results.set(preset.id, error instanceof Error ? error.message : String(error));
    }
  }
  return results;
}
