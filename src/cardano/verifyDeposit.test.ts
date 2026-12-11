import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { ProviderError } from './provider.js';
import { verifyDeposit } from './verifyDeposit.js';
import {
  txWithTreasuryDonation,
  txWithDeposit,
  txWithoutStakeKey,
  stakeAddr,
  depositAddr,
} from '../__fixtures__/transactions.js';

vi.mock('./cardanoApi.js', () => ({
  fetchTxInfo: vi.fn(),
  fetchTxStatus: vi.fn(),
}));

const { fetchTxInfo, fetchTxStatus } = (await import('./cardanoApi.js')) as unknown as {
  fetchTxInfo: ReturnType<typeof vi.fn>;
  fetchTxStatus: ReturnType<typeof vi.fn>;
};

describe('verifyDeposit', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fetchTxInfo.mockReset();
    fetchTxStatus.mockReset();
  });

  const validTxHash = 'abc123def456abc123def456abc123def456abc123def456abc123def456abcd';

  describe('input validation', () => {
    it('rejects missing txHash', async () => {
      const result = await verifyDeposit('', stakeAddr, { treasuryDonation: 1000000 });
      expect(result).toEqual({ error: 'Transaction hash is missing or invalid' });
    });

    it('rejects non-hex txHash', async () => {
      const result = await verifyDeposit('not-hex!', stakeAddr, { treasuryDonation: 1000000 });
      expect(result).toEqual({ error: 'Transaction hash is missing or invalid' });
    });

    it('rejects missing stakeAddr', async () => {
      const result = await verifyDeposit(validTxHash, '', { treasuryDonation: 1000000 });
      expect(result).toEqual({ error: 'Stake address is missing' });
    });

    it('rejects when no options provided', async () => {
      const result = await verifyDeposit(validTxHash, stakeAddr);
      expect(result).toEqual({
        error: 'At least one of treasuryDonation or depositAddress/depositAmount must be provided',
      });
    });

    it('rejects incomplete deposit options (address only)', async () => {
      const result = await verifyDeposit(validTxHash, stakeAddr, { depositAddress: depositAddr });
      expect(result).toEqual({
        error: 'Both depositAddress and depositAmount are required for deposit verification',
      });
    });

    it('rejects incomplete deposit options (amount only)', async () => {
      const result = await verifyDeposit(validTxHash, stakeAddr, { depositAmount: 1000000 });
      expect(result).toEqual({
        error: 'Both depositAddress and depositAmount are required for deposit verification',
      });
    });
  });

  describe('treasury donation', () => {
    it('returns error when tx not found', async () => {
      fetchTxInfo.mockResolvedValueOnce(null);
      const result = await verifyDeposit(validTxHash, stakeAddr, { treasuryDonation: 1000000 });
      expect(result).toEqual({ error: 'Transaction not found' });
    });

    it('returns error when stake key not in inputs', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithoutStakeKey);
      const result = await verifyDeposit(validTxHash, stakeAddr, { treasuryDonation: 1000000 });
      expect(result).toEqual({
        error: 'The specified stake key did not contribute to this transaction',
      });
    });

    it('returns true when donation meets requirement', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithTreasuryDonation);
      const result = await verifyDeposit(validTxHash, stakeAddr, { treasuryDonation: 5000000 });
      expect(result).toBe(true);
    });

    it('returns true when donation exceeds requirement', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithTreasuryDonation);
      const result = await verifyDeposit(validTxHash, stakeAddr, { treasuryDonation: 1000000 });
      expect(result).toBe(true);
    });

    it('returns error when donation below requirement', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithTreasuryDonation);
      const result = await verifyDeposit(validTxHash, stakeAddr, { treasuryDonation: 10000000 });
      expect(result).toEqual({
        error: expect.stringContaining('less than the required'),
      });
    });

    it('returns error when donation is null', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithDeposit); // treasury_donation is null
      const result = await verifyDeposit(validTxHash, stakeAddr, { treasuryDonation: 1000000 });
      expect(result).toEqual({
        error: expect.stringContaining('less than the required'),
      });
    });
  });

  describe('deposit to address', () => {
    it('returns true when deposit meets requirement', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithDeposit);
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        depositAddress: depositAddr,
        depositAmount: 15000000,
      });
      expect(result).toBe(true);
    });

    it('returns error when deposit below requirement', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithDeposit);
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        depositAddress: depositAddr,
        depositAmount: 20000000,
      });
      expect(result).toEqual({
        error: expect.stringContaining('less than the required'),
      });
    });

    it('sums multiple outputs to target address', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithDeposit);
      // txWithDeposit has two outputs to depositAddr: 10000000 + 5000000 = 15000000
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        depositAddress: depositAddr,
        depositAmount: 15000000,
      });
      expect(result).toBe(true);
    });

    it('returns error when no outputs to target address', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithDeposit);
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        depositAddress: 'addr1qxnonexistent',
        depositAmount: 1000000,
      });
      expect(result).toEqual({
        error: expect.stringContaining('less than the required'),
      });
    });
  });

  describe('combined checks', () => {
    it('returns true when both treasury and deposit pass', async () => {
      const combinedTx = {
        ...txWithDeposit,
        treasury_donation: '5000000',
      };
      fetchTxInfo.mockResolvedValueOnce(combinedTx);
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        treasuryDonation: 5000000,
        depositAddress: depositAddr,
        depositAmount: 10000000,
      });
      expect(result).toBe(true);
    });

    it('returns error when treasury passes but deposit fails', async () => {
      const combinedTx = {
        ...txWithDeposit,
        treasury_donation: '5000000',
      };
      fetchTxInfo.mockResolvedValueOnce(combinedTx);
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        treasuryDonation: 5000000,
        depositAddress: depositAddr,
        depositAmount: 99999999,
      });
      expect(result).toEqual({
        error: expect.stringContaining('less than the required'),
      });
    });
  });

  describe('minimum confirmations', () => {
    it('does not ask for the depth when minConfirmations is unset or 0', async () => {
      fetchTxInfo.mockResolvedValue(txWithTreasuryDonation);
      expect(await verifyDeposit(validTxHash, stakeAddr, { treasuryDonation: 5000000 })).toBe(true);
      expect(
        await verifyDeposit(validTxHash, stakeAddr, {
          treasuryDonation: 5000000,
          minConfirmations: 0,
        }),
      ).toBe(true);
      expect(fetchTxStatus).not.toHaveBeenCalled();
    });

    it('passes when the transaction is deep enough', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithTreasuryDonation);
      fetchTxStatus.mockResolvedValueOnce({ txHash: validTxHash, confirmations: 10 });
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        treasuryDonation: 5000000,
        minConfirmations: 10,
      });
      expect(result).toBe(true);
      expect(fetchTxStatus).toHaveBeenCalledWith(validTxHash);
    });

    it('fails when the transaction is not deep enough', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithTreasuryDonation);
      fetchTxStatus.mockResolvedValueOnce({ txHash: validTxHash, confirmations: 3 });
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        treasuryDonation: 5000000,
        minConfirmations: 10,
      });
      expect(result).toEqual({
        error: 'Transaction has 3 confirmations; 10 are required',
        code: 'TOO_FEW_CONFIRMATIONS',
      });
    });

    it('fails when the provider reports no depth', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithTreasuryDonation);
      fetchTxStatus.mockResolvedValueOnce({ txHash: validTxHash, confirmations: null });
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        treasuryDonation: 5000000,
        minConfirmations: 1,
      });
      expect(result).toEqual({
        error: 'Transaction has no confirmations; 1 are required',
        code: 'TOO_FEW_CONFIRMATIONS',
      });
    });

    it('does not ask for the depth when an earlier check fails', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithTreasuryDonation);
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        treasuryDonation: 99999999,
        minConfirmations: 1,
      });
      expect(result).toEqual({ error: expect.stringContaining('less than the required') });
      expect(fetchTxStatus).not.toHaveBeenCalled();
    });

    it('propagates a provider failure instead of reading it as shallow', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithTreasuryDonation);
      fetchTxStatus.mockRejectedValueOnce(new Error('Koios: POST /tx_status failed'));
      await expect(
        verifyDeposit(validTxHash, stakeAddr, { treasuryDonation: 5000000, minConfirmations: 1 }),
      ).rejects.toThrow('POST /tx_status failed');
    });

    it.each([-1, 1.5, Number.NaN])('rejects minConfirmations %s', async (value) => {
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        treasuryDonation: 5000000,
        minConfirmations: value,
      });
      expect(result).toEqual({ error: 'minConfirmations must be a non-negative integer' });
      expect(fetchTxInfo).not.toHaveBeenCalled();
    });
  });

  describe('not-before time', () => {
    // txWithTreasuryDonation is in a block made at 1_700_000_000 (2023-11-14T22:13:20Z).
    const blockTime = new Date(1_700_000_000 * 1000);

    it('passes a transaction whose block time equals the floor', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithTreasuryDonation);
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        treasuryDonation: 5000000,
        notBefore: blockTime,
      });
      expect(result).toBe(true);
    });

    it('passes a transaction made after the floor', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithTreasuryDonation);
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        treasuryDonation: 5000000,
        notBefore: new Date(blockTime.getTime() - 1),
      });
      expect(result).toBe(true);
    });

    it('refuses a transaction made before the floor with TOO_EARLY', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithTreasuryDonation);
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        treasuryDonation: 5000000,
        notBefore: new Date(blockTime.getTime() + 1),
      });
      expect(result).toEqual({
        error: 'Transaction block time 2023-11-14T22:13:20.000Z is before 2023-11-14T22:13:20.001Z',
        code: 'TOO_EARLY',
      });
    });

    it('does not check the time when the option is absent', async () => {
      fetchTxInfo.mockResolvedValueOnce({ ...txWithTreasuryDonation, tx_timestamp: undefined });
      const result = await verifyDeposit(validTxHash, stakeAddr, { treasuryDonation: 5000000 });
      expect(result).toBe(true);
    });

    it.each([
      ['no block time', undefined],
      ['a null block time', null],
      ['a block time that is not a number', '1700000000'],
    ])('throws a ProviderError, never a verdict, for %s', async (_name, value) => {
      fetchTxInfo.mockResolvedValueOnce({ ...txWithTreasuryDonation, tx_timestamp: value });
      await expect(
        verifyDeposit(validTxHash, stakeAddr, { treasuryDonation: 5000000, notBefore: blockTime }),
      ).rejects.toBeInstanceOf(ProviderError);
    });

    it('refuses a transaction not yet in a block as not found', async () => {
      fetchTxInfo.mockResolvedValueOnce(null);
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        treasuryDonation: 5000000,
        notBefore: blockTime,
      });
      expect(result).toEqual({ error: 'Transaction not found' });
    });

    it('checks the time before asking for the depth', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithTreasuryDonation);
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        treasuryDonation: 5000000,
        notBefore: new Date(blockTime.getTime() + 1_000),
        minConfirmations: 1,
      });
      expect(result).toMatchObject({ code: 'TOO_EARLY' });
      expect(fetchTxStatus).not.toHaveBeenCalled();
    });

    it.each([
      ['an invalid Date', new Date(Number.NaN)],
      ['a string', '2026-12-11T00:00:00Z'],
      ['a number', 1_700_000_000],
    ])('rejects notBefore given as %s', async (_name, value) => {
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        treasuryDonation: 5000000,
        notBefore: value as Date,
      });
      expect(result).toEqual({ error: 'notBefore must be a valid Date' });
      expect(fetchTxInfo).not.toHaveBeenCalled();
    });
  });
});
