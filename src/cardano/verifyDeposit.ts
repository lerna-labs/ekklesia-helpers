/**
 * Helper for verifying transaction deposits and treasury donations.
 * Confirms that a transaction meets deposit/donation requirements and that a
 * specified stake key contributed to the transaction inputs.
 */

import { fetchTxInfo, fetchTxMetadata, fetchTxStatus } from './cardanoApi.js';
import { readRecord } from './chainParse.js';
import { DEPOSIT_MESSAGE_LABEL } from './depositTx.js';
import { ProviderError } from './provider.js';

const regExpHex = /^[0-9a-fA-F]+$/;

/** Options for {@link verifyDeposit}. */
export interface DepositOptions {
  /** Minimum treasury donation in lovelace. */
  treasuryDonation?: string | number | bigint;
  /** Address that should receive the deposit (bech32). */
  depositAddress?: string;
  /** Required deposit amount in lovelace. */
  depositAmount?: string | number | bigint;
  /**
   * Minimum depth: blocks made after the block holding the transaction, as
   * {@link fetchTxStatus} counts them. Unset or `0` skips the depth check.
   */
  minConfirmations?: number;
  /**
   * First slot of the window: a transaction in a block at a lower slot is
   * refused with code `TOO_EARLY`. Unset skips this bound.
   */
  invalidBefore?: number;
  /**
   * Last slot of the window: a transaction in a block at a higher slot is
   * refused with code `TOO_LATE`. Unset skips this bound.
   */
  invalidHereafter?: number;
  /**
   * The message identifier from `depositCode`. The transaction must carry metadata
   * label 674 whose `msg` is an array of strings ending in exactly this code;
   * anything else is refused with code `DEPOSIT_CODE_MISMATCH`. Unset skips
   * the check.
   */
  depositCode?: string;
}

/** Error result from {@link verifyDeposit}. */
export interface DepositError {
  error: string;
  /**
   * A stable code for the refusals a caller may need to tell apart:
   * `TOO_EARLY` when the block's slot is below `invalidBefore`, `TOO_LATE`
   * when it is above `invalidHereafter`, `DEPOSIT_CODE_MISMATCH` when
   * the message does not end in `depositCode`, and `TOO_FEW_CONFIRMATIONS`
   * when the depth is below `minConfirmations`. Absent for every other
   * refusal.
   */
  code?: 'TOO_EARLY' | 'TOO_LATE' | 'DEPOSIT_CODE_MISMATCH' | 'TOO_FEW_CONFIRMATIONS';
}

/**
 * Verify that a transaction meets deposit/donation requirements
 * and that a specific stake key contributed to it.
 *
 * The window is checked on the slot of the block holding the transaction: it
 * passes when `invalidBefore <= slot <= invalidHereafter`.
 *
 * The code check follows CIP-20 (Specification, and Handling ill-formed 674
 * metadata): label 674 holds a map whose `msg` key is an array of strings,
 * and other keys in that map are ignored.
 *
 * @param txHash - Transaction hash (hex).
 * @param stakeAddr - Stake address to verify as contributor (bech32).
 * @param options - Deposit or treasury donation requirements, and optionally
 *   a window in slots, a message identifier the message must end in, and the minimum
 *   depth the transaction must have reached.
 * @returns `true` if all checks pass, or an object with an `error` message
 *   describing which requirement the transaction failed.
 * @throws {@link ProviderError} if the chain data cannot be fetched, if a
 *   window bound is set and the transaction data carries no slot, or if
 *   `depositCode` is set and the provider cannot say what metadata the
 *   transaction carries. A returned `error` therefore always means the
 *   transaction genuinely failed a check,
 *   never that we were unable to look it up — an outage must not read as a
 *   rejected transaction.
 *
 * @example
 * ```ts
 * const result = await verifyDeposit(txHash, stakeAddr, {
 *   treasuryDonation: 1_000_000,
 *   invalidBefore: timeToSlot(vote.opensAt, 'mainnet'),
 *   invalidHereafter: timeToSlot(vote.closesAt, 'mainnet'),
 *   depositCode: depositCode(instanceId, voteId),
 *   minConfirmations: 10,
 * });
 * if (result !== true) console.error(result.error);
 * ```
 */
export async function verifyDeposit(
  txHash: string,
  stakeAddr: string,
  options: DepositOptions = {},
): Promise<true | DepositError> {
  if (!txHash || !regExpHex.test(txHash)) {
    return { error: 'Transaction hash is missing or invalid' };
  }

  if (!stakeAddr) {
    return { error: 'Stake address is missing' };
  }

  const {
    treasuryDonation,
    depositAddress,
    depositAmount,
    minConfirmations,
    invalidBefore,
    invalidHereafter,
    depositCode,
  } = options;
  for (const [name, value] of [
    ['minConfirmations', minConfirmations],
    ['invalidBefore', invalidBefore],
    ['invalidHereafter', invalidHereafter],
  ] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      return { error: `${name} must be a non-negative integer` };
    }
  }
  if (
    invalidBefore !== undefined &&
    invalidHereafter !== undefined &&
    invalidBefore > invalidHereafter
  ) {
    return { error: 'invalidBefore must not be above invalidHereafter' };
  }
  if (depositCode !== undefined && !/^[0-9a-f]{64}$/.test(depositCode)) {
    return { error: 'depositCode must be 64 lowercase hex characters' };
  }
  const hasTreasuryCheck = treasuryDonation != null;
  const hasDepositCheck = depositAddress != null || depositAmount != null;

  if (!hasTreasuryCheck && !hasDepositCheck) {
    return {
      error: 'At least one of treasuryDonation or depositAddress/depositAmount must be provided',
    };
  }

  if (hasDepositCheck && (!depositAddress || depositAmount == null)) {
    return {
      error:
        'Both depositAddress and depositAmount are required to check the outputs of the transaction',
    };
  }

  const tx = await fetchTxInfo(txHash);
  if (!tx) {
    return { error: 'Transaction not found' };
  }

  // Verify the stake key contributed to the transaction inputs
  const stakeKeyInInputs = tx.inputs?.some((input) => input.stake_addr === stakeAddr);

  if (!stakeKeyInInputs) {
    return { error: 'The specified stake key did not contribute to this transaction' };
  }

  // Treasury donation check
  if (hasTreasuryCheck) {
    const actualDonation = tx.treasury_donation ? BigInt(tx.treasury_donation) : 0n;
    const requiredDonation = BigInt(treasuryDonation);

    if (actualDonation < requiredDonation) {
      return {
        error: `The transaction's treasury donation is ${actualDonation} lovelace, less than the required ${requiredDonation}`,
      };
    }
  }

  // Deposit to address check
  if (hasDepositCheck) {
    const totalToAddress = (tx.outputs || [])
      .filter((output) => output.payment_addr?.bech32 === depositAddress)
      .reduce((sum, output) => sum + BigInt(output.value), 0n);

    const requiredAmount = BigInt(depositAmount!);

    if (totalToAddress < requiredAmount) {
      return {
        error: `The transaction sends ${totalToAddress} lovelace to ${depositAddress}, less than the required ${requiredAmount}`,
      };
    }
  }

  if (invalidBefore !== undefined || invalidHereafter !== undefined) {
    const slot = tx.absolute_slot;
    // Without a slot there is no answer to the check: never pass, never refuse.
    if (slot === undefined || !Number.isSafeInteger(slot) || slot < 0) {
      throw new ProviderError('Cardano provider', `Transaction ${txHash} has no slot`);
    }
    if (invalidBefore !== undefined && slot < invalidBefore) {
      return {
        error: `Transaction is in slot ${slot}, before slot ${invalidBefore}`,
        code: 'TOO_EARLY',
      };
    }
    if (invalidHereafter !== undefined && slot > invalidHereafter) {
      return {
        error: `Transaction is in slot ${slot}, after slot ${invalidHereafter}`,
        code: 'TOO_LATE',
      };
    }
  }

  if (depositCode !== undefined) {
    const found = await fetchTxMetadata(txHash);
    // A provider that does not know the transaction it just found gives no answer.
    if (!found) {
      throw new ProviderError('Cardano provider', `Transaction ${txHash} has no metadata answer`);
    }
    const msg = readRecord(found.metadata[String(DEPOSIT_MESSAGE_LABEL)])?.msg;
    if (
      !Array.isArray(msg) ||
      !msg.every((line) => typeof line === 'string') ||
      msg[msg.length - 1] !== depositCode
    ) {
      return {
        error: `Transaction message does not end in the message identifier ${depositCode}`,
        code: 'DEPOSIT_CODE_MISMATCH',
      };
    }
  }

  if (minConfirmations) {
    const { confirmations } = await fetchTxStatus(txHash);
    if (confirmations === null || confirmations < minConfirmations) {
      return {
        error: `Transaction has ${confirmations ?? 'no'} confirmations; ${minConfirmations} are required`,
        code: 'TOO_FEW_CONFIRMATIONS',
      };
    }
  }

  return true;
}
