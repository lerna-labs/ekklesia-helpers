/**
 * Cardano data provider abstraction.
 *
 * Defines a common interface for querying Cardano blockchain data,
 * with implementations for Koios and Blockfrost APIs.
 *
 * @module cardano/provider
 */

import type { CalidusKey, DrepInfo, TxInfo } from './cardanoApi.js';

/** Stake pool metadata. */
export interface PoolMetadata {
  pool_id: string;
  ticker: string | null;
  name: string | null;
  description: string | null;
  homepage: string | null;
  /**
   * Off-chain metadata URL registered on-chain. Present when the operator
   * declared one, regardless of whether the upstream provider was able to
   * fetch + parse it. May be used by callers (or {@link fetchPoolMetadata})
   * to attempt direct recovery when `ticker`/`name` are null.
   */
  meta_url: string | null;
}

/** Registration state of a stake pool. */
export interface PoolStatus {
  pool_id: string;
  /**
   * `retiring` means a retirement certificate takes effect at the start of
   * `retiring_epoch`, which has not begun, so the pool is still registered.
   * `retired` means that epoch has begun.
   */
  pool_status: 'registered' | 'retiring' | 'retired';
  /** Epoch in which the latest retirement takes effect, or `null` if none is pending or effective. */
  retiring_epoch: number | null;
}

/** A native asset held in an output. */
export interface ChainAsset {
  /** Policy id, 28 bytes as hex. */
  policyId: string;
  /** Asset name as hex; empty for the empty name. */
  assetName: string;
  quantity: bigint;
}

/** A transaction output as the chain reports it, looked up by its reference. */
export interface ChainUtxo {
  /** Id of the transaction that created the output, as hex. */
  txHash: string;
  /** Index of the output within that transaction. */
  index: number;
  /** Bech32 address the output sits at. */
  address: string;
  lovelace: bigint;
  assets: ChainAsset[];
  /** Datum hash as hex, or `null`. */
  datumHash: string | null;
  /** Inline datum as hex CBOR, or `null`. */
  inlineDatum: string | null;
  /** Hash of a reference script the output carries, as hex, or `null`. */
  referenceScriptHash: string | null;
  /**
   * `true` once a transaction in a block has spent the output. A spend that
   * is only in a mempool is not seen.
   */
  spent: boolean;
}

/** The provider's latest block. */
export interface ChainTip {
  /** Block hash as hex. */
  hash: string;
  /** Absolute slot of the block. */
  slot: number;
  /** Block number. */
  blockHeight: number;
  epochNo: number;
  /** Block time in Unix seconds. */
  time: number;
}

/** The protocol parameters a transaction without scripts is priced and sized by. */
export interface ProtocolParams {
  /** Epoch the parameters are in force for. */
  epochNo: number;
  /** Lovelace per byte of transaction (`txFeePerByte`). */
  minFeeA: bigint;
  /** Fixed lovelace per transaction (`txFeeFixed`). */
  minFeeB: bigint;
  /** Lovelace per byte of output for the minimum ada rule (`utxoCostPerByte`). */
  coinsPerUtxoByte: bigint;
  /** Largest transaction, in bytes. */
  maxTxSize: number;
  /** Largest serialized value of one output, in bytes. */
  maxValueSize: number;
}

/** How deep a transaction is, as the provider sees the chain. */
export interface TxStatus {
  txHash: string;
  /**
   * Blocks made after the block holding the transaction, so `0` means it is
   * in the provider's tip block. `null` means the provider has no block
   * holding it: never seen, still in a mempool, dropped, rolled back, or not
   * yet indexed all read the same, so `null` alone never means expired.
   */
  confirmations: number | null;
}

/** A transaction's metadata as the provider gives it in JSON. */
export interface TxMetadata {
  txHash: string;
  /**
   * The metadata by label, keyed by the label in decimal. `{}` means the
   * transaction carries none. Each value is the provider's JSON rendering of
   * that label's metadata, or `null` when it gave none.
   */
  metadata: Record<string, unknown>;
}

/** What a provider made of a submission it answered. */
export type ProviderSubmitResult =
  | { outcome: 'accepted'; txId: string }
  | { outcome: 'inputs_spent'; detail: string }
  | { outcome: 'rejected'; detail: string };

/**
 * Ledger refusals meaning some or all of a transaction's inputs are already
 * spent. A node refuses a transaction it already holds or has included with
 * the first, so neither says whether this transaction landed.
 */
const SPENT_INPUT_MARKERS = ['All inputs are spent', 'BadInputsUTxO'];

/** Longest provider refusal text kept in a result. */
const REFUSAL_MAX_CHARS = 2_000;

/**
 * Classifies the body of a submission the provider refused with HTTP 400.
 *
 * @param detail - The refusal text.
 * @returns `inputs_spent` when the ledger named spent inputs, else `rejected`.
 */
export function classifySubmitRefusal(detail: string): ProviderSubmitResult {
  const text = detail.trim().slice(0, REFUSAL_MAX_CHARS);
  return SPENT_INPUT_MARKERS.some((marker) => text.includes(marker))
    ? { outcome: 'inputs_spent', detail: text }
    : { outcome: 'rejected', detail: text };
}

/** A `txhash#index` reference, split. */
export interface UtxoRef {
  txHash: string;
  index: number;
}

/**
 * Parses a `txhash#index` reference.
 *
 * @param ref - The reference.
 * @returns The lowercase hash and the index, or `null` if it is not one.
 */
export function parseUtxoRef(ref: unknown): UtxoRef | null {
  if (typeof ref !== 'string') return null;
  const match = /^([0-9a-fA-F]{64})#(0|[1-9][0-9]{0,4})$/.exec(ref);
  if (!match) return null;
  const index = Number(match[2]);
  // An output index is a 16-bit unsigned integer on the ledger.
  if (index > 0xffff) return null;
  return { txHash: match[1].toLowerCase(), index };
}

/** Thrown when a provider does not support a given operation. */
export class UnsupportedOperationError extends Error {
  constructor(provider: string, operation: string) {
    super(`${provider} does not support ${operation}`);
    this.name = 'UnsupportedOperationError';
  }
}

/**
 * Thrown when a provider encounters a network or server error.
 *
 * This is the transient case: a timeout, a connection failure, or a 5xx. The
 * request is worth retrying as-is. The two subclasses below carve out the
 * failures where retrying alone will not help, so callers can tell "try again"
 * from "someone needs to do something".
 */
export class ProviderError extends Error {
  constructor(
    public readonly provider: string,
    message: string,
    public readonly cause?: unknown,
    /** HTTP status that caused this, when the failure came from a response. */
    public readonly status?: number,
  ) {
    super(`[${provider}] ${message}`);
    this.name = 'ProviderError';
  }
}

/**
 * Thrown when the provider rejected our credentials.
 *
 * Covers an expired subscription, an unrecognised or malformed token, and a
 * banned client. Retrying is pointless until an operator rotates or renews the
 * key, so callers should surface this rather than fold it into generic backoff.
 *
 * Extends {@link ProviderError}, so existing `instanceof ProviderError` checks
 * continue to catch it.
 */
export class ProviderAuthError extends ProviderError {
  constructor(provider: string, message: string, status?: number, cause?: unknown) {
    super(provider, message, cause, status);
    this.name = 'ProviderAuthError';
  }
}

/**
 * Thrown when the provider is throttling us or the plan's quota is exhausted.
 *
 * Retrying helps, but only after waiting. Where the provider sent a
 * `Retry-After` header its value is exposed as {@link retryAfterSeconds} so
 * callers can honour it instead of guessing a backoff.
 *
 * Extends {@link ProviderError}, so existing `instanceof ProviderError` checks
 * continue to catch it.
 */
export class ProviderRateLimitError extends ProviderError {
  constructor(
    provider: string,
    message: string,
    status?: number,
    /** Seconds to wait, from the `Retry-After` header, when the provider sent one. */
    public readonly retryAfterSeconds?: number,
    cause?: unknown,
  ) {
    super(provider, message, cause, status);
    this.name = 'ProviderRateLimitError';
  }
}

/**
 * Upper bound on how much of an error response body is folded into a message.
 *
 * Providers explain auth failures in a short plain text line; this is generous
 * enough for those while keeping a stray HTML error page out of the logs.
 */
const ERROR_BODY_MAX_CHARS = 200;

/**
 * Statuses that mean our credentials were rejected.
 *
 * `401` and `403` are the usual pair. Blockfrost also uses `418` for a banned
 * client, which likewise needs an operator rather than a retry.
 */
const AUTH_STATUSES = new Set([401, 403, 418]);

/**
 * Statuses that mean we are being throttled.
 *
 * `429` is standard. Blockfrost uses `402` for a project that has exhausted its
 * daily request allowance, which is the same "wait, then retry" shape rather
 * than a credential problem.
 */
const RATE_LIMIT_STATUSES = new Set([402, 429]);

/**
 * Builds the right {@link ProviderError} subclass for a failed HTTP response.
 *
 * Reads a bounded slice of the body into the message. Providers say precisely
 * what went wrong there and the status alone often cannot distinguish the
 * cases: Koios answers `403` for an expired subscription, an unrecognised
 * token, and a malformed one alike, and only the body tells them apart.
 *
 * Never throws; a body that cannot be read is simply omitted.
 *
 * @param provider - Name of the provider that failed.
 * @param context - What was being attempted, e.g. `POST /tx_info`.
 * @param response - The non-2xx response.
 * @returns A {@link ProviderAuthError}, {@link ProviderRateLimitError}, or
 *   plain {@link ProviderError} depending on the status.
 */
export async function errorFromResponse(
  provider: string,
  context: string,
  response: Response,
): Promise<ProviderError> {
  let detail = '';
  try {
    const body = (await response.text()).trim().replace(/\s+/g, ' ');
    if (body) {
      detail =
        body.length > ERROR_BODY_MAX_CHARS ? `${body.slice(0, ERROR_BODY_MAX_CHARS)}...` : body;
    }
  } catch {
    /* body unreadable; the status alone still beats nothing */
  }

  const status = response.status;
  const message = `${context} failed: HTTP ${status}${detail ? ` ${detail}` : ''}`;

  if (AUTH_STATUSES.has(status)) {
    return new ProviderAuthError(provider, message, status);
  }
  if (RATE_LIMIT_STATUSES.has(status)) {
    const header = response.headers?.get?.('retry-after');
    const parsed = header ? Number(header) : NaN;
    return new ProviderRateLimitError(
      provider,
      message,
      status,
      Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined,
    );
  }
  return new ProviderError(provider, message, undefined, status);
}

/**
 * Common interface for Cardano blockchain data providers.
 *
 * Implementations may throw {@link UnsupportedOperationError} for operations
 * they do not support, or {@link ProviderError} for network/server failures.
 */
export interface CardanoProvider {
  readonly name: string;

  /** Fetch transaction info including inputs and outputs. */
  fetchTxInfo(txHash: string): Promise<TxInfo | null>;

  /** Fetch script information by hex-encoded script hash. */
  fetchScript(scriptHash: string): Promise<Record<string, unknown> | false>;

  /** Fetch pool metadata by bech32 pool ID. */
  fetchPoolMetadata(poolBech32: string): Promise<PoolMetadata | null>;

  /** Fetch a pool's registration state by bech32 pool ID; `null` if it was never registered. */
  fetchPoolStatus(poolBech32: string): Promise<PoolStatus | null>;

  /** Fetch DRep info for given DRep IDs. */
  fetchDrepInfo(drepIds: string[]): Promise<DrepInfo[]>;

  /** Fetch the latest Calidus key for a stake pool. */
  fetchCalidusKey(poolBech32: string): Promise<CalidusKey | null>;

  /**
   * Fetch every Cardano handle held by an address.
   *
   * Implementations must return a deterministically ordered list so repeated
   * lookups for the same address agree. Where the holder has designated a
   * default handle, it comes first.
   */
  fetchHandles(address: string): Promise<string[]>;
}

/**
 * A {@link CardanoProvider} that also reads chain state and submits
 * transactions. The built-in Koios and Blockfrost providers implement it.
 */
export interface CardanoChainProvider extends CardanoProvider {
  /**
   * Look up outputs by `txhash#index` reference. A reference the provider does
   * not know is left out of the result; a provider failure throws.
   */
  fetchUtxos(refs: string[]): Promise<ChainUtxo[]>;

  /** Fetch the provider's latest block. */
  fetchTip(): Promise<ChainTip>;

  /** Fetch the protocol parameters of the current epoch. */
  fetchProtocolParams(): Promise<ProtocolParams>;

  /** Fetch how many blocks deep a transaction is. */
  fetchTxStatus(txHash: string): Promise<TxStatus>;

  /**
   * Fetch a transaction's metadata. `null` when the provider does not know the
   * transaction; a provider failure throws.
   */
  fetchTxMetadata(txHash: string): Promise<TxMetadata | null>;

  /**
   * Submit a serialized transaction given as hex. Resolves with what the
   * provider answered; throws when it gave no answer.
   */
  submitTx(txHex: string): Promise<ProviderSubmitResult>;
}

/**
 * Returns `true` if the error should trigger a fallback to the secondary provider.
 *
 * @param error - The caught error.
 * @returns Whether to retry with the fallback provider.
 */
export function shouldFallback(error: unknown): boolean {
  if (error instanceof UnsupportedOperationError) return true;
  if (error instanceof ProviderError) return true;
  return false;
}

/**
 * Try an operation on the primary provider, falling back to the secondary on
 * retryable errors.
 *
 * @param primary - The preferred provider.
 * @param secondary - The fallback provider, if configured.
 * @param operation - A function that calls a provider method.
 * @returns The result from whichever provider succeeds.
 */
export async function withFallback<T, P extends CardanoProvider = CardanoProvider>(
  primary: P,
  secondary: P | null,
  operation: (provider: P) => Promise<T>,
): Promise<T> {
  try {
    return await operation(primary);
  } catch (error) {
    if (secondary && shouldFallback(error)) {
      console.error(
        `${primary.name} failed, falling back to ${secondary.name}:`,
        error instanceof Error ? error.message : error,
      );
      return operation(secondary);
    }
    throw error;
  }
}
