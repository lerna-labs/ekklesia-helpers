/**
 * Helper for verifying transaction deposits and treasury donations.
 * Confirms that a transaction meets deposit/donation requirements and that a
 * specified stake key contributed to the transaction inputs.
 */

import { fetchTxInfo, fetchTxStatus } from './cardanoApi.js';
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
   * Earliest block time the transaction may have, as a `Date`. A transaction
   * whose block time equals it passes; an earlier one is refused with code
   * `TOO_EARLY`. Block times are whole seconds. Unset skips the time check.
   */
  notBefore?: Date;
}

/** Error result from {@link verifyDeposit}. */
export interface DepositError {
  error: string;
  /**
   * A stable code for the refusals a caller may need to tell apart:
   * `TOO_EARLY` when the block time is before `notBefore`, and
   * `TOO_FEW_CONFIRMATIONS` when the depth is below `minConfirmations`.
   * Absent for every other refusal.
   */
  code?: 'TOO_EARLY' | 'TOO_FEW_CONFIRMATIONS';
}

/**
 * Verify that a transaction meets deposit/donation requirements
 * and that a specific stake key contributed to it.
 *
 * @param txHash - Transaction hash (hex).
 * @param stakeAddr - Stake address to verify as contributor (bech32).
 * @param options - Deposit or treasury donation requirements, and optionally
 *   the minimum depth the transaction must have reached and the earliest block
 *   time it may have.
 * @returns `true` if all checks pass, or an object with an `error` message
 *   describing which requirement the transaction failed.
 * @throws {@link ProviderError} if the chain data cannot be fetched, or, when
 *   `notBefore` is set, if the transaction data carries no block time. A returned
 *   `error` therefore always means the transaction genuinely failed a check,
 *   never that we were unable to look it up — an outage must not read as a
 *   rejected deposit.
 *
 * @example
 * ```ts
 * const result = await verifyDeposit(txHash, stakeAddr, {
 *   treasuryDonation: 1_000_000,
 *   minConfirmations: 10,
 *   notBefore: vote.submissionStartDate,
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

  const { treasuryDonation, depositAddress, depositAmount, minConfirmations, notBefore } = options;
  if (
    minConfirmations !== undefined &&
    (!Number.isSafeInteger(minConfirmations) || minConfirmations < 0)
  ) {
    return { error: 'minConfirmations must be a non-negative integer' };
  }
  if (
    notBefore !== undefined &&
    !(notBefore instanceof Date && !Number.isNaN(notBefore.getTime()))
  ) {
    return { error: 'notBefore must be a valid Date' };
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
      error: 'Both depositAddress and depositAmount are required for deposit verification',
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
        error: `Treasury donation of ${actualDonation} lovelace is less than the required ${requiredDonation}`,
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
        error: `Deposit of ${totalToAddress} lovelace to ${depositAddress} is less than the required ${requiredAmount}`,
      };
    }
  }

  if (notBefore !== undefined) {
    const blockTime = tx.tx_timestamp;
    // Without a block time there is no answer to the check: never pass, never refuse.
    if (!Number.isSafeInteger(blockTime) || blockTime < 0) {
      throw new ProviderError('Cardano provider', `Transaction ${txHash} has no block time`);
    }
    if (blockTime * 1000 < notBefore.getTime()) {
      return {
        error: `Transaction block time ${new Date(blockTime * 1000).toISOString()} is before ${notBefore.toISOString()}`,
        code: 'TOO_EARLY',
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
