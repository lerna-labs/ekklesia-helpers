/**
 * Public Cardano API helper functions.
 *
 * Uses the configured provider (Koios/Blockfrost) with automatic fallback.
 * Set `PRIMARY_PROVIDER` to `"koios"` or `"blockfrost"` (default: `"koios"`).
 *
 * @module cardano/cardanoApi
 */

import { ScriptHash } from '@emurgo/cardano-serialization-lib-nodejs';

import type {
  CardanoChainProvider,
  ChainTip,
  ChainUtxo,
  PoolMetadata,
  ProtocolParams,
  ProviderSubmitResult,
  TxMetadata,
  TxStatus,
} from './provider.js';
import { parseUtxoRef, withFallback } from './provider.js';
import { transactionIdOf } from './txBytes.js';
import { KoiosProvider, getKoiosConfig } from './koiosProvider.js';
import { BlockfrostProvider, getBlockfrostConfig } from './blockfrostProvider.js';

/** Calidus key record. */
export interface CalidusKey {
  pool_id_bech32: string;
  pool_status: string;
  calidus_nonce: number;
  calidus_pub_key: string;
  calidus_id_bech32: string;
  tx_hash: string;
  epoch_no: number;
  block_height: number;
  block_time: number;
}

/** Payment address details in a transaction I/O. */
export interface TxPaymentAddr {
  cred: string;
  bech32: string;
}

/** Transaction input or output. */
export interface TxIO {
  value: string;
  tx_hash: string;
  tx_index: number;
  stake_addr: string | null;
  payment_addr: TxPaymentAddr;
}

/** Transaction information. */
export interface TxInfo {
  tx_hash: string;
  block_hash: string;
  block_height: number;
  epoch_no: number;
  /** Slot of the block holding the transaction, when the provider gives it. */
  absolute_slot?: number;
  tx_timestamp: number;
  total_output: string;
  fee: string;
  treasury_donation: string | null;
  deposit: string;
  inputs: TxIO[];
  outputs: TxIO[];
}

/** Rich identity metadata returned by {@link fetchIdentity}. */
export interface NameResult {
  displayName: string;
  fullName?: string;
  description?: string;
  homepage?: string;
  type: 'pool' | 'drep' | 'handle';
}

/** DRep info record. */
export interface DrepInfo {
  drep_id: string;
  hex: string;
  has_script: boolean;
  drep_status: 'registered' | 'deregistered' | 'not_registered';
  deposit: string;
  active: boolean;
  expires_epoch_no: number;
  amount: string;
  meta_url: string | null;
  meta_hash: string | null;
}

// ---------------------------------------------------------------------------
// Provider setup
// ---------------------------------------------------------------------------

let _primary: CardanoChainProvider | null = null;
let _secondary: CardanoChainProvider | null = null;

function getProviders(): {
  primary: CardanoChainProvider;
  secondary: CardanoChainProvider | null;
} {
  if (!_primary) {
    let koios: CardanoChainProvider | null = null;
    let blockfrost: CardanoChainProvider | null = null;

    try {
      koios = new KoiosProvider(getKoiosConfig());
    } catch {
      /* Koios not configured */
    }
    try {
      blockfrost = new BlockfrostProvider(getBlockfrostConfig());
    } catch {
      /* Blockfrost not configured */
    }

    const preferBlockfrost = process.env.PRIMARY_PROVIDER === 'blockfrost';
    _primary = (preferBlockfrost ? (blockfrost ?? koios) : (koios ?? blockfrost)) ?? null;
    _secondary = _primary === koios ? blockfrost : koios;

    if (!_primary) {
      throw new Error(
        'No Cardano provider configured. Set API_URL/API_TOKEN (Koios) or BLOCKFROST_URL/BLOCKFROST_PROJECT_ID (Blockfrost).',
      );
    }
  }
  return { primary: _primary, secondary: _secondary };
}

/**
 * Reset the cached providers. Useful for testing.
 *
 * @example
 * ```ts
 * resetProviders();
 * ```
 */
export function resetProviders(): void {
  _primary = null;
  _secondary = null;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Fetches script information for a given script hash.
 *
 * @param scriptHash - The hexadecimal script hash to look up.
 * @returns The script data object if found, `false` if no such script exists.
 * @throws {@link ProviderError} if the provider is unreachable or errors.
 *
 * @example
 * ```ts
 * const script = await getScript("abc123...");
 * if (script) {
 *   console.log(script.type);
 * }
 * ```
 */
export async function getScript(scriptHash: string): Promise<Record<string, unknown> | false> {
  try {
    ScriptHash.from_hex(scriptHash);
  } catch (error) {
    throw new Error('Not a valid script hash', { cause: error });
  }

  const { primary, secondary } = getProviders();
  return withFallback(primary, secondary, (p) => p.fetchScript(scriptHash));
}

/**
 * Fetches the latest Calidus key for a given stake pool.
 *
 * A record whose `calidus_pub_key` is all zeros is a revocation (CIP-151,
 * Calidus Key): the pool then has no active Calidus key.
 *
 * @param poolBech32 - The pool ID in bech32 format (e.g., `"pool1..."`).
 * @returns The Calidus key record if found, `null` if the pool has none.
 * @throws {@link ProviderError} if the provider is unreachable or errors.
 *
 * @example
 * ```ts
 * const key = await fetchCalidusKey("pool1abc...");
 * if (key) {
 *   console.log(key.calidus_pub_key);
 * }
 * ```
 */
export async function fetchCalidusKey(poolBech32: string): Promise<CalidusKey | null> {
  const { primary, secondary } = getProviders();
  return withFallback(primary, secondary, (p) => p.fetchCalidusKey(poolBech32));
}

/**
 * Coerces a CIP-100 metadata field value to a trimmed string.
 *
 * Accepts either a plain string or a JSON-LD typed value object of the form
 * `{ "@value": "..." }`. Returns `undefined` for anything else (objects without
 * a usable `@value`, empty strings, non-strings, `null`/`undefined`).
 */
function coerceMetadataString(v: unknown): string | undefined {
  if (typeof v === 'string') {
    const trimmed = v.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (v && typeof v === 'object' && '@value' in v) {
    return coerceMetadataString((v as { '@value': unknown })['@value']);
  }
  return undefined;
}

/**
 * Priority-ordered readers for the name field on a DRep metadata document.
 *
 * Order reflects mainnet frequency:
 * `body.dRepName` and `body.givenName` cover ~95% of registrations, with
 * `body.familyName`, `body.name`, and top-level `name` as CIP-119 / pool-style
 * fallbacks for outliers.
 */
const DREP_NAME_READERS: readonly ((m: Record<string, unknown>) => unknown)[] = [
  (m) => (m.body as Record<string, unknown> | undefined)?.dRepName,
  (m) => (m.body as Record<string, unknown> | undefined)?.givenName,
  (m) => (m.body as Record<string, unknown> | undefined)?.familyName,
  (m) => (m.body as Record<string, unknown> | undefined)?.name,
  (m) => m.name,
];

/**
 * Fetches the DRep name for a given DRep ID.
 *
 * Walks a priority cascade across CIP-100 / CIP-119 metadata shapes
 * (`body.dRepName`, `body.givenName`, `body.familyName`, `body.name`,
 * top-level `name`) and accepts each as either a plain string or a JSON-LD
 * typed value (`{ "@value": "..." }`).
 *
 * Off-chain metadata lives at an operator-controlled URL and is expected to be
 * flaky, so a metadata document that is unreachable, non-JSON, or missing a
 * name yields `undefined` rather than throwing. Only the on-chain lookup
 * through the configured provider raises.
 *
 * @param drepId - The DRep ID in bech32 format.
 * @returns The DRep name if found, `undefined` if metadata lacks a usable name
 *   (or is unreachable / not JSON), `null` if the DRep is not registered.
 * @throws {@link ProviderError} if the provider is unreachable or errors.
 *
 * @example
 * ```ts
 * const name = await fetchDrepName("drep1abc...");
 * ```
 */
export async function fetchDrepName(drepId: string): Promise<string | undefined | null> {
  const { primary, secondary } = getProviders();
  const info = await withFallback(primary, secondary, (p) => p.fetchDrepInfo([drepId]));

  if (info.length === 0) return null;
  if (!info[0].meta_url) return undefined;

  let metadata: Record<string, unknown>;
  try {
    const metaResponse = await fetch(info[0].meta_url, {
      method: 'GET',
      headers: { Accept: 'application/json, application/ld+json, */*' },
    });
    if (!metaResponse.ok) return undefined;
    metadata = (await metaResponse.json()) as Record<string, unknown>;
  } catch {
    // Operator-controlled URL: unreachable or non-JSON is a missing name, not
    // a provider outage.
    return undefined;
  }

  if (!metadata || typeof metadata !== 'object') return undefined;

  for (const reader of DREP_NAME_READERS) {
    const value = coerceMetadataString(reader(metadata));
    if (value) return value;
  }
  return undefined;
}

/**
 * Validates that a DRep ID is registered.
 *
 * Providers can return a row for a DRep that is deregistered or was never
 * registered, so a returned row must report `registered`.
 *
 * @param drepId - The DRep ID in bech32 format.
 * @returns `true` if the DRep is registered, `false` if it is deregistered,
 *   never registered or unknown.
 * @throws {@link ProviderError} if the provider is unreachable or errors. A
 *   DRep is only reported unregistered on an answer we actually received.
 *
 * @example
 * ```ts
 * const valid = await validateDrep("drep1abc...");
 * ```
 */
export async function validateDrep(drepId: string): Promise<boolean> {
  const { primary, secondary } = getProviders();
  const data = await withFallback(primary, secondary, (p) => p.fetchDrepInfo([drepId]));
  return data.some((row) => row.drep_status === 'registered');
}

/**
 * Validates that a stake pool is registered.
 *
 * A pool stays registered until the epoch its retirement certificate names
 * begins, so a retiring pool passes and a retired one does not.
 *
 * @param poolBech32 - The pool ID in bech32 format (e.g., `"pool1..."`).
 * @returns `true` if the pool is registered or retiring, `false` if it is
 *   retired or was never registered.
 * @throws {@link ProviderError} if the provider is unreachable or errors. A
 *   pool is only reported unregistered on an answer we actually received.
 *
 * @example
 * ```ts
 * const registered = await validatePool("pool1abc...");
 * ```
 */
export async function validatePool(poolBech32: string): Promise<boolean> {
  const { primary, secondary } = getProviders();
  const status = await withFallback(primary, secondary, (p) => p.fetchPoolStatus(poolBech32));
  return status?.pool_status === 'registered' || status?.pool_status === 'retiring';
}

/**
 * Fetches every Cardano handle held by a given address.
 *
 * The order is stable across calls. When the holder has designated a default
 * handle on Handle.me it comes first; the remainder are sorted shortest-first,
 * then lexicographically. An address holding no handles yields an empty array.
 *
 * @param address - The Cardano address (stake or payment address).
 * @returns All handles held by the address, most representative first. Empty
 *   if the address holds none.
 * @throws {@link ProviderError} if the provider is unreachable or errors.
 *
 * @example
 * ```ts
 * const handles = await fetchHandles("stake1u...");
 * // ["_a", "ada", "ninja", "aaron", ...]
 * ```
 */
export async function fetchHandles(address: string): Promise<string[]> {
  const { primary, secondary } = getProviders();
  return withFallback(primary, secondary, (p) => p.fetchHandles(address));
}

/**
 * Fetches the single most representative Cardano handle for a given address.
 *
 * Equivalent to the first entry of {@link fetchHandles} — the holder's own
 * default handle where they have set one. Use {@link fetchHandles} when an
 * address may hold several and the caller wants to choose between them.
 *
 * @param address - The Cardano address (stake or payment address).
 * @returns The handle name if found, `null` otherwise.
 *
 * @example
 * ```ts
 * const handle = await fetchHandle("stake1u...");
 * ```
 */
export async function fetchHandle(address: string): Promise<string | null> {
  const handles = await fetchHandles(address);
  return handles[0] ?? null;
}

/**
 * Fetches transaction information.
 *
 * @param txHash - Transaction hash in hex format.
 * @returns The transaction data if found, `null` if no such transaction exists.
 * @throws {@link ProviderError} if the provider is unreachable or errors.
 *
 * @example
 * ```ts
 * const tx = await fetchTxInfo("abc123...");
 * if (tx) console.log(tx.treasury_donation);
 * ```
 */
export async function fetchTxInfo(txHash: string): Promise<TxInfo | null> {
  const { primary, secondary } = getProviders();
  return withFallback(primary, secondary, (p) => p.fetchTxInfo(txHash));
}

/**
 * Fetches a stake pool's ticker symbol by its bech32 pool ID.
 *
 * @param poolBech32 - The pool ID in bech32 format (e.g., `"pool1..."`).
 * @returns The ticker string (e.g., `"NUTS"`) if the pool registered one,
 *   `null` otherwise.
 * @throws {@link ProviderError} if the provider is unreachable or errors.
 *
 * @example
 * ```ts
 * const ticker = await fetchPoolTicker("pool1pu5jlj4q9w9jlxeu370a3c9myx47md5j5m2str0naunn2q3lkdy");
 * console.log(ticker); // "NUTS"
 * ```
 */
export async function fetchPoolTicker(poolBech32: string): Promise<string | null> {
  const { primary, secondary } = getProviders();
  const metadata = await withFallback(primary, secondary, (p) => p.fetchPoolMetadata(poolBech32));
  return metadata?.ticker ?? null;
}

/**
 * Tight per-call timeout for the off-chain recovery fetch in {@link fetchPoolMetadata}.
 *
 * Kept short on purpose: a mainnet survey
 * found that ~26% of all live pool lookups hit this path, and ~87% of those URLs
 * are dead, parked, or return HTML — Koios already exhausted its retries before
 * surfacing `meta_json: null` to us. A 3s ceiling keeps the worst-case
 * caller-visible latency bounded while still capturing the ~13% of recovery
 * candidates that genuinely respond.
 */
const POOL_META_RECOVERY_TIMEOUT_MS = 3_000;

/**
 * Shape of a pool's off-chain metadata document per CIP-006.
 * All fields are optional in the wild.
 */
interface PoolOffChainMetadata {
  ticker?: unknown;
  name?: unknown;
  description?: unknown;
  homepage?: unknown;
}

/**
 * Try to fetch and parse a pool's off-chain metadata document directly.
 *
 * Returns `null` for any failure (timeout, non-2xx, non-JSON, empty body).
 * Never throws.
 */
async function fetchPoolMetadataDirect(metaUrl: string): Promise<PoolOffChainMetadata | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), POOL_META_RECOVERY_TIMEOUT_MS);
  try {
    const response = await fetch(metaUrl, {
      signal: ac.signal,
      headers: { Accept: 'application/json, */*' },
    });
    if (!response.ok) return null;
    const body = (await response.json()) as PoolOffChainMetadata;
    if (!body || typeof body !== 'object') return null;
    return body;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function asPoolField(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Fetches full pool metadata by bech32 pool ID.
 *
 * When the configured provider returns a pool record whose `ticker` and `name`
 * are both null but whose `meta_url` is registered on-chain, this helper makes
 * a single best-effort direct fetch of the metadata document (bounded by
 * {@link POOL_META_RECOVERY_TIMEOUT_MS}) and merges in any string fields it
 * finds. This recovers ~13% of the otherwise-blank-metadata pools (mainnet
 * survey 2026-05-27) without disturbing the happy path.
 *
 * @param poolBech32 - The pool ID in bech32 format (e.g., `"pool1..."`).
 * @returns The pool metadata if found, `null` if no such pool exists.
 * @throws {@link ProviderError} if the provider is unreachable or errors. The
 *   best-effort off-chain recovery fetch never throws.
 *
 * @example
 * ```ts
 * const meta = await fetchPoolMetadata("pool1pu5jlj4q9w9jlxeu370a3c9myx47md5j5m2str0naunn2q3lkdy");
 * console.log(meta?.name); // "Stake Nuts"
 * ```
 */
export async function fetchPoolMetadata(poolBech32: string): Promise<PoolMetadata | null> {
  const { primary, secondary } = getProviders();
  const meta = await withFallback(primary, secondary, (p) => p.fetchPoolMetadata(poolBech32));

  if (!meta) return null;
  if (meta.ticker || meta.name || !meta.meta_url) return meta;

  const recovered = await fetchPoolMetadataDirect(meta.meta_url);
  if (!recovered) return meta;

  return {
    ...meta,
    ticker: meta.ticker ?? asPoolField(recovered.ticker),
    name: meta.name ?? asPoolField(recovered.name),
    description: meta.description ?? asPoolField(recovered.description),
    homepage: meta.homepage ?? asPoolField(recovered.homepage),
  };
}

/** Bech32 prefixes that {@link fetchName} can resolve. */
type NameablePrefix = 'addr' | 'addr_test' | 'stake' | 'stake_test' | 'drep' | 'pool';

const NAMEABLE_PREFIXES: NameablePrefix[] = [
  'addr_test',
  'stake_test',
  'addr',
  'stake',
  'drep',
  'pool',
];

/**
 * Resolves a human-readable name for any supported bech32 identifier.
 *
 * Routes to the appropriate lookup based on the bech32 prefix:
 * - `addr` / `addr_test` → Cardano handle via {@link fetchHandle}
 * - `stake` / `stake_test` → Cardano handle via {@link fetchHandle}
 * - `drep` → DRep display name via {@link fetchDrepName}
 * - `pool` → Stake pool name (or ticker) via {@link fetchPoolMetadata}
 *
 * @param bech32Id - A bech32-encoded Cardano identifier.
 * @returns The resolved name, or `null` if not found or the prefix is unsupported.
 * @throws {@link ProviderError} if the provider is unreachable or errors,
 *   propagated from the underlying lookup.
 *
 * @example
 * ```ts
 * await fetchName("pool1pu5jlj4q9w9jlxeu370a3c9myx47md5j5m2str0naunn2q3lkdy"); // "Stake Nuts"
 * await fetchName("stake1u98nnlkvkk23vtvf9273uq7cph5ww6u2yq2389psuqet90sv4xv9v"); // "alice"
 * await fetchName("drep1abc..."); // "Alice DRep"
 * ```
 */
export async function fetchName(bech32Id: string): Promise<string | null> {
  const prefix = NAMEABLE_PREFIXES.find((p) => bech32Id.startsWith(p));

  // An unsupported prefix is a caller mistake, not a provider outage, and the
  // null return already says so.
  if (!prefix) return null;

  switch (prefix) {
    case 'addr':
    case 'addr_test':
    case 'stake':
    case 'stake_test':
      return fetchHandle(bech32Id);

    case 'drep':
      return (await fetchDrepName(bech32Id)) ?? null;

    case 'pool': {
      const meta = await fetchPoolMetadata(bech32Id);
      return meta?.ticker ?? meta?.name ?? null;
    }
  }
}

/**
 * Fetch rich identity metadata for a Cardano entity.
 *
 * Routes by bech32 prefix to the appropriate provider method and returns
 * a structured {@link NameResult} with display name, description, and type.
 *
 * @param bech32Id - A bech32-encoded pool, DRep, or address/stake identifier.
 * @returns A {@link NameResult} or `null` if the entity cannot be resolved.
 * @throws {@link ProviderError} if the provider is unreachable or errors,
 *   propagated from the underlying lookup.
 *
 * @example
 * ```ts
 * await fetchIdentity("pool1pu5jlj4q9w9jlxeu370a3c9myx47md5j5m2str0naunn2q3lkdy");
 * // { displayName: "NUTS", fullName: "Stake Nuts", description: "A pool", homepage: "https://example.com", type: "pool" }
 * ```
 */
export async function fetchIdentity(bech32Id: string): Promise<NameResult | null> {
  const prefix = NAMEABLE_PREFIXES.find((p) => bech32Id.startsWith(p));

  // An unsupported prefix is a caller mistake, not a provider outage, and the
  // null return already says so.
  if (!prefix) return null;

  switch (prefix) {
    case 'addr':
    case 'addr_test':
    case 'stake':
    case 'stake_test': {
      const handle = await fetchHandle(bech32Id);
      return handle ? { displayName: handle, type: 'handle' } : null;
    }

    case 'drep': {
      const name = await fetchDrepName(bech32Id);
      return name ? { displayName: name, type: 'drep' } : null;
    }

    case 'pool': {
      const meta = await fetchPoolMetadata(bech32Id);
      if (!meta) return null;
      const displayName = meta.ticker ?? meta.name;
      if (!displayName) return null;
      return {
        displayName,
        fullName: meta.name ?? undefined,
        description: meta.description ?? undefined,
        homepage: meta.homepage ?? undefined,
        type: 'pool',
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Chain state and submission
// ---------------------------------------------------------------------------

/**
 * Looks up transaction outputs by `txhash#index` reference.
 *
 * Every field comes from the chain, including whether the output is spent.
 * A spend that is still in a mempool is not seen.
 *
 * @param refs - References in `txhash#index` form. Duplicates are looked up once.
 * @returns The outputs the provider knows, in no particular order. A
 *   reference missing from the result is one the provider does not know.
 * @throws {@link ProviderError} if no provider could answer: which outputs
 *   exist, and whether they are spent, is then unknown.
 * @throws Error if a reference is not in `txhash#index` form.
 *
 * @example
 * ```ts
 * const utxos = await fetchUtxosByRef(['5f0c...e1#0', '5f0c...e1#1']);
 * const unspent = utxos.filter((u) => !u.spent);
 * ```
 */
export async function fetchUtxosByRef(refs: readonly string[]): Promise<ChainUtxo[]> {
  const unique = new Set<string>();
  for (const ref of refs) {
    const parsed = parseUtxoRef(ref);
    if (!parsed) throw new Error(`Not a UTxO reference: ${String(ref)}`);
    unique.add(`${parsed.txHash}#${parsed.index}`);
  }
  if (unique.size === 0) return [];
  const { primary, secondary } = getProviders();
  return withFallback(primary, secondary, (p) => p.fetchUtxos([...unique]));
}

/**
 * Fetches the provider's latest block.
 *
 * Use its slot, never the host clock, wherever a transaction's validity is
 * set or judged.
 *
 * @returns The tip.
 * @throws {@link ProviderError} if no provider could answer.
 *
 * @example
 * ```ts
 * const { slot } = await fetchChainTip();
 * ```
 */
export async function fetchChainTip(): Promise<ChainTip> {
  const { primary, secondary } = getProviders();
  return withFallback(primary, secondary, (p) => p.fetchTip());
}

/**
 * Fetches the current epoch's protocol parameters that price and size a
 * transaction without scripts.
 *
 * @returns The parameters, every one present and positive.
 * @throws {@link ProviderError} if no provider could answer, or the answer
 *   lacked a parameter.
 *
 * @example
 * ```ts
 * const params = await fetchProtocolParams();
 * console.log(params.minFeeA, params.minFeeB);
 * ```
 */
export async function fetchProtocolParams(): Promise<ProtocolParams> {
  const { primary, secondary } = getProviders();
  return withFallback(primary, secondary, (p) => p.fetchProtocolParams());
}

/**
 * Fetches how many blocks deep a transaction is.
 *
 * @param txHash - Transaction id as 64 hex characters.
 * @returns The status. `confirmations` is `null` when the provider has no
 *   block holding the transaction, which on its own never means it expired.
 * @throws {@link ProviderError} if no provider could answer.
 * @throws Error if `txHash` is not 64 hex characters.
 *
 * @example
 * ```ts
 * const { confirmations } = await fetchTxStatus(txId);
 * if (confirmations !== null && confirmations >= 10) settle();
 * ```
 */
export async function fetchTxStatus(txHash: string): Promise<TxStatus> {
  if (typeof txHash !== 'string' || !/^[0-9a-fA-F]{64}$/.test(txHash)) {
    throw new Error('Not a transaction hash');
  }
  const { primary, secondary } = getProviders();
  return withFallback(primary, secondary, (p) => p.fetchTxStatus(txHash.toLowerCase()));
}

/**
 * Fetches a transaction's metadata, by label, as the provider renders it in
 * JSON.
 *
 * @param txHash - Transaction id as 64 hex characters.
 * @returns The metadata, with `metadata` equal to `{}` when the transaction
 *   carries none, or `null` when the provider does not know the transaction.
 * @throws {@link ProviderError} if no provider could answer.
 * @throws Error if `txHash` is not 64 hex characters.
 *
 * @example
 * ```ts
 * const found = await fetchTxMetadata(txId);
 * const message = found?.metadata['674'];
 * ```
 */
export async function fetchTxMetadata(txHash: string): Promise<TxMetadata | null> {
  if (typeof txHash !== 'string' || !/^[0-9a-fA-F]{64}$/.test(txHash)) {
    throw new Error('Not a transaction hash');
  }
  const { primary, secondary } = getProviders();
  return withFallback(primary, secondary, (p) => p.fetchTxMetadata(txHash.toLowerCase()));
}

/** The result of {@link submitTransaction}. */
export interface SubmitTxResult {
  /**
   * - `accepted`: a node took the transaction into its mempool.
   * - `inputs_spent`: the ledger named spent inputs. The transaction may
   *   already be in a mempool or a block, or another transaction may have
   *   spent them; only a chain read tells which.
   * - `rejected`: the ledger refused the transaction for another reason.
   * - `unknown`: no provider gave an answer. The transaction may or may not
   *   have reached a node.
   */
  outcome: 'accepted' | 'inputs_spent' | 'rejected' | 'unknown';
  /** blake2b-256 of the submitted body bytes, never the id a provider returned. */
  txId: string;
  /** The provider's explanation for anything but `accepted`. */
  detail: string | null;
}

/**
 * Submits a signed transaction.
 *
 * Submitting the same bytes again is safe: a transaction can be included at
 * most once. A provider failure is reported as `unknown`, never as a refusal.
 *
 * @param txHex - The signed transaction as hex.
 * @returns The outcome and the transaction id taken from the body bytes.
 * @throws Error if `txHex` is not a serialized transaction, or no provider is
 *   configured.
 *
 * @example
 * ```ts
 * const { outcome, txId } = await submitTransaction(signedTxHex);
 * if (outcome === 'inputs_spent' || outcome === 'unknown') {
 *   // Settle by reading the chain for txId; never build a second transaction here.
 * }
 * ```
 */
export async function submitTransaction(txHex: string): Promise<SubmitTxResult> {
  const txId = transactionIdOf(txHex);
  const { primary, secondary } = getProviders();
  let result: ProviderSubmitResult;
  try {
    result = await withFallback(primary, secondary, (p) => p.submitTx(txHex.toLowerCase()));
  } catch (error) {
    return {
      outcome: 'unknown',
      txId,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (result.outcome === 'accepted') {
    return result.txId === txId
      ? { outcome: 'accepted', txId, detail: null }
      : {
          outcome: 'unknown',
          txId,
          detail: `Provider answered with transaction id ${result.txId}`,
        };
  }
  return { outcome: result.outcome, txId, detail: result.detail };
}
