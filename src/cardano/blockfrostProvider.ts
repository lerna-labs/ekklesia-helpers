/**
 * Blockfrost API provider implementation.
 *
 * @module cardano/blockfrostProvider
 */

import { Address, BaseAddress, RewardAddress } from '@emurgo/cardano-serialization-lib-nodejs';

import type { CardanoChainProvider } from './provider.js';
import {
  ProviderError,
  UnsupportedOperationError,
  classifySubmitRefusal,
  errorFromResponse,
  type ChainAsset,
  type ChainTip,
  type ChainUtxo,
  type PoolMetadata,
  type PoolStatus,
  type ProtocolParams,
  type ProviderSubmitResult,
  type TxMetadata,
  type TxStatus,
} from './provider.js';
import type { CalidusKey, DrepInfo, TxIO, TxInfo } from './cardanoApi.js';
import { fetchHandleMe, orderHolderHandles } from './koiosProvider.js';
import {
  readAnyHex,
  readHex,
  readPositive,
  readRecord,
  readSafeUint,
  readUint,
} from './chainParse.js';

/** Configuration for the Blockfrost provider. */
export interface BlockfrostConfig {
  url: string;
  projectId: string;
  networkName?: string;
}

/**
 * Reads Blockfrost configuration from environment variables.
 *
 * @returns The Blockfrost config.
 * @throws If `BLOCKFROST_URL` or `BLOCKFROST_PROJECT_ID` is not set.
 */
export function getBlockfrostConfig(): BlockfrostConfig {
  const url = process.env.BLOCKFROST_URL;
  const projectId = process.env.BLOCKFROST_PROJECT_ID;
  if (!url) throw new Error('BLOCKFROST_URL is not set in the environment variables.');
  if (!projectId) throw new Error('BLOCKFROST_PROJECT_ID is not set in the environment variables.');
  return { url, projectId, networkName: process.env.NETWORK_NAME };
}

/** Per-attempt timeout for a Blockfrost HTTP call. */
const REQUEST_TIMEOUT_MS = 10_000;

/** Total attempts per call: the initial try plus one retry. */
const MAX_ATTEMPTS = 2;

/**
 * `fetch()` bounded by a per-attempt timeout, with a bounded retry.
 *
 * A slow upstream can otherwise hold a request open indefinitely. Each
 * attempt gets its own {@link AbortController}; an attempt that times out or
 * throws is retried up to {@link MAX_ATTEMPTS} times before the error (with
 * an explicit timeout message, when that's what happened) propagates.
 */
async function fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } catch (error) {
      lastError = controller.signal.aborted
        ? new Error(`Request timed out after ${REQUEST_TIMEOUT_MS}ms: ${url}`)
        : error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

/** Blockfrost /txs/{hash} response (relevant fields). */
interface BfTxContent {
  hash: string;
  block: string;
  block_height: number;
  block_time: number;
  slot: number;
  fees: string;
  deposit: string;
  treasury_donation: string;
  output_amount: { unit: string; quantity: string }[];
}

/** Blockfrost /txs/{hash}/utxos response. */
interface BfTxUtxos {
  hash: string;
  inputs: BfUtxo[];
  outputs: BfUtxo[];
}

/** Blockfrost UTXO entry. */
interface BfUtxo {
  address: string;
  amount: { unit: string; quantity: string }[];
  tx_hash: string;
  output_index: number;
}

/** Blockfrost /pools/{pool_id}/metadata response. */
interface BfPoolMetadata {
  pool_id: string;
  hex: string;
  url: string | null;
  hash: string | null;
  ticker: string | null;
  name: string | null;
  description: string | null;
  homepage: string | null;
}

/** Blockfrost /pools/{pool_id}/updates entry. */
interface BfPoolUpdate {
  tx_hash: string;
  cert_index: number;
  action: 'registered' | 'deregistered';
}

/** Blockfrost /txs/{hash}/pool_retires entry. */
interface BfPoolRetire {
  cert_index: number;
  pool_id: string;
  retiring_epoch: number;
}

/** Blockfrost /epochs/latest response (relevant fields). */
interface BfEpoch {
  epoch: number;
}

/** Blockfrost /governance/dreps/{drep_id} response. */
interface BfDrep {
  drep_id: string;
  hex: string;
  amount: string;
  has_script: boolean;
  retired: boolean;
  expired: boolean;
  last_active_epoch: number | null;
}

/** Blockfrost /governance/dreps/{drep_id}/metadata response. */
interface BfDrepMetadata {
  drep_id: string;
  hex: string;
  url: string;
  hash: string;
}

/**
 * Reads one output of `/txs/{hash}/utxos`, or `null` if malformed.
 *
 * `consumed_by_tx` is required: without it the output's spent state is not
 * known, and an unknown state must not read as unspent.
 */
function blockfrostUtxo(txHash: string, entry: unknown): ChainUtxo | null {
  const o = readRecord(entry);
  if (!o) return null;
  const index = readSafeUint(o.output_index);
  if (index === null || typeof o.address !== 'string' || !Array.isArray(o.amount)) return null;
  if (!('consumed_by_tx' in o) || (o.consumed_by_tx !== null && !readHex(o.consumed_by_tx, 32))) {
    return null;
  }

  let lovelace: bigint | null = null;
  const assets: ChainAsset[] = [];
  for (const item of o.amount) {
    const a = readRecord(item);
    const quantity = a ? readUint(a.quantity) : null;
    if (!a || typeof a.unit !== 'string' || quantity === null) return null;
    if (a.unit === 'lovelace') {
      lovelace = quantity;
      continue;
    }
    const policyId = readHex(a.unit.slice(0, 56), 28);
    const assetName = a.unit.slice(56).toLowerCase();
    if (!policyId || assetName.length % 2 !== 0 || !/^[0-9a-f]*$/.test(assetName)) return null;
    assets.push({ policyId, assetName, quantity });
  }
  if (lovelace === null) return null;

  const datumHash = o.data_hash == null ? null : readHex(o.data_hash, 32);
  const inlineDatum = o.inline_datum == null ? null : readAnyHex(o.inline_datum);
  const referenceScriptHash =
    o.reference_script_hash == null ? null : readHex(o.reference_script_hash, 28);
  if (o.data_hash != null && !datumHash) return null;
  if (o.inline_datum != null && !inlineDatum) return null;
  if (o.reference_script_hash != null && !referenceScriptHash) return null;

  return {
    txHash,
    index,
    address: o.address,
    lovelace,
    assets,
    datumHash,
    inlineDatum,
    referenceScriptHash,
    spent: o.consumed_by_tx !== null,
  };
}

/**
 * Derive the stake address (bech32) from a Shelley base address.
 *
 * @param bech32Addr - A bech32-encoded Cardano address.
 * @returns The stake address or `null` if not derivable.
 */
function deriveStakeAddress(bech32Addr: string): string | null {
  try {
    const addr = Address.from_bech32(bech32Addr);
    const baseAddr = BaseAddress.from_address(addr);
    if (!baseAddr) return null;
    const rewardAddr = RewardAddress.new(addr.network_id(), baseAddr.stake_cred());
    const stakeAddr = rewardAddr.to_address().to_bech32();
    addr.free();
    baseAddr.free();
    rewardAddr.free();
    return stakeAddr;
  } catch {
    return null;
  }
}

/**
 * Cardano data provider backed by the Blockfrost REST API.
 */
export class BlockfrostProvider implements CardanoChainProvider {
  readonly name = 'Blockfrost';

  constructor(private readonly config: BlockfrostConfig) {}

  async fetchTxInfo(txHash: string): Promise<TxInfo | null> {
    const [tx, utxos] = await Promise.all([
      this.get<BfTxContent>(`/txs/${txHash}`),
      this.get<BfTxUtxos>(`/txs/${txHash}/utxos`),
    ]);

    if (!tx) return null;

    const lovelaceOutput = tx.output_amount.find((a) => a.unit === 'lovelace')?.quantity ?? '0';

    return {
      tx_hash: tx.hash,
      block_hash: tx.block,
      block_height: tx.block_height,
      epoch_no: 0, // Not available from Blockfrost /txs endpoint
      absolute_slot: tx.slot,
      tx_timestamp: tx.block_time,
      total_output: lovelaceOutput,
      fee: tx.fees,
      treasury_donation: tx.treasury_donation === '0' ? null : tx.treasury_donation,
      deposit: tx.deposit,
      inputs: utxos ? utxos.inputs.map(mapUtxoToTxIO) : [],
      outputs: utxos ? utxos.outputs.map(mapUtxoToTxIO) : [],
    };
  }

  async fetchScript(scriptHash: string): Promise<Record<string, unknown> | false> {
    const data = await this.get<Record<string, unknown>>(`/scripts/${scriptHash}`);
    return data ?? false;
  }

  async fetchPoolMetadata(poolBech32: string): Promise<PoolMetadata | null> {
    const data = await this.get<BfPoolMetadata>(`/pools/${poolBech32}/metadata`);
    if (!data) return null;
    return {
      pool_id: data.pool_id,
      ticker: data.ticker,
      name: data.name,
      description: data.description,
      homepage: data.homepage,
      meta_url: data.url,
    };
  }

  async fetchPoolStatus(poolBech32: string): Promise<PoolStatus | null> {
    // The latest registration or retirement certificate decides the state.
    const updates = await this.get<BfPoolUpdate[]>(
      `/pools/${poolBech32}/updates?order=desc&count=1`,
    );
    const latest = updates?.[0];
    if (!latest) return null;
    if (latest.action === 'registered') {
      return { pool_id: poolBech32, pool_status: 'registered', retiring_epoch: null };
    }

    const [retires, epoch] = await Promise.all([
      this.get<BfPoolRetire[]>(`/txs/${latest.tx_hash}/pool_retires`),
      this.get<BfEpoch>('/epochs/latest'),
    ]);
    const retire = retires?.find(
      (r) => r.pool_id === poolBech32 && r.cert_index === latest.cert_index,
    );
    if (!retire) {
      throw new ProviderError(
        this.name,
        `No retirement certificate for ${poolBech32} in ${latest.tx_hash}`,
      );
    }
    if (typeof epoch?.epoch !== 'number') {
      throw new ProviderError(this.name, 'GET /epochs/latest gave no current epoch');
    }
    return {
      pool_id: poolBech32,
      pool_status: retire.retiring_epoch > epoch.epoch ? 'retiring' : 'retired',
      retiring_epoch: retire.retiring_epoch,
    };
  }

  async fetchDrepInfo(drepIds: string[]): Promise<DrepInfo[]> {
    const results: DrepInfo[] = [];
    for (const drepId of drepIds) {
      const drep = await this.get<BfDrep>(`/governance/dreps/${drepId}`);
      if (!drep || drep.retired) continue;

      let metaUrl: string | null = null;
      let metaHash: string | null = null;
      try {
        const meta = await this.get<BfDrepMetadata>(`/governance/dreps/${drepId}/metadata`);
        if (meta) {
          metaUrl = meta.url;
          metaHash = meta.hash;
        }
      } catch {
        // Metadata may not exist
      }

      results.push({
        drep_id: drep.drep_id,
        hex: drep.hex,
        has_script: drep.has_script,
        drep_status:
          drep.last_active_epoch === null && !drep.drep_id.startsWith('drep_always_')
            ? 'not_registered'
            : 'registered',
        deposit: '0',
        active: !drep.expired,
        expires_epoch_no: drep.last_active_epoch ?? 0,
        amount: drep.amount,
        meta_url: metaUrl,
        meta_hash: metaHash,
      });
    }
    return results;
  }

  async fetchCalidusKey(_poolBech32: string): Promise<CalidusKey | null> {
    throw new UnsupportedOperationError(this.name, 'fetchCalidusKey');
  }

  async fetchHandles(address: string): Promise<string[]> {
    // Handle.me works independently of blockchain provider
    try {
      const holder = await fetchHandleMe(address, this.config.networkName);
      return holder ? orderHolderHandles(holder) : [];
    } catch {
      // Blockfrost doesn't have an efficient handle asset lookup
      throw new UnsupportedOperationError(this.name, 'fetchHandles (asset fallback)');
    }
  }

  async fetchUtxos(refs: string[]): Promise<ChainUtxo[]> {
    const indexesByTx = new Map<string, number[]>();
    for (const ref of refs) {
      const [txHash, index] = ref.split('#');
      const list = indexesByTx.get(txHash) ?? [];
      list.push(Number(index));
      indexesByTx.set(txHash, list);
    }

    const found: ChainUtxo[] = [];
    for (const [txHash, indexes] of indexesByTx) {
      const path = `/txs/${txHash}/utxos`;
      const data = readRecord(await this.get<unknown>(path));
      if (data === null) continue; // 404: the provider does not know the transaction
      if (!Array.isArray(data.outputs)) {
        throw new ProviderError(this.name, `GET ${path} returned no outputs`);
      }
      for (const index of indexes) {
        // A collateral return is listed with the outputs but is only created
        // when scripts fail, and its spent state is never reported.
        const entry = data.outputs.find((o) => {
          const r = readRecord(o);
          return r !== null && r.output_index === index && r.collateral !== true;
        });
        if (entry === undefined) continue;
        const utxo = blockfrostUtxo(txHash, entry);
        if (!utxo) throw new ProviderError(this.name, `GET ${path} returned a malformed output`);
        found.push(utxo);
      }
    }
    return found;
  }

  async fetchTip(): Promise<ChainTip> {
    const b = readRecord(await this.get<unknown>('/blocks/latest'));
    const hash = b ? readHex(b.hash, 32) : null;
    const slot = b ? readSafeUint(b.slot) : null;
    const blockHeight = b ? readSafeUint(b.height) : null;
    const epochNo = b ? readSafeUint(b.epoch) : null;
    const time = b ? readSafeUint(b.time) : null;
    if (!hash || slot === null || blockHeight === null || epochNo === null || time === null) {
      throw new ProviderError(this.name, 'GET /blocks/latest returned no usable block');
    }
    return { hash, slot, blockHeight, epochNo, time };
  }

  async fetchProtocolParams(): Promise<ProtocolParams> {
    const p = readRecord(await this.get<unknown>('/epochs/latest/parameters'));
    const epochNo = p ? readSafeUint(p.epoch) : null;
    const minFeeA = p ? readPositive(p.min_fee_a) : null;
    const minFeeB = p ? readPositive(p.min_fee_b) : null;
    const coinsPerUtxoByte = p ? readPositive(p.coins_per_utxo_size) : null;
    const maxTxSize = p ? readSafeUint(p.max_tx_size) : null;
    const maxValueSize = p ? readSafeUint(p.max_val_size) : null;
    if (
      epochNo === null ||
      !minFeeA ||
      !minFeeB ||
      !coinsPerUtxoByte ||
      !maxTxSize ||
      !maxValueSize
    ) {
      throw new ProviderError(this.name, 'GET /epochs/latest/parameters gave no usable parameters');
    }
    return { epochNo, minFeeA, minFeeB, coinsPerUtxoByte, maxTxSize, maxValueSize };
  }

  async fetchTxStatus(txHash: string): Promise<TxStatus> {
    const hash = txHash.toLowerCase();
    const tx = readRecord(await this.get<unknown>(`/txs/${hash}`));
    if (tx === null) return { txHash: hash, confirmations: null };
    const txHeight = readSafeUint(tx.block_height);
    const { blockHeight } = await this.fetchTip();
    if (txHeight === null || blockHeight < txHeight) {
      throw new ProviderError(this.name, `GET /txs/${hash} gave no usable block height`);
    }
    // Counted as Koios counts it: blocks made after the one holding the transaction.
    return { txHash: hash, confirmations: blockHeight - txHeight };
  }

  async fetchTxMetadata(txHash: string): Promise<TxMetadata | null> {
    const hash = txHash.toLowerCase();
    // 404 means Blockfrost does not know the transaction; an empty list means no metadata.
    const rows = await this.get<unknown>(`/txs/${hash}/metadata`);
    if (rows === null) return null;
    const unusable = (): ProviderError =>
      new ProviderError(this.name, `GET /txs/${hash}/metadata returned no usable list`);
    if (!Array.isArray(rows)) throw unusable();
    const metadata: Record<string, unknown> = {};
    for (const row of rows) {
      const r = readRecord(row);
      const label = r && typeof r.label === 'string' ? r.label : '';
      if (!/^(0|[1-9][0-9]*)$/.test(label) || Object.hasOwn(metadata, label)) throw unusable();
      metadata[label] = r?.json_metadata ?? null;
    }
    return { txHash: hash, metadata };
  }

  async submitTx(txHex: string): Promise<ProviderSubmitResult> {
    const path = '/tx/submit';
    let response: Response;
    try {
      response = await fetchWithRetry(`${this.config.url}${path}`, {
        method: 'POST',
        headers: { project_id: this.config.projectId, 'Content-Type': 'application/cbor' },
        body: Buffer.from(txHex, 'hex'),
      });
    } catch (error) {
      throw new ProviderError(this.name, `POST ${path} failed`, error);
    }
    if (response.status === 400) {
      let text: string;
      try {
        text = await response.text();
      } catch (error) {
        throw new ProviderError(this.name, `POST ${path} refusal could not be read`, error, 400);
      }
      let detail = text;
      try {
        const parsed = readRecord(JSON.parse(text));
        if (parsed && typeof parsed.message === 'string') detail = parsed.message;
      } catch {
        /* not JSON: keep the text as it came */
      }
      return classifySubmitRefusal(detail);
    }
    if (!response.ok) throw await errorFromResponse(this.name, `POST ${path}`, response);
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw new ProviderError(this.name, `POST ${path} returned no transaction id`, error);
    }
    const txId = readHex(body, 32);
    if (!txId) throw new ProviderError(this.name, `POST ${path} returned no transaction id`);
    return { outcome: 'accepted', txId };
  }

  /**
   * GET a Blockfrost endpoint via {@link fetchWithRetry}. Returns `null` for 404 responses.
   */
  private async get<T>(path: string): Promise<T | null> {
    try {
      const response = await fetchWithRetry(`${this.config.url}${path}`, {
        headers: { project_id: this.config.projectId },
      });
      if (response.status === 404) return null;
      if (!response.ok) {
        throw await errorFromResponse(this.name, `GET ${path}`, response);
      }
      return (await response.json()) as T;
    } catch (error) {
      if (error instanceof ProviderError || error instanceof UnsupportedOperationError) {
        throw error;
      }
      throw new ProviderError(this.name, `GET ${path} failed`, error);
    }
  }
}

function mapUtxoToTxIO(utxo: BfUtxo): TxIO {
  const lovelace = utxo.amount.find((a) => a.unit === 'lovelace')?.quantity ?? '0';
  return {
    value: lovelace,
    tx_hash: utxo.tx_hash,
    tx_index: utxo.output_index,
    stake_addr: deriveStakeAddress(utxo.address),
    payment_addr: { cred: '', bech32: utxo.address },
  };
}
