/**
 * Koios API provider implementation.
 *
 * @module cardano/koiosProvider
 */

import type { CardanoChainProvider } from './provider.js';
import {
  ProviderError,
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
import type { CalidusKey, DrepInfo, TxInfo } from './cardanoApi.js';
import {
  readAnyHex,
  readHex,
  readPositive,
  readRecord,
  readSafeUint,
  readUint,
} from './chainParse.js';

/** Configuration for the Koios provider. */
export interface KoiosConfig {
  apiUrl: string;
  apiToken: string;
  networkName?: string;
}

/**
 * Reads Koios configuration from environment variables.
 *
 * @returns The Koios config.
 * @throws If `API_URL` or `API_TOKEN` is not set.
 */
export function getKoiosConfig(): KoiosConfig {
  const apiUrl = process.env.API_URL;
  const apiToken = process.env.API_TOKEN;
  if (!apiUrl) throw new Error('API_URL is not set in the environment variables.');
  if (!apiToken) throw new Error('API_TOKEN is not set in the environment variables.');
  return { apiUrl, apiToken, networkName: process.env.NETWORK_NAME };
}

/** Koios pool info response shape (relevant fields only). */
interface KoiosPoolInfo {
  pool_id_bech32: string;
  meta_url: string | null;
  meta_json: {
    name: string;
    ticker: string;
    homepage: string;
    description: string;
  } | null;
}

/** Koios pool info response fields read for registration state. */
interface KoiosPoolStatus {
  pool_id_bech32: string;
  pool_status: PoolStatus['pool_status'];
  retiring_epoch: number | null;
}

/**
 * References per `utxo_info` request. Koios caps a registered tier's request
 * body at 5 KB, and one reference with its JSON quoting is about 72 bytes.
 */
const UTXO_REFS_PER_REQUEST = 50;

/** Reads one `utxo_info` row requested with `_extended: true`, or `null` if malformed. */
function koiosUtxo(row: unknown): ChainUtxo | null {
  const r = readRecord(row);
  if (!r) return null;
  const txHash = readHex(r.tx_hash, 32);
  const index = readSafeUint(r.tx_index);
  const lovelace = readUint(r.value);
  if (!txHash || index === null || lovelace === null) return null;
  if (typeof r.address !== 'string' || typeof r.is_spent !== 'boolean') return null;
  if (!Array.isArray(r.asset_list)) return null;

  const assets: ChainAsset[] = [];
  for (const entry of r.asset_list) {
    const a = readRecord(entry);
    const policyId = a ? readHex(a.policy_id, 28) : null;
    const assetName = a ? readAnyHex(a.asset_name) : null;
    const quantity = a ? readUint(a.quantity) : null;
    if (!policyId || assetName === null || quantity === null) return null;
    assets.push({ policyId, assetName, quantity });
  }

  const datumHash = r.datum_hash === null ? null : readHex(r.datum_hash, 32);
  if (r.datum_hash !== null && !datumHash) return null;
  const inline = r.inline_datum === null ? null : readRecord(r.inline_datum);
  const inlineDatum = inline ? readAnyHex(inline.bytes) : null;
  if (r.inline_datum !== null && !inlineDatum) return null;
  const script = r.reference_script === null ? null : readRecord(r.reference_script);
  const referenceScriptHash = script ? readHex(script.hash, 28) : null;
  if (r.reference_script !== null && !referenceScriptHash) return null;

  return {
    txHash,
    index,
    address: r.address,
    lovelace,
    assets,
    datumHash,
    inlineDatum,
    referenceScriptHash,
    spent: r.is_spent,
  };
}

/** Reads the `/tip` row, or `null` if malformed. */
function koiosTip(row: unknown): ChainTip | null {
  const r = readRecord(row);
  if (!r) return null;
  const hash = readHex(r.hash, 32);
  const slot = readSafeUint(r.abs_slot);
  const blockHeight = readSafeUint(r.block_height);
  const epochNo = readSafeUint(r.epoch_no);
  const time = readSafeUint(r.block_time);
  if (!hash || slot === null || blockHeight === null || epochNo === null || time === null) {
    return null;
  }
  return { hash, slot, blockHeight, epochNo, time };
}

/** Per-attempt timeout for a Koios/Handle.me HTTP call. */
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

/**
 * Cardano data provider backed by the Koios REST API.
 */
export class KoiosProvider implements CardanoChainProvider {
  readonly name = 'Koios';

  constructor(private readonly config: KoiosConfig) {}

  async fetchTxInfo(txHash: string): Promise<TxInfo | null> {
    const data = await this.post<TxInfo[]>('/tx_info', {
      _tx_hashes: [txHash],
      _inputs: true,
      _metadata: false,
      _assets: false,
      _withdrawals: false,
      _certs: false,
      _scripts: false,
      _bytecode: false,
      _governance: false,
    });
    return data.length > 0 ? data[0] : null;
  }

  async fetchScript(scriptHash: string): Promise<Record<string, unknown> | false> {
    const data = await this.post<Record<string, unknown>[]>('/script_info', {
      _script_hashes: [scriptHash],
    });
    return data.length > 0 ? data[0] : false;
  }

  async fetchPoolMetadata(poolBech32: string): Promise<PoolMetadata | null> {
    const data = await this.post<KoiosPoolInfo[]>('/pool_info', {
      _pool_bech32_ids: [poolBech32],
    });
    if (data.length === 0) return null;
    const pool = data[0];
    return {
      pool_id: pool.pool_id_bech32,
      ticker: pool.meta_json?.ticker ?? null,
      name: pool.meta_json?.name ?? null,
      description: pool.meta_json?.description ?? null,
      homepage: pool.meta_json?.homepage ?? null,
      meta_url: pool.meta_url ?? null,
    };
  }

  async fetchPoolStatus(poolBech32: string): Promise<PoolStatus | null> {
    const data = await this.post<KoiosPoolStatus[]>(
      '/pool_info?select=pool_id_bech32,pool_status,retiring_epoch',
      { _pool_bech32_ids: [poolBech32] },
    );
    const pool = data.find((row) => row.pool_id_bech32 === poolBech32);
    if (!pool) return null;
    return {
      pool_id: pool.pool_id_bech32,
      pool_status: pool.pool_status,
      retiring_epoch: pool.retiring_epoch,
    };
  }

  async fetchDrepInfo(drepIds: string[]): Promise<DrepInfo[]> {
    return this.post<DrepInfo[]>('/drep_info', {
      _drep_ids: drepIds,
    });
  }

  async fetchCalidusKey(poolBech32: string): Promise<CalidusKey | null> {
    // CIP-151, Calidus Key (payload field 7): the active key is the highest-nonce registration.
    const data = await this.get<CalidusKey[]>(
      `/pool_calidus_keys?pool_id_bech32=eq.${poolBech32}&order=calidus_nonce.desc&limit=1`,
    );
    return data.length > 0 ? data[0] : null;
  }

  async fetchHandles(address: string): Promise<string[]> {
    // Handle.me is authoritative: it enumerates every handle in one request and
    // reports which one the holder designated as their default.
    try {
      const holder = await fetchHandleMe(address, this.config.networkName);
      if (holder) return orderHolderHandles(holder);
      return [];
    } catch {
      // Handle.me unavailable — fall back to the Koios asset lookup.
    }

    return this.fetchHandlesViaAssets(address);
  }

  async fetchUtxos(refs: string[]): Promise<ChainUtxo[]> {
    const found: ChainUtxo[] = [];
    for (let i = 0; i < refs.length; i += UTXO_REFS_PER_REQUEST) {
      const rows = await this.post<unknown>('/utxo_info', {
        _utxo_refs: refs.slice(i, i + UTXO_REFS_PER_REQUEST),
        _extended: true,
      });
      if (!Array.isArray(rows)) {
        throw new ProviderError(this.name, 'POST /utxo_info did not return a list');
      }
      for (const row of rows) {
        const utxo = koiosUtxo(row);
        if (!utxo) throw new ProviderError(this.name, 'POST /utxo_info returned a malformed row');
        found.push(utxo);
      }
    }
    return found;
  }

  async fetchTip(): Promise<ChainTip> {
    const rows = await this.get<unknown>('/tip');
    const tip = Array.isArray(rows) && rows.length === 1 ? koiosTip(rows[0]) : null;
    if (!tip) throw new ProviderError(this.name, 'GET /tip returned no usable tip');
    return tip;
  }

  async fetchProtocolParams(): Promise<ProtocolParams> {
    const { epochNo } = await this.fetchTip();
    const path =
      `/epoch_params?_epoch_no=${epochNo}` +
      '&select=epoch_no,min_fee_a,min_fee_b,max_tx_size,max_val_size,coins_per_utxo_size';
    const rows = await this.get<unknown>(path);
    const r = Array.isArray(rows) && rows.length === 1 ? readRecord(rows[0]) : null;
    const minFeeA = r ? readPositive(r.min_fee_a) : null;
    const minFeeB = r ? readPositive(r.min_fee_b) : null;
    const coinsPerUtxoByte = r ? readPositive(r.coins_per_utxo_size) : null;
    const maxTxSize = r ? readSafeUint(r.max_tx_size) : null;
    const maxValueSize = r ? readSafeUint(r.max_val_size) : null;
    if (
      !r ||
      readSafeUint(r.epoch_no) !== epochNo ||
      !minFeeA ||
      !minFeeB ||
      !coinsPerUtxoByte ||
      !maxTxSize ||
      !maxValueSize
    ) {
      throw new ProviderError(this.name, `GET /epoch_params gave no usable row for ${epochNo}`);
    }
    return { epochNo, minFeeA, minFeeB, coinsPerUtxoByte, maxTxSize, maxValueSize };
  }

  async fetchTxStatus(txHash: string): Promise<TxStatus> {
    const rows = await this.post<unknown>('/tx_status', { _tx_hashes: [txHash] });
    // Koios answers one row per hash asked for; anything else is not an answer.
    const r = Array.isArray(rows) && rows.length === 1 ? readRecord(rows[0]) : null;
    const confirmations =
      r && r.num_confirmations !== null ? readSafeUint(r.num_confirmations) : null;
    if (
      !r ||
      readHex(r.tx_hash, 32) !== txHash.toLowerCase() ||
      (r.num_confirmations !== null && confirmations === null)
    ) {
      throw new ProviderError(this.name, 'POST /tx_status returned no usable row');
    }
    return { txHash: txHash.toLowerCase(), confirmations };
  }

  async fetchTxMetadata(txHash: string): Promise<TxMetadata | null> {
    const hash = txHash.toLowerCase();
    const rows = await this.post<unknown>('/tx_metadata', { _tx_hashes: [hash] });
    // No row means Koios does not know the transaction; one row with null metadata means none.
    if (Array.isArray(rows) && rows.length === 0) return null;
    const r = Array.isArray(rows) && rows.length === 1 ? readRecord(rows[0]) : null;
    const metadata = r && r.metadata !== null ? readRecord(r.metadata) : {};
    if (!r || readHex(r.tx_hash, 32) !== hash || metadata === null) {
      throw new ProviderError(this.name, 'POST /tx_metadata returned no usable row');
    }
    return { txHash: hash, metadata };
  }

  async submitTx(txHex: string): Promise<ProviderSubmitResult> {
    const path = '/submittx';
    let response: Response;
    try {
      response = await fetchWithRetry(`${this.config.apiUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/cbor',
          authorization: `Bearer ${this.config.apiToken}`,
        },
        body: Buffer.from(txHex, 'hex'),
      });
    } catch (error) {
      throw new ProviderError(this.name, `POST ${path} failed`, error);
    }
    if (response.status === 400) {
      let detail: string;
      try {
        detail = await response.text();
      } catch (error) {
        throw new ProviderError(this.name, `POST ${path} refusal could not be read`, error, 400);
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

  private async fetchHandlesViaAssets(address: string): Promise<string[]> {
    const handlePolicyId = 'f0ff48bbb7bbe9d59a40f1ce90e9e9d0ff5002ec48f232b49ca0fb9a';
    let endpoint: string | undefined;
    let body: Record<string, string[]> | undefined;

    if (address.startsWith('stake')) {
      endpoint = 'account_assets';
      body = { _stake_addresses: [address] };
    }
    if (address.startsWith('addr')) {
      endpoint = 'address_assets';
      body = { _addresses: [address] };
    }
    if (!endpoint || !body) {
      throw new ProviderError(this.name, `Not a stake or payment address: ${address}`);
    }

    const data = await this.post<{ policy_id: string; asset_name: string }[]>(
      `/${endpoint}?policy_id=eq.${handlePolicyId}`,
      body,
    );
    if (data.length === 0) return [];

    // Koios has no notion of a default handle, so ordering is ours to impose.
    const metadata = await this.post<{ asset_name_ascii: string }[]>('/asset_info', {
      _asset_list: data.map((asset) => [asset.policy_id, asset.asset_name]),
    });
    return sortHandles(metadata.map((m) => m.asset_name_ascii).filter(Boolean));
  }

  private async get<T>(path: string): Promise<T> {
    try {
      const response = await fetchWithRetry(`${this.config.apiUrl}${path}`, {
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${this.config.apiToken}`,
        },
      });
      if (response.ok === false) {
        throw await errorFromResponse(this.name, `GET ${path}`, response);
      }
      return (await response.json()) as T;
    } catch (error) {
      // Already descriptive; re-wrapping would bury the upstream explanation.
      if (error instanceof ProviderError) throw error;
      throw new ProviderError(this.name, `GET ${path} failed`, error);
    }
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    try {
      const response = await fetchWithRetry(`${this.config.apiUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${this.config.apiToken}`,
        },
        body: JSON.stringify(body),
      });
      if (response.ok === false) {
        throw await errorFromResponse(this.name, `POST ${path}`, response);
      }
      return (await response.json()) as T;
    } catch (error) {
      // Already descriptive; re-wrapping would bury the upstream explanation.
      if (error instanceof ProviderError) throw error;
      throw new ProviderError(this.name, `POST ${path} failed`, error);
    }
  }
}

/** A holder's handles as reported by Handle.me. */
export interface HandleMeHolder {
  /** Every handle held by the address. */
  handles: string[];
  /** The holder's designated default handle, if they have one. */
  defaultHandle: string | null;
}

/**
 * Orders handles so the result of a lookup is stable across calls.
 *
 * Koios returns handle assets in no particular order, so an address holding
 * several handles would otherwise resolve to a different name run to run.
 * Shortest-first matches the community reading of a short handle as the more
 * significant one, with a lexicographic tiebreak to make it total.
 *
 * @param handles - Handle names in arbitrary order.
 * @returns A new array sorted by length, then lexicographically.
 */
export function sortHandles(handles: string[]): string[] {
  return [...handles].sort((a, b) => a.length - b.length || a.localeCompare(b));
}

/**
 * Fetch every handle held by an address from the Handle.me API.
 *
 * @param address - Cardano address (stake or payment).
 * @param networkName - Network name for URL selection.
 * @returns The holder's handles and their designated default, or `null` if the
 *   address holds none.
 * @throws On unexpected HTTP status.
 */
export async function fetchHandleMe(
  address: string,
  networkName?: string,
): Promise<HandleMeHolder | null> {
  const baseUrl =
    networkName === 'mainnet' ? 'https://api.handle.me' : 'https://preprod.api.handle.me';
  const response = await fetchWithRetry(`${baseUrl}/holders/${address}`, {});
  if (response.status === 200 || response.status === 202) {
    const data = (await response.json()) as { handles?: string[]; default_handle?: string };
    const handles = Array.isArray(data.handles) ? data.handles.filter(Boolean) : [];
    const defaultHandle = data.default_handle || null;
    // Older responses (and any we can't parse) may carry only default_handle.
    if (handles.length === 0) {
      return defaultHandle ? { handles: [defaultHandle], defaultHandle } : null;
    }
    return { handles, defaultHandle };
  }
  if (response.status === 404) {
    return null;
  }
  throw new Error(`Handle.me returned unexpected status ${response.status}`);
}

/**
 * Orders a holder's handles with their designated default first.
 *
 * The default handle is the holder's own statement of which name represents
 * them, so it outranks any rule we could impose; everything else falls back to
 * {@link sortHandles}.
 *
 * @param holder - A Handle.me holder record.
 * @returns All handles, default first.
 */
export function orderHolderHandles(holder: HandleMeHolder): string[] {
  const rest = sortHandles(holder.handles.filter((h) => h !== holder.defaultHandle));
  return holder.defaultHandle && holder.handles.includes(holder.defaultHandle)
    ? [holder.defaultHandle, ...rest]
    : rest;
}
