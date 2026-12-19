import './style.css';
import {
  AmmoraV4LaunchCurveClient,
  assertAmmoraProtocolFeePolicyV1,
  buildCreateAmmoraV4Launch,
  getAmmoraProtocolFeePolicyV1,
  getAmmoraV4ConfigAtBlock,
  getAmmoraV4PredictedLaunchAtBlock,
  parseAmmoraV4ConfigCreatedReceipt,
  parseAmmoraV4LaunchCreatedReceipt,
  parseAmmoraV4MigratedReceipt,
  parseAmmoraV4SwapReceipt,
  planCreateAmmoraV4Config,
  previewAmmoraLaunchFeeDistribution,
  previewAmmoraLiquidityMigrationFee,
  previewAmmoraPoolCreationFeeDistribution,
  resolveAmmoraFinalizedHead,
  verifyAmmoraV4CoreAtBlock,
  type AmmoraTransaction,
  type AmmoraV4ConfigSnapshot,
  type AmmoraV4LaunchCurveState,
} from '@ammora-protocol/sdk';
import {
  createPublicClient,
  createWalletClient,
  custom,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  formatUnits,
  getAddress,
  http,
  isAddress,
  parseAbi,
  parseUnits,
  zeroAddress,
  type Address,
  type EIP1193Provider,
  type Hash,
  type TransactionReceipt,
} from 'viem';
import {
  EXPLORER_URL,
  FACTORY,
  FEE_POLICY,
  FEE_PRESETS,
  GIWA_CHAIN_ID,
  GIWA_PUMP_SEGMENTS,
  GRADUATION_ADAPTER,
  PREFERRED_OPERATOR_FEE_PERCENT,
  REGISTRY,
  RPC_URL,
  WETH,
  buildGiwaPumpConfig,
  deployment,
  feeSplitBps,
  giwaSepolia,
  validateFeePresets,
  type FeePreset,
} from './ammora';

const SAMPLE_ACTIVE_CURVE = '0x4d79863460f853C57C6346b6c8bC94592E355986' as Address;
const SAMPLE_GRADUATED_CURVE = '0xCc803Eb81b7Cf3a71dBF17d25E342e45F17be209' as Address;
const WETH_ABI = parseAbi(['function deposit() payable', 'function withdraw(uint256 amount)']);

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}

// The public GIWA RPC rate-limits bursts of eth_call (the SDK reads curve
// state with many parallel calls), so pace HTTP requests through a queue.
let rpcQueue: Promise<unknown> = Promise.resolve();
const pacedFetch: typeof fetch = (input, init) => {
  const run = rpcQueue.then(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    return fetch(input, init);
  });
  rpcQueue = run.catch(() => undefined);
  return run;
};

const publicClient = createPublicClient({
  chain: giwaSepolia,
  transport: http(RPC_URL, { fetchFn: pacedFetch, retryCount: 3, retryDelay: 1_500, timeout: 20_000 }),
});

interface MarketState {
  curve: Address;
  client: AmmoraV4LaunchCurveClient;
  state: AmmoraV4LaunchCurveState;
  config: AmmoraV4ConfigSnapshot;
  baseSymbol: string;
  baseDecimals: number;
  quoteSymbol: string;
  quoteDecimals: number;
  progressBps: number;
}

let account: Address | null = null;
let selectedPreset: FeePreset = FEE_PRESETS.find((preset) => preset.preferred) ?? FEE_PRESETS[0];
let activeConfig: AmmoraV4ConfigSnapshot | null = null;
let market: MarketState | null = null;
let metadataEdited = false;

const $ = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id}`);
  return element as T;
};

const els = {
  connectWallet: $<HTMLButtonElement>('connectWallet'),
  walletStatus: $('walletStatus'),
  balances: $('balances'),
  verifyDeployment: $<HTMLButtonElement>('verifyDeployment'),
  deploymentStatus: $('deploymentStatus'),
  deploymentDetails: $<HTMLDListElement>('deploymentDetails'),
  feePresets: $('feePresets'),
  previewConfig: $<HTMLButtonElement>('previewConfig'),
  configPreview: $('configPreview'),
  configIdInput: $<HTMLInputElement>('configIdInput'),
  loadConfig: $<HTMLButtonElement>('loadConfig'),
  configStatus: $('configStatus'),
  configDetails: $<HTMLDListElement>('configDetails'),
  tokenName: $<HTMLInputElement>('tokenName'),
  tokenSymbol: $<HTMLInputElement>('tokenSymbol'),
  metadataUri: $<HTMLInputElement>('metadataUri'),
  previewLaunch: $<HTMLButtonElement>('previewLaunch'),
  launchPreview: $('launchPreview'),
  curveInput: $<HTMLInputElement>('curveInput'),
  loadMarket: $<HTMLButtonElement>('loadMarket'),
  loadSampleActive: $<HTMLButtonElement>('loadSampleActive'),
  loadSampleGraduated: $<HTMLButtonElement>('loadSampleGraduated'),
  marketStatus: $('marketStatus'),
  graduationView: $('graduationView'),
  marketDetails: $<HTMLDListElement>('marketDetails'),
  tradeSide: $<HTMLSelectElement>('tradeSide'),
  tradeAmount: $<HTMLInputElement>('tradeAmount'),
  slippageBps: $<HTMLInputElement>('slippageBps'),
  quoteTrade: $<HTMLButtonElement>('quoteTrade'),
  tradePreview: $('tradePreview'),
  previewMigrate: $<HTMLButtonElement>('previewMigrate'),
  migratePreview: $('migratePreview'),
  activityLog: $<HTMLOListElement>('activityLog'),
};

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const withShort = error as Error & { shortMessage?: string };
    return (withShort.shortMessage || error.message).slice(0, 900);
  }
  return String(error).slice(0, 900);
}

function logActivity(message: string, txHash?: Hash) {
  const item = document.createElement('li');
  item.textContent = `${new Date().toLocaleTimeString()} · ${message}`;
  if (txHash) {
    item.append(' ');
    const link = document.createElement('a');
    link.href = `${EXPLORER_URL}/tx/${txHash}`;
    link.target = '_blank';
    link.rel = 'noreferrer';
    link.textContent = 'View transaction';
    item.append(link);
  }
  els.activityLog.prepend(item);
}

function setStatus(element: HTMLElement, message: string, kind: '' | 'ok' | 'error' | 'warn' = '') {
  element.className = `status ${kind}`.trim();
  element.textContent = message;
}

function addressLink(address: Address): HTMLAnchorElement {
  const link = document.createElement('a');
  link.href = `${EXPLORER_URL}/address/${address}`;
  link.target = '_blank';
  link.rel = 'noreferrer';
  link.textContent = address;
  return link;
}

function setDetails(element: HTMLDListElement, entries: Array<[string, string | Node]>) {
  element.replaceChildren();
  for (const [label, value] of entries) {
    const wrapper = document.createElement('div');
    const term = document.createElement('dt');
    term.textContent = label;
    const description = document.createElement('dd');
    if (typeof value === 'string') description.textContent = value;
    else description.append(value);
    wrapper.append(term, description);
    element.append(wrapper);
  }
}

function shortAddress(address: Address): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function bpsToPercent(bps: number): string {
  return `${(bps / 100).toFixed(2)}%`;
}

function formatTokenAmount(raw: bigint, decimals: number, symbol: string): string {
  return `${formatUnits(raw, decimals)} ${symbol} (${raw.toString()} raw)`;
}

async function finalizedBlock(): Promise<bigint> {
  return resolveAmmoraFinalizedHead([publicClient], { kind: 'confirmations', confirmations: 12 });
}

async function withBusy<T>(button: HTMLButtonElement, label: string, action: () => Promise<T>): Promise<T | undefined> {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = label;
  try {
    return await action();
  } catch (error) {
    logActivity(`Error: ${errorMessage(error)}`);
    throw error;
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

function walletClient() {
  if (!window.ethereum) throw new Error('No injected EVM wallet found. Install MetaMask, OKX Wallet, Rabby, or another EIP-1193 wallet.');
  return createWalletClient({ chain: giwaSepolia, transport: custom(window.ethereum) });
}

async function requireAccount(): Promise<Address> {
  if (!account) throw new Error('Connect your wallet first.');
  const chainId = await walletClient().getChainId();
  if (chainId !== GIWA_CHAIN_ID) {
    throw new Error(`Wallet is on chain ${chainId}; switch to GIWA Sepolia (${GIWA_CHAIN_ID}) before signing.`);
  }
  return account;
}

async function refreshBalances() {
  if (!account) {
    els.balances.replaceChildren();
    return;
  }
  try {
    const [native, weth] = await Promise.all([
      publicClient.getBalance({ address: account }),
      publicClient.readContract({ address: WETH, abi: erc20Abi, functionName: 'balanceOf', args: [account] }),
    ]);
    els.balances.replaceChildren();
    for (const text of [`Native ETH: ${formatEther(native)}`, `WETH: ${formatUnits(weth, 18)}`]) {
      const line = document.createElement('div');
      line.textContent = text;
      els.balances.append(line);
    }
  } catch (error) {
    els.balances.textContent = `Balance read failed: ${errorMessage(error)}`;
  }
}

async function connectWallet() {
  const client = walletClient();
  const addresses = await client.requestAddresses();
  if (!addresses[0]) throw new Error('Wallet returned no account.');
  account = getAddress(addresses[0]);
  try {
    await client.switchChain({ id: GIWA_CHAIN_ID });
  } catch {
    await client.addChain({ chain: giwaSepolia });
    await client.switchChain({ id: GIWA_CHAIN_ID });
  }
  const chainId = await client.getChainId();
  els.connectWallet.textContent = `Connected ${shortAddress(account)}`;
  els.walletStatus.textContent = chainId === GIWA_CHAIN_ID
    ? `Connected ${account} on GIWA Sepolia.`
    : `Connected ${account}, but wallet chain is ${chainId}; switch to ${GIWA_CHAIN_ID}.`;
  logActivity(`Wallet connected: ${account}`);
  await refreshBalances();
  if (market) await loadMarket(market.curve);
}

async function verifyDeployment() {
  setStatus(els.deploymentStatus, 'Verifying chain, finalized head, core bindings, and fee policy…');
  const chainId = await publicClient.getChainId();
  if (chainId !== GIWA_CHAIN_ID) throw new Error(`RPC returned chain ${chainId}, expected ${GIWA_CHAIN_ID}.`);
  const block = await finalizedBlock();
  const [core, policy] = await Promise.all([
    verifyAmmoraV4CoreAtBlock(publicClient, {
      configRegistry: REGISTRY,
      launchFactory: FACTORY,
      graduationAdapter: GRADUATION_ADAPTER,
      feePolicy: FEE_POLICY,
    }, block),
    getAmmoraProtocolFeePolicyV1(publicClient, FEE_POLICY, block),
  ]);
  assertAmmoraProtocolFeePolicyV1(policy);
  setStatus(els.deploymentStatus, `Verified live at finalized block ${block.toString()}. Core bindings and AMMORA_FEE_V1 policy match the pinned SDK catalog.`, 'ok');
  setDetails(els.deploymentDetails, [
    ['Catalog slot', deployment.slot],
    ['Chain', `${deployment.chain.name} (${GIWA_CHAIN_ID})`],
    ['RPC', RPC_URL],
    ['Config Registry', addressLink(REGISTRY)],
    ['Launch Factory', addressLink(FACTORY)],
    ['Fee Policy', addressLink(FEE_POLICY)],
    ['Graduation Adapter', addressLink(GRADUATION_ADAPTER)],
    ['WETH', addressLink(WETH)],
    ['Protocol trading share', `${bpsToPercent(policy.protocolTradingFeeShareBps)} of total fee`],
    ['Protocol treasury', addressLink(policy.protocolTreasury)],
    ['Verified block', core.asOfBlock.toString()],
  ]);
  logActivity(`Deployment verified at block ${block.toString()}.`);
}

function renderFeePresets() {
  const validation = validateFeePresets();
  els.feePresets.replaceChildren();
  for (const preset of FEE_PRESETS) {
    const split = feeSplitBps(preset.cliffFeeBps, preset.creatorShareOfNonProtocolBps);
    const invalidReason = validation.get(preset.id);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'preset';
    button.setAttribute('role', 'radio');
    button.setAttribute('aria-checked', String(preset.id === selectedPreset.id));
    button.disabled = Boolean(invalidReason);
    const title = document.createElement('strong');
    title.textContent = preset.label;
    const body = document.createElement('span');
    body.textContent = invalidReason
      ? `Unsupported by SDK validation: ${invalidReason}`
      : `${preset.description} Split check: operator ${bpsToPercent(split.partnerBps)}, Creator ${bpsToPercent(split.creatorBps)}, protocol ${bpsToPercent(split.protocolBps)}.`;
    button.append(title, body);
    button.addEventListener('click', () => {
      selectedPreset = preset;
      localStorage.setItem('giwa-pump-preset', preset.id);
      els.configPreview.replaceChildren();
      renderFeePresets();
      logActivity(`Fee preset selected: ${preset.label}. Registration preview cleared.`);
    });
    els.feePresets.append(button);
  }
}

interface PlanOptions {
  disabledReason?: string;
  simulateBeforeSend?: boolean;
}

async function gasLine(tx: AmmoraTransaction, from: Address): Promise<string> {
  try {
    const [gas, gasPrice] = await Promise.all([
      publicClient.estimateGas({ account: from, to: tx.to, data: tx.data, value: tx.value ?? 0n }),
      publicClient.getGasPrice(),
    ]);
    return `Estimated gas: ${gas.toString()} units × ${formatUnits(gasPrice, 9)} gwei ≈ ${formatEther(gas * gasPrice)} ETH (wallet may adjust).`;
  } catch (error) {
    return `Gas estimate unavailable before approval/funding or simulation: ${errorMessage(error)}`;
  }
}

function renderPlan(
  container: HTMLElement,
  title: string,
  lines: string[],
  tx: AmmoraTransaction,
  sendLabel: string,
  onSend: () => Promise<void>,
  options: PlanOptions = {},
) {
  const card = document.createElement('div');
  card.className = 'plan';
  const heading = document.createElement('h4');
  heading.textContent = title;
  const list = document.createElement('ul');
  for (const line of lines) {
    const item = document.createElement('li');
    item.textContent = line;
    list.append(item);
  }
  const txList = document.createElement('ul');
  for (const line of [
    `To: ${tx.to}`,
    `Value: ${formatEther(tx.value ?? 0n)} ETH (${(tx.value ?? 0n).toString()} wei)`,
    `Calldata selector: ${tx.data.slice(0, 10)} · ${(tx.data.length - 2) / 2} bytes`,
  ]) {
    const item = document.createElement('li');
    item.textContent = line;
    txList.append(item);
  }
  const confirmLabel = document.createElement('label');
  confirmLabel.className = 'confirm-row';
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  const confirmText = document.createElement('span');
  confirmText.textContent = 'I reviewed this exact preview, fees, recipient, and transaction target. Request my wallet signature.';
  confirmLabel.append(checkbox, confirmText);
  const sendButton = document.createElement('button');
  sendButton.type = 'button';
  sendButton.className = 'primary';
  sendButton.textContent = sendLabel;
  sendButton.disabled = true;
  if (options.disabledReason) {
    const warning = document.createElement('p');
    warning.className = 'status warn';
    warning.textContent = options.disabledReason;
    card.append(heading, list, txList, warning);
    container.append(card);
    return;
  }
  checkbox.addEventListener('change', () => {
    sendButton.disabled = !checkbox.checked;
  });
  sendButton.addEventListener('click', async () => {
    checkbox.disabled = true;
    await withBusy(sendButton, 'Waiting for wallet / receipt…', async () => {
      const from = await requireAccount();
      if (options.simulateBeforeSend !== false) {
        await publicClient.call({ account: from, to: tx.to, data: tx.data, value: tx.value ?? 0n });
        logActivity(`Simulation passed for: ${title}`);
      }
      await onSend();
    }).catch((error) => {
      checkbox.disabled = false;
      sendButton.disabled = !checkbox.checked;
      const warning = document.createElement('p');
      warning.className = 'status error';
      warning.textContent = errorMessage(error);
      card.append(warning);
    });
  });
  card.append(heading, list, txList, confirmLabel, sendButton);
  container.append(card);
}

async function sendTx(tx: AmmoraTransaction): Promise<{ hash: Hash; receipt: TransactionReceipt }> {
  const from = await requireAccount();
  const hash = await walletClient().sendTransaction({
    account: from,
    chain: giwaSepolia,
    to: tx.to,
    data: tx.data,
    value: tx.value ?? 0n,
  });
  logActivity('Transaction submitted; waiting for receipt.', hash);
  const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 180_000 });
  if (receipt.status !== 'success') throw new Error(`Transaction reverted: ${hash}`);
  logActivity(`Transaction confirmed in block ${receipt.blockNumber.toString()}.`, hash);
  await refreshBalances();
  return { hash, receipt };
}

function describeConfig(snapshot: AmmoraV4ConfigSnapshot): Array<[string, string | Node]> {
  const config = snapshot.config;
  const split = feeSplitBps(config.cliffFeeBps, config.creatorShareOfNonProtocolBps);
  return [
    ['Config ID', snapshot.configId.toString()],
    ['Enabled', snapshot.enabled ? 'Yes' : 'No'],
    ['Config owner', addressLink(snapshot.identity.owner)],
    ['Partner / operator recipient', addressLink(config.partnerRecipient)],
    ['Quote token', addressLink(config.quoteToken)],
    ['Total supply', `${formatUnits(config.totalSupply, config.tokenDecimals)} tokens (${config.tokenDecimals} decimals)`],
    ['Curve fee', `${bpsToPercent(config.cliffFeeBps)} total · operator ${bpsToPercent(split.partnerBps)} · Creator ${bpsToPercent(split.creatorBps)} · protocol ${bpsToPercent(split.protocolBps)}`],
    ['Post-graduation fee', bpsToPercent(config.postMigrationFeeBps)],
    ['Creation fee', `${formatEther(config.poolCreationFee)} ETH`],
    ['Graduation quote threshold', `${config.migrationQuoteThreshold.toString()} raw quote units`],
    ['Config hash', snapshot.configHash],
    ['Snapshot block', snapshot.asOfBlock.toString()],
  ];
}

async function loadConfigById(configId: bigint) {
  const block = await finalizedBlock();
  const snapshot = await getAmmoraV4ConfigAtBlock(publicClient, REGISTRY, configId, block);
  if (snapshot.feePolicy.toLowerCase() !== FEE_POLICY.toLowerCase()) {
    throw new Error(`Config fee policy ${snapshot.feePolicy} does not match pinned deployment ${FEE_POLICY}.`);
  }
  activeConfig = snapshot;
  els.configIdInput.value = configId.toString();
  localStorage.setItem('giwa-pump-config-id', configId.toString());
  setStatus(
    els.configStatus,
    snapshot.enabled
      ? `Active Config ${configId.toString()} loaded and verified at block ${block.toString()}.`
      : `Config ${configId.toString()} is disabled; token creation is blocked in this UI.`,
    snapshot.enabled ? 'ok' : 'warn',
  );
  setDetails(els.configDetails, describeConfig(snapshot));
  els.launchPreview.replaceChildren();
  logActivity(`Config ${configId.toString()} loaded.`);
  return snapshot;
}

async function previewConfigRegistration() {
  const operator = await requireAccount();
  const config = buildGiwaPumpConfig(operator, selectedPreset);
  const plan = await planCreateAmmoraV4Config(publicClient, REGISTRY, config, GIWA_PUMP_SEGMENTS, operator, operator);
  const split = feeSplitBps(selectedPreset.cliffFeeBps, selectedPreset.creatorShareOfNonProtocolBps);
  const gas = await gasLine(plan.transaction, operator);
  els.configPreview.replaceChildren();
  renderPlan(els.configPreview, 'Preview: register GIWA PUMP Config', [
    `Preset: ${selectedPreset.label}`,
    `Preferred operator fee check: ${PREFERRED_OPERATOR_FEE_PERCENT.toFixed(2)}% target; selected operator share ${bpsToPercent(split.partnerBps)} of notional.`,
    `Fee split: operator ${bpsToPercent(split.partnerBps)}, Creator ${bpsToPercent(split.creatorBps)}, protocol ${bpsToPercent(split.protocolBps)}; total ${bpsToPercent(split.totalBps)}.`,
    `Post-graduation pool fee: ${bpsToPercent(selectedPreset.postMigrationFeeBps)} total.`,
    'Supply: 2,000,000 tokens, 9 decimals. Quote: WETH. Graduation quote threshold: 0.0005 WETH.',
    'LP distribution: 62.5% operator permanently locked, 37.5% Creator permanently locked.',
    `Operator / Partner / leftover recipient: ${operator}`,
    `Simulated Config ID: ${plan.simulatedConfigId.toString()} (expected ${plan.expectedConfigId.toString()}; final ID comes from receipt).`,
    `Simulated Config hash: ${plan.simulatedConfigHash}`,
    `Simulation block: ${plan.asOfBlock.toString()}. Registering again creates a separate Config; it does not edit an existing one.`,
    gas,
  ], plan.transaction, 'Confirm & sign Config registration', async () => {
    const { receipt } = await sendTx(plan.transaction);
    const parsed = parseAmmoraV4ConfigCreatedReceipt(receipt, REGISTRY);
    logActivity(`Config registered: ID ${parsed.configId.toString()}, hash ${parsed.configHash}.`);
    await loadConfigById(parsed.configId);
    els.configPreview.replaceChildren();
  });
}

function updateMetadataUri() {
  if (metadataEdited) return;
  const metadata = { name: els.tokenName.value.trim(), symbol: els.tokenSymbol.value.trim() };
  els.metadataUri.value = `data:application/json,${encodeURIComponent(JSON.stringify(metadata))}`;
}

async function previewLaunch() {
  const creator = await requireAccount();
  if (!activeConfig) throw new Error('Register or load an active Config first.');
  if (!activeConfig.enabled) throw new Error('Active Config is disabled.');
  const name = els.tokenName.value.trim();
  const symbol = els.tokenSymbol.value.trim();
  const metadataURI = els.metadataUri.value.trim();
  if (!name || !symbol || !metadataURI) throw new Error('Token name, symbol, and metadata URI are required.');
  if (!/^[A-Za-z0-9_-]{1,16}$/.test(symbol)) throw new Error('Symbol must be 1–16 letters, numbers, underscores, or hyphens.');
  const config = activeConfig.config;
  const built = buildCreateAmmoraV4Launch({
    name,
    symbol,
    metadataURI,
    creatorMetadataURI: metadataURI,
    tokenDecimals: config.tokenDecimals,
  }, activeConfig.configId, config.poolCreationFee);
  const tx: AmmoraTransaction = { to: FACTORY, data: built.data, value: built.value };
  const block = await finalizedBlock();
  const [predicted, gas] = await Promise.all([
    getAmmoraV4PredictedLaunchAtBlock(publicClient, FACTORY, creator, activeConfig.configId, metadataURI, block),
    gasLine(tx, creator),
  ]);
  await publicClient.call({ account: creator, to: tx.to, data: tx.data, value: tx.value ?? 0n });
  const creationSplit = previewAmmoraPoolCreationFeeDistribution(config.poolCreationFee);
  const split = feeSplitBps(config.cliffFeeBps, config.creatorShareOfNonProtocolBps);
  els.launchPreview.replaceChildren();
  renderPlan(els.launchPreview, 'Preview: create token & bonding curve', [
    `Config ID: ${activeConfig.configId.toString()} · Creator: ${creator}`,
    `Token: ${name} (${symbol}), ${config.tokenDecimals} decimals, supply ${formatUnits(config.totalSupply, config.tokenDecimals)}.`,
    `Metadata URI: ${metadataURI}`,
    `Predicted token: ${predicted.token}`,
    `Predicted curve: ${predicted.curve} (nonce-sensitive; receipt is final).`,
    `Creation fee: ${formatEther(config.poolCreationFee)} ETH · protocol ${formatEther(creationSplit.protocolFee)} ETH · Partner ${formatEther(creationSplit.partnerFee)} ETH.`,
    `Curve fees: total ${bpsToPercent(split.totalBps)} · operator/Partner ${bpsToPercent(split.partnerBps)} to ${config.partnerRecipient} · Creator ${bpsToPercent(split.creatorBps)} · protocol ${bpsToPercent(split.protocolBps)}.`,
    account && config.partnerRecipient.toLowerCase() !== account.toLowerCase()
      ? 'Warning: Partner fees for this Config go to the Config Partner recipient above, not your connected wallet.'
      : 'Partner fees for this Config go to your connected wallet.',
    `Simulation passed at finalized block ${block.toString()}.`,
    gas,
  ], tx, 'Confirm & sign token creation', async () => {
    const { receipt } = await sendTx(tx);
    const parsed = parseAmmoraV4LaunchCreatedReceipt(receipt, FACTORY);
    logActivity(`Token created: ${parsed.token}; curve ${parsed.curve}; Config ${parsed.configId.toString()}.`);
    els.curveInput.value = parsed.curve;
    els.launchPreview.replaceChildren();
    await loadMarket(parsed.curve);
  });
}

async function readTokenMeta(token: Address): Promise<{ symbol: string; decimals: number }> {
  const [symbol, decimals] = await Promise.all([
    publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' }).catch(() => 'TOKEN'),
    publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }),
  ]);
  return { symbol, decimals };
}

function statusLabel(status: number): string {
  return ({ 0: 'Inactive / not trading', 1: 'Bonding curve active', 2: 'Ready to migrate', 3: 'Graduated / migrated' } as Record<number, string>)[status] ?? `Unknown status ${status}`;
}

function approxPrice(state: AmmoraV4LaunchCurveState, baseDecimals: number, quoteDecimals: number): string {
  const sqrt = Number(state.sqrtPrice) / 2 ** 64;
  const price = sqrt * sqrt * 10 ** (baseDecimals - quoteDecimals);
  return Number.isFinite(price) ? price.toPrecision(8) : 'unavailable';
}

async function loadMarket(curveInput: string) {
  if (!isAddress(curveInput)) throw new Error('Enter a valid curve address.');
  const curve = getAddress(curveInput);
  setStatus(els.marketStatus, `Loading curve ${curve} from the pinned deployment…`);
  const client = new AmmoraV4LaunchCurveClient(publicClient, curve, {
    launchFactory: FACTORY,
    feePolicy: FEE_POLICY,
  });
  const block = await finalizedBlock();
  const [state, progress] = await Promise.all([
    client.getStateAtBlock(block),
    client.getMigrationProgressAtBlock(block),
  ]);
  const [config, baseMeta, quoteMeta] = await Promise.all([
    getAmmoraV4ConfigAtBlock(publicClient, REGISTRY, state.configId, block),
    readTokenMeta(state.baseToken),
    readTokenMeta(state.quoteToken),
  ]);
  market = {
    curve,
    client,
    state,
    config,
    baseSymbol: baseMeta.symbol,
    baseDecimals: baseMeta.decimals,
    quoteSymbol: quoteMeta.symbol,
    quoteDecimals: quoteMeta.decimals,
    progressBps: progress.progressBps,
  };
  els.curveInput.value = curve;
  localStorage.setItem('giwa-pump-curve', curve);
  els.tradePreview.replaceChildren();
  els.migratePreview.replaceChildren();
  setStatus(els.marketStatus, `${baseMeta.symbol}/${quoteMeta.symbol} curve loaded at block ${block.toString()}: ${statusLabel(state.status)}.`, state.status === 1 ? 'ok' : 'warn');

  const percent = Math.min(100, progress.progressBps / 100);
  els.graduationView.replaceChildren();
  const graduation = document.createElement('div');
  graduation.className = 'graduation';
  const heading = document.createElement('h3');
  heading.textContent = `Graduation: ${percent.toFixed(2)}%`;
  const bar = document.createElement('div');
  bar.className = 'progress';
  const fill = document.createElement('div');
  fill.style.width = `${percent}%`;
  bar.append(fill);
  const text = document.createElement('p');
  text.className = 'muted';
  text.textContent = state.status === 3
    ? `Migrated. Canonical pool: ${state.canonicalPool}`
    : state.status === 2
      ? 'Threshold reached. Preview the separate migration transaction below.'
      : `Quote reserve ${formatUnits(state.quoteReserve, quoteMeta.decimals)} / ${formatUnits(state.migrationQuoteThreshold, quoteMeta.decimals)} ${quoteMeta.symbol}.`;
  graduation.append(heading, bar, text);
  els.graduationView.append(graduation);

  const split = feeSplitBps(config.config.cliffFeeBps, config.config.creatorShareOfNonProtocolBps);
  let balanceLines: Array<[string, string]> = [];
  if (account) {
    const [baseBalance, quoteBalance] = await Promise.all([
      publicClient.readContract({ address: state.baseToken, abi: erc20Abi, functionName: 'balanceOf', args: [account] }),
      publicClient.readContract({ address: state.quoteToken, abi: erc20Abi, functionName: 'balanceOf', args: [account] }),
    ]);
    balanceLines = [
      ['Your token balance', formatTokenAmount(baseBalance, baseMeta.decimals, baseMeta.symbol)],
      ['Your quote balance', formatTokenAmount(quoteBalance, quoteMeta.decimals, quoteMeta.symbol)],
    ];
  }
  setDetails(els.marketDetails, [
    ['Curve', addressLink(curve)],
    ['Token', addressLink(state.baseToken)],
    ['Quote token', addressLink(state.quoteToken)],
    ['Config ID', state.configId.toString()],
    ['Creator', addressLink(state.creator)],
    ['Partner recipient', addressLink(state.partnerRecipient)],
    ['Status', `${statusLabel(state.status)} (${state.status})`],
    ['Approx. price', `${approxPrice(state, baseMeta.decimals, quoteMeta.decimals)} ${quoteMeta.symbol} per ${baseMeta.symbol}`],
    ['Current curve fee', `${bpsToPercent(state.currentFeeBps)} + dynamic ${bpsToPercent(state.currentDynamicFeeBps)}`],
    ['Configured fee split', `operator ${bpsToPercent(split.partnerBps)} · Creator ${bpsToPercent(split.creatorBps)} · protocol ${bpsToPercent(split.protocolBps)}`],
    ['Base reserve', formatTokenAmount(state.baseReserve, baseMeta.decimals, baseMeta.symbol)],
    ['Quote reserve', formatTokenAmount(state.quoteReserve, quoteMeta.decimals, quoteMeta.symbol)],
    ['Graduation threshold', formatTokenAmount(state.migrationQuoteThreshold, quoteMeta.decimals, quoteMeta.symbol)],
    ['Canonical pool', state.canonicalPool === zeroAddress ? 'Not migrated yet' : addressLink(state.canonicalPool)],
    ['Fee vault', addressLink(state.feeVault)],
    ...balanceLines,
  ]);
  logActivity(`Market loaded: ${baseMeta.symbol}/${quoteMeta.symbol}, status ${statusLabel(state.status)}, graduation ${percent.toFixed(2)}%.`);
}

async function erc20Balance(token: Address, owner: Address): Promise<bigint> {
  return publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] });
}

async function quoteTrade() {
  const trader = await requireAccount();
  if (!market) throw new Error('Load a market first.');
  if (market.state.status !== 1) throw new Error(`Curve is ${statusLabel(market.state.status)}; bonding-curve trading is unavailable.`);
  const side = els.tradeSide.value === 'sell' ? 'sell' : 'buy';
  const baseForQuote = side === 'sell';
  const inputDecimals = baseForQuote ? market.baseDecimals : market.quoteDecimals;
  const inputSymbol = baseForQuote ? market.baseSymbol : market.quoteSymbol;
  const outputDecimals = baseForQuote ? market.quoteDecimals : market.baseDecimals;
  const outputSymbol = baseForQuote ? market.quoteSymbol : market.baseSymbol;
  const amountIn = parseUnits(els.tradeAmount.value.trim(), inputDecimals);
  if (amountIn <= 0n) throw new Error('Amount must be positive.');
  const slippageBps = Number(els.slippageBps.value);
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 5000) {
    throw new Error('Slippage must be an integer from 0 to 5000 bps.');
  }
  const block = await finalizedBlock();
  els.tradePreview.replaceChildren();
  let inspected;
  try {
    inspected = await market.client.inspectExactInputAtBlock(amountIn, baseForQuote, block);
  } catch (error) {
    const warning = document.createElement('p');
    warning.className = 'status error';
    warning.textContent = side === 'sell' && market.state.quoteReserve === 0n
      ? `No sell quote: this curve has no quote reserve yet, so the SDK quote reverted. Buy first or choose a funded curve. Raw error: ${errorMessage(error)}`
      : `Quote failed; no transaction plan was created. ${errorMessage(error)}`;
    els.tradePreview.append(warning);
    return;
  }
  if (inspected.fill.kind === 'terminal-dust' || inspected.wouldLeaveTerminalDust) {
    const warning = document.createElement('p');
    warning.className = 'status error';
    warning.textContent = inspected.fill.kind === 'terminal-dust'
      ? 'Blocked: terminal-dust fill would return zero. Do not approve or sign; share the curve, block, and raw amount with the operator.'
      : 'Blocked: this buy would strand the next buyer in terminal dust. Re-quote a smaller amount or a reviewed final fill.';
    els.tradePreview.append(warning);
    return;
  }
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 900);
  const plan = await market.client.planSwapExactInput({
    includedAmountIn: amountIn,
    baseForQuote,
    allowPartialFill: inspected.fill.allowPartialFill,
    slippageBps,
    recipient: trader,
    deadline,
  });
  const approval = plan.approvalRequirement;
  const [allowance, inputBalance, nativeBalance] = await Promise.all([
    publicClient.readContract({ address: approval.token, abi: erc20Abi, functionName: 'allowance', args: [trader, approval.spender] }),
    erc20Balance(approval.token, trader),
    publicClient.getBalance({ address: trader }),
  ]);
  const feeAssetIsQuote = market.config.config.collectFeeMode === 0;
  const feeDecimals = feeAssetIsQuote ? market.quoteDecimals : outputDecimals;
  const feeSymbol = feeAssetIsQuote ? market.quoteSymbol : outputSymbol;
  const feeDistribution = previewAmmoraLaunchFeeDistribution(plan.quote.fee, market.config.config.creatorShareOfNonProtocolBps, false);
  const gas = await gasLine(plan.transaction, trader);
  const needsApproval = allowance < approval.amount;
  const needsWrap = side === 'buy' && market.state.quoteToken.toLowerCase() === WETH.toLowerCase() && inputBalance < plan.fill.consumedAmountIn;
  const wrapAmount = needsWrap ? plan.fill.consumedAmountIn - inputBalance : 0n;

  const summary = document.createElement('div');
  summary.className = 'status ok';
  summary.textContent = `Quote at block ${inspected.quote.asOfBlock.toString()}: ${formatTokenAmount(amountIn, inputDecimals, inputSymbol)} → ${formatTokenAmount(plan.quote.amountOut, outputDecimals, outputSymbol)}; minimum out ${formatTokenAmount(plan.quote.minimumAmountOut, outputDecimals, outputSymbol)}; fill ${plan.fill.kind}.`;
  els.tradePreview.append(summary);

  if (needsWrap) {
    const wrapTx: AmmoraTransaction = {
      to: WETH,
      data: encodeFunctionData({ abi: WETH_ABI, functionName: 'deposit' }),
      value: wrapAmount,
    };
    renderPlan(els.tradePreview, 'Step 1 preview: wrap ETH to WETH', [
      `WETH shortfall: ${formatUnits(wrapAmount, 18)} WETH.`,
      `Current WETH: ${formatUnits(inputBalance, 18)} · Native ETH: ${formatEther(nativeBalance)}. Keep enough native ETH for gas.`,
      await gasLine(wrapTx, trader),
    ], wrapTx, 'Confirm & sign exact wrap', async () => {
      await sendTx(wrapTx);
      logActivity('Wrap confirmed. Re-quoting with fresh state.');
      await quoteTrade();
    }, {
      disabledReason: nativeBalance <= wrapAmount ? 'Native ETH balance does not cover the wrap amount plus gas.' : undefined,
    });
  }

  if (needsApproval) {
    const approveTx: AmmoraTransaction = {
      to: approval.token,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [approval.spender, approval.amount] }),
      value: 0n,
    };
    renderPlan(els.tradePreview, `Step ${needsWrap ? '2' : '1'} preview: exact ERC-20 approval`, [
      `Token: ${approval.token}`,
      `Spender: ${approval.spender}`,
      `Exact approval amount: ${formatTokenAmount(approval.amount, inputDecimals, inputSymbol)} (not unlimited).`,
      `Current allowance: ${formatTokenAmount(allowance, inputDecimals, inputSymbol)}.`,
      await gasLine(approveTx, trader),
    ], approveTx, 'Confirm & sign exact approval', async () => {
      await sendTx(approveTx);
      logActivity('Approval confirmed. Re-quoting before swap signature.');
      await quoteTrade();
    });
  }

  const swapDisabledReason = needsWrap
    ? 'Complete the wrap preview above, then re-quote. The swap signature is not requested yet.'
    : needsApproval
      ? 'Complete the exact approval preview above, then re-quote. The swap signature is not requested yet.'
      : inputBalance < plan.fill.consumedAmountIn
        ? `Insufficient ${inputSymbol} balance for the consumed input.`
        : undefined;
  renderPlan(els.tradePreview, `Preview: ${side} on bonding curve`, [
    `Input: ${formatTokenAmount(amountIn, inputDecimals, inputSymbol)} · Consumed: ${formatTokenAmount(plan.fill.consumedAmountIn, inputDecimals, inputSymbol)} · Refundable/unused: ${formatTokenAmount(plan.fill.refundableAmountIn, inputDecimals, inputSymbol)}.`,
    `Expected output: ${formatTokenAmount(plan.quote.amountOut, outputDecimals, outputSymbol)} · Minimum output: ${formatTokenAmount(plan.quote.minimumAmountOut, outputDecimals, outputSymbol)} · Slippage: ${slippageBps} bps.`,
    `Expected curve fee: ${formatTokenAmount(plan.quote.fee, feeDecimals, feeSymbol)}.`,
    `Fee distribution: operator/Partner ${formatTokenAmount(feeDistribution.partnerFee, feeDecimals, feeSymbol)} · Creator ${formatTokenAmount(feeDistribution.creatorFee, feeDecimals, feeSymbol)} · protocol ${formatTokenAmount(feeDistribution.protocolFeeNet, feeDecimals, feeSymbol)} · referral ${formatTokenAmount(feeDistribution.referralFee, feeDecimals, feeSymbol)}.`,
    `Recipient: ${trader} · Deadline: ${new Date(Number(deadline) * 1000).toLocaleString()} · Fill: ${plan.fill.kind} · Partial fill allowed: ${plan.fill.allowPartialFill ? 'yes (graduation boundary)' : 'no'}.`,
    `Approval requirement: ${formatTokenAmount(approval.amount, inputDecimals, inputSymbol)} to spender ${approval.spender}; current allowance ${formatTokenAmount(allowance, inputDecimals, inputSymbol)}.`,
    gas,
  ], plan.transaction, `Confirm & sign ${side}`, async () => {
    const { receipt } = await sendTx(plan.transaction);
    try {
      const parsed = parseAmmoraV4SwapReceipt(receipt, market!.curve, {
        trader,
        recipient: trader,
        baseForQuote,
        requestedAmountIn: amountIn,
        minimumAmountOut: plan.quote.minimumAmountOut,
      });
      logActivity(`Swap receipt: consumed ${parsed.consumedAmountIn.toString()} raw, output ${parsed.amountOut.toString()} raw, fee ${parsed.fee.toString()} raw.`);
    } catch (error) {
      logActivity(`Swap confirmed; receipt decode note: ${errorMessage(error)}`);
    }
    els.tradePreview.replaceChildren();
    await loadMarket(market!.curve);
  }, { disabledReason: swapDisabledReason });
}

async function previewMigrate() {
  const caller = await requireAccount();
  if (!market) throw new Error('Load a market first.');
  els.migratePreview.replaceChildren();
  if (market.state.status === 3) {
    const done = document.createElement('p');
    done.className = 'status ok';
    done.textContent = `Already graduated. Canonical pool: ${market.state.canonicalPool}`;
    els.migratePreview.append(done);
    return;
  }
  if (market.state.status !== 2) {
    const warning = document.createElement('p');
    warning.className = 'status warn';
    warning.textContent = `Migration is not ready: curve status is ${statusLabel(market.state.status)}, graduation ${Math.min(100, market.progressBps / 100).toFixed(2)}%.`;
    els.migratePreview.append(warning);
    return;
  }
  const block = await finalizedBlock();
  const plan = await market.client.planMigrateAtBlock(block);
  const migrationFee = previewAmmoraLiquidityMigrationFee(market.state.quoteReserve);
  renderPlan(els.migratePreview, 'Preview: migrate to graduated pool', [
    `Curve: ${market.curve} · Caller: ${caller} (migration is permissionless once ready).`,
    `Quote reserve at preview: ${formatTokenAmount(market.state.quoteReserve, market.quoteDecimals, market.quoteSymbol)}.`,
    `Config migration quote fee: ${bpsToPercent(market.config.config.migrationQuoteFeeBps)}. SDK protocol liquidity migration fee estimate on current quote reserve: ${formatTokenAmount(migrationFee.protocolFee, market.quoteDecimals, market.quoteSymbol)}; amount after that fee: ${formatTokenAmount(migrationFee.amountAfterFee, market.quoteDecimals, market.quoteSymbol)}. Actual amounts are fixed by the migration receipt.`,
    `Plan block: ${plan.asOfBlock.toString()}.`,
    await gasLine(plan.transaction, caller),
  ], plan.transaction, 'Confirm & sign migration', async () => {
    const { receipt } = await sendTx(plan.transaction);
    const parsed = parseAmmoraV4MigratedReceipt(receipt, market!.curve);
    logActivity(`Migrated. Canonical pool ${parsed.canonicalPool}; base ${parsed.baseAmount.toString()} raw; quote ${parsed.quoteAmount.toString()} raw.`);
    els.migratePreview.replaceChildren();
    await loadMarket(market!.curve);
  });
}

function bindEvents() {
  els.connectWallet.addEventListener('click', () => {
    withBusy(els.connectWallet, 'Connecting…', connectWallet).catch((error) => {
      els.walletStatus.textContent = errorMessage(error);
    });
  });
  els.verifyDeployment.addEventListener('click', () => {
    withBusy(els.verifyDeployment, 'Verifying…', verifyDeployment).catch((error) => {
      setStatus(els.deploymentStatus, errorMessage(error), 'error');
    });
  });
  els.previewConfig.addEventListener('click', () => {
    withBusy(els.previewConfig, 'Simulating Config…', previewConfigRegistration).catch((error) => {
      els.configPreview.replaceChildren();
      const warning = document.createElement('p');
      warning.className = 'status error';
      warning.textContent = errorMessage(error);
      els.configPreview.append(warning);
    });
  });
  els.loadConfig.addEventListener('click', () => {
    withBusy(els.loadConfig, 'Loading Config…', async () => {
      const raw = els.configIdInput.value.trim();
      if (!/^\d+$/.test(raw)) throw new Error('Config ID must be a non-negative integer.');
      await loadConfigById(BigInt(raw));
    }).catch((error) => setStatus(els.configStatus, errorMessage(error), 'error'));
  });
  els.tokenName.addEventListener('input', () => { updateMetadataUri(); els.launchPreview.replaceChildren(); });
  els.tokenSymbol.addEventListener('input', () => { updateMetadataUri(); els.launchPreview.replaceChildren(); });
  els.metadataUri.addEventListener('input', () => { metadataEdited = true; els.launchPreview.replaceChildren(); });
  els.previewLaunch.addEventListener('click', () => {
    withBusy(els.previewLaunch, 'Simulating launch…', previewLaunch).catch((error) => {
      els.launchPreview.replaceChildren();
      const warning = document.createElement('p');
      warning.className = 'status error';
      warning.textContent = errorMessage(error);
      els.launchPreview.append(warning);
    });
  });
  els.loadMarket.addEventListener('click', () => {
    withBusy(els.loadMarket, 'Loading market…', () => loadMarket(els.curveInput.value.trim()))
      .catch((error) => setStatus(els.marketStatus, errorMessage(error), 'error'));
  });
  els.loadSampleActive.addEventListener('click', () => {
    els.curveInput.value = SAMPLE_ACTIVE_CURVE;
    withBusy(els.loadSampleActive, 'Loading…', () => loadMarket(SAMPLE_ACTIVE_CURVE))
      .catch((error) => setStatus(els.marketStatus, errorMessage(error), 'error'));
  });
  els.loadSampleGraduated.addEventListener('click', () => {
    els.curveInput.value = SAMPLE_GRADUATED_CURVE;
    withBusy(els.loadSampleGraduated, 'Loading…', () => loadMarket(SAMPLE_GRADUATED_CURVE))
      .catch((error) => setStatus(els.marketStatus, errorMessage(error), 'error'));
  });
  for (const element of [els.tradeSide, els.tradeAmount, els.slippageBps]) {
    element.addEventListener('input', () => els.tradePreview.replaceChildren());
    element.addEventListener('change', () => els.tradePreview.replaceChildren());
  }
  els.curveInput.addEventListener('input', () => {
    els.tradePreview.replaceChildren();
    els.migratePreview.replaceChildren();
  });
  els.quoteTrade.addEventListener('click', () => {
    withBusy(els.quoteTrade, 'Quoting…', quoteTrade).catch((error) => {
      els.tradePreview.replaceChildren();
      const warning = document.createElement('p');
      warning.className = 'status error';
      warning.textContent = errorMessage(error);
      els.tradePreview.append(warning);
    });
  });
  els.previewMigrate.addEventListener('click', () => {
    withBusy(els.previewMigrate, 'Previewing migration…', previewMigrate).catch((error) => {
      els.migratePreview.replaceChildren();
      const warning = document.createElement('p');
      warning.className = 'status error';
      warning.textContent = errorMessage(error);
      els.migratePreview.append(warning);
    });
  });
  window.ethereum?.on?.('accountsChanged', (...args: unknown[]) => {
    const accounts = args[0] as string[] | undefined;
    account = accounts?.[0] && isAddress(accounts[0]) ? getAddress(accounts[0]) : null;
    els.connectWallet.textContent = account ? `Connected ${shortAddress(account)}` : 'Connect wallet';
    els.walletStatus.textContent = account ? `Connected ${account}. Previews cleared; re-quote before signing.` : 'Wallet disconnected.';
    els.configPreview.replaceChildren();
    els.launchPreview.replaceChildren();
    els.tradePreview.replaceChildren();
    els.migratePreview.replaceChildren();
    void refreshBalances();
  });
  window.ethereum?.on?.('chainChanged', () => {
    els.tradePreview.replaceChildren();
    els.migratePreview.replaceChildren();
    logActivity('Wallet chain changed. Previews cleared; verify GIWA Sepolia before signing.');
  });
}

async function init() {
  const storedPreset = localStorage.getItem('giwa-pump-preset');
  selectedPreset = FEE_PRESETS.find((preset) => preset.id === storedPreset) ?? selectedPreset;
  renderFeePresets();
  bindEvents();
  updateMetadataUri();
  const storedConfig = localStorage.getItem('giwa-pump-config-id');
  if (storedConfig) els.configIdInput.value = storedConfig;
  const storedCurve = localStorage.getItem('giwa-pump-curve');
  if (storedCurve) els.curveInput.value = storedCurve;
  try {
    await verifyDeployment();
    if (storedConfig && /^\d+$/.test(storedConfig)) await loadConfigById(BigInt(storedConfig));
    if (storedCurve && isAddress(storedCurve)) await loadMarket(storedCurve);
  } catch (error) {
    setStatus(els.deploymentStatus, `Live verification failed: ${errorMessage(error)}`, 'error');
  }
}

void init();
