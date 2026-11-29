/**
 * Blockfrost API provider implementation.
 *
 * @module cardano/blockfrostProvider
 */

import { Address, BaseAddress, RewardAddress } from '@emurgo/cardano-serialization-lib-nodejs';

import type { CardanoProvider } from './provider.js';
import {
  ProviderError,
  UnsupportedOperationError,
  errorFromResponse,
  type PoolMetadata,
  type PoolStatus,
} from './provider.js';
import type { CalidusKey, DrepInfo, TxIO, TxInfo } from './cardanoApi.js';
import { fetchHandleMe, orderHolderHandles } from './koiosProvider.js';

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
export class BlockfrostProvider implements CardanoProvider {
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
