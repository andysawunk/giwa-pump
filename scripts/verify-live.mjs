#!/usr/bin/env node
/**
 * Read-only live verification for GIWA PUMP.
 * - Verifies the pinned Ammora SDK deployment catalog on GIWA Sepolia.
 * - Validates every UI fee preset with assertAmmoraV4Config and simulates
 *   Config registration with planCreateAmmoraV4Config (no transaction sent).
 * - Quotes a buy on a sample active curve and reads a graduated curve.
 * Override samples with ACTIVE_CURVE / GRADUATED_CURVE env vars.
 */
import {
  AmmoraV4ActivationType,
  AmmoraV4FeeSchedulerMode,
  AmmoraV4GraduatedCollectFeeMode,
  AmmoraV4LaunchCollectFeeMode,
  AmmoraV4LaunchCurveClient,
  AmmoraV4MigrationMode,
  assertAmmoraProtocolFeePolicyV1,
  assertAmmoraV4Config,
  getAmmoraProtocolFeePolicyV1,
  getAmmoraV4ConfigAtBlock,
  giwaSepoliaAutoRouteDeployment as deployment,
  giwaSepoliaAutoRouteDeploymentCatalog,
  planCreateAmmoraV4Config,
  previewAmmoraLaunchFeeDistribution,
  resolveAmmoraFinalizedHead,
  verifyAmmoraV4CoreAtBlock,
} from '@ammora-protocol/sdk';
import { createPublicClient, formatUnits, http } from 'viem';

const CHAIN_ID = 91342;
const RPC_URL = process.env.GIWA_RPC_URL || deployment.chain.rpcUrls[0];
const ACTIVE_CURVE = process.env.ACTIVE_CURVE || '0x4d79863460f853C57C6346b6c8bC94592E355986';
const GRADUATED_CURVE = process.env.GRADUATED_CURVE || '0xCc803Eb81b7Cf3a71dBF17d25E342e45F17be209';
const DUMMY_OPERATOR = '0x1111111111111111111111111111111111111111';

const catalog = giwaSepoliaAutoRouteDeploymentCatalog[CHAIN_ID];
if (!catalog) throw new Error(`No catalog entry for chain ${CHAIN_ID}`);
if (catalog.contracts.launch.factory !== deployment.contracts.launch.factory) {
  throw new Error('Catalog factory does not match typed deployment export');
}

const launch = deployment.contracts.launch;
const WETH = deployment.contracts.tokens.wrappedNative;
// Pace requests: the public GIWA RPC rate-limits bursts of eth_call.
let rpcQueue = Promise.resolve();
const pacedFetch = (input, init) => {
  const run = rpcQueue.then(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    return fetch(input, init);
  });
  rpcQueue = run.catch(() => undefined);
  return run;
};
const client = createPublicClient({ transport: http(RPC_URL, { fetchFn: pacedFetch, retryCount: 3, retryDelay: 1_500, timeout: 20_000 }) });

const Q64 = 1n << 64n;
const SEGMENTS = [{ lowerSqrtPrice: Q64, upperSqrtPrice: 2n * Q64, liquidity: 18446744073709551616000000000000000n }];
const PRESETS = [
  { id: 'giwa-pump-preferred', cliffFeeBps: 250, creatorShareOfNonProtocolBps: 2500, postMigrationFeeBps: 150 },
  { id: 'balanced', cliffFeeBps: 100, creatorShareOfNonProtocolBps: 3000, postMigrationFeeBps: 100 },
  { id: 'creator-first', cliffFeeBps: 125, creatorShareOfNonProtocolBps: 8000, postMigrationFeeBps: 100 },
  { id: 'low-fee', cliffFeeBps: 75, creatorShareOfNonProtocolBps: 3000, postMigrationFeeBps: 75 },
];

function buildConfig(operator, preset) {
  const zeroVesting = { allocationBps: 0, bpsPerPeriod: 0, numberOfPeriods: 0, periodFrequency: 0, cliffDuration: 0 };
  return {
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
    postMigrationLiquidity: 3689348814741910323200000000000000n,
    liquidityDistribution: {
      partner: operator,
      partnerUnlockedBps: 0,
      partnerPermanentLockedBps: 6250,
      creatorPermanentLockedBps: 3750,
      partnerVesting: zeroVesting,
      creatorVesting: zeroVesting,
    },
    lockedBaseVesting: { cliffUnlockAmount: 0n, amountPerPeriod: 0n, numberOfPeriods: 0, frequency: 0n, cliffDuration: 0n },
    postMigrationFeeNumberOfPeriods: 0,
    postMigrationFeePeriodFrequency: 0,
    postMigrationFeeReductionFactorBps: 0,
    postMigrationFeeSchedulerMode: AmmoraV4FeeSchedulerMode.Static,
    activationDelay: 0,
    activationType: AmmoraV4ActivationType.Timestamp,
  };
}

function splitBps(cliff, creatorShare) {
  const protocol = (cliff * 2000) / 10000;
  const nonProtocol = cliff - protocol;
  const creator = (nonProtocol * creatorShare) / 10000;
  return { total: cliff, protocol, creator, partner: nonProtocol - creator };
}

const chainId = await client.getChainId();
if (chainId !== CHAIN_ID) throw new Error(`RPC chain ${chainId} !== ${CHAIN_ID}`);
const block = await resolveAmmoraFinalizedHead([client], { kind: 'confirmations', confirmations: 12 });
const core = await verifyAmmoraV4CoreAtBlock(client, {
  configRegistry: launch.configRegistry,
  launchFactory: launch.factory,
  graduationAdapter: launch.graduationAdapter,
  feePolicy: launch.feePolicy,
}, block);
const policy = await getAmmoraProtocolFeePolicyV1(client, launch.feePolicy, block);
assertAmmoraProtocolFeePolicyV1(policy);
console.log(`deployment slot=${deployment.slot} chain=${chainId} finalizedBlock=${block} coreVerifiedBlock=${core.asOfBlock}`);
console.log(`factory=${launch.factory} registry=${launch.configRegistry} feePolicy=${launch.feePolicy}`);
console.log(`protocolTradingShareBps=${policy.protocolTradingFeeShareBps} treasury=${policy.protocolTreasury}`);

for (const preset of PRESETS) {
  const config = buildConfig(DUMMY_OPERATOR, preset);
  assertAmmoraV4Config(config, SEGMENTS);
  const plan = await planCreateAmmoraV4Config(client, launch.configRegistry, config, SEGMENTS, DUMMY_OPERATOR, DUMMY_OPERATOR);
  const split = splitBps(preset.cliffFeeBps, preset.creatorShareOfNonProtocolBps);
  console.log(`preset ${preset.id}: assert+simulate OK splitBps operator=${split.partner} creator=${split.creator} protocol=${split.protocol} total=${split.total} expectedConfigId=${plan.expectedConfigId} simulatedHash=${plan.simulatedConfigHash}`);
}

for (const [label, curve] of [['active', ACTIVE_CURVE], ['graduated', GRADUATED_CURVE]]) {
  const curveClient = new AmmoraV4LaunchCurveClient(client, curve, { launchFactory: launch.factory, feePolicy: launch.feePolicy });
  const state = await curveClient.getStateAtBlock(block);
  const progress = await curveClient.getMigrationProgressAtBlock(block);
  const config = await getAmmoraV4ConfigAtBlock(client, launch.configRegistry, state.configId, block);
  console.log(`${label} curve=${curve} status=${state.status} configId=${state.configId} enabled=${config.enabled} quoteReserve=${state.quoteReserve} threshold=${state.migrationQuoteThreshold} progressBps=${progress.progressBps} canonicalPool=${state.canonicalPool}`);
  if (state.status === 1) {
    const amountIn = 100_000_000_000_000n; // 0.0001 WETH
    const inspected = await curveClient.inspectExactInputAtBlock(amountIn, false, block);
    const distribution = previewAmmoraLaunchFeeDistribution(inspected.quote.fee, config.config.creatorShareOfNonProtocolBps, false);
    console.log(`buy quote: in=${formatUnits(amountIn, 18)} WETH outRaw=${inspected.quote.amountOut} feeRaw=${inspected.quote.fee} fill=${inspected.fill.kind} wouldLeaveTerminalDust=${inspected.wouldLeaveTerminalDust} feeSplitRaw operator=${distribution.partnerFee} creator=${distribution.creatorFee} protocol=${distribution.protocolFeeNet}`);
    try {
      const sell = await curveClient.inspectExactInputAtBlock(1000n * 10n ** BigInt(config.config.tokenDecimals), true, block);
      console.log(`sell quote: outRaw=${sell.quote.amountOut} feeRaw=${sell.quote.fee} fill=${sell.fill.kind}`);
    } catch (error) {
      console.log(`sell quote unavailable on this curve (expected when quote reserve is 0): ${error.shortMessage || error.message}`);
    }
  }
}
console.log('verify:live OK (read-only; no transaction sent)');
