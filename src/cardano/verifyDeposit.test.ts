import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { ProviderError } from './provider.js';
import { verifyDeposit, type DepositError } from './verifyDeposit.js';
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
  fetchTxMetadata: vi.fn(),
}));

const { fetchTxInfo, fetchTxStatus, fetchTxMetadata } =
  (await import('./cardanoApi.js')) as unknown as {
    fetchTxInfo: ReturnType<typeof vi.fn>;
    fetchTxStatus: ReturnType<typeof vi.fn>;
    fetchTxMetadata: ReturnType<typeof vi.fn>;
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
    fetchTxMetadata.mockReset();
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
        error:
          'Both depositAddress and depositAmount are required to check the outputs of the transaction',
      });
    });

    it('rejects incomplete deposit options (amount only)', async () => {
      const result = await verifyDeposit(validTxHash, stakeAddr, { depositAmount: 1000000 });
      expect(result).toEqual({
        error:
          'Both depositAddress and depositAmount are required to check the outputs of the transaction',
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
        error: expect.stringMatching(
          /^The transaction's treasury donation is \d+ lovelace, less than the required 10000000$/,
        ),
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
        error: expect.stringMatching(
          /^The transaction sends \d+ lovelace to .+, less than the required 20000000$/,
        ),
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

  describe('slot window', () => {
    const ib = 141_300_000;
    const ih = 141_400_000;
    const inSlot = (slot: unknown): unknown => ({ ...txWithTreasuryDonation, absolute_slot: slot });
    const verify = (window: {
      invalidBefore?: number;
      invalidHereafter?: number;
    }): Promise<true | DepositError> =>
      verifyDeposit(validTxHash, stakeAddr, { treasuryDonation: 5000000, ...window });

    it('passes a transaction in the window start slot', async () => {
      fetchTxInfo.mockResolvedValueOnce(inSlot(ib));
      expect(await verify({ invalidBefore: ib, invalidHereafter: ih })).toBe(true);
    });

    it('refuses a transaction one slot before the window with TOO_EARLY', async () => {
      fetchTxInfo.mockResolvedValueOnce(inSlot(ib - 1));
      expect(await verify({ invalidBefore: ib, invalidHereafter: ih })).toEqual({
        error: `Transaction is in slot ${ib - 1}, before slot ${ib}`,
        code: 'TOO_EARLY',
      });
    });

    it('passes a transaction one slot before the window end', async () => {
      fetchTxInfo.mockResolvedValueOnce(inSlot(ih - 1));
      expect(await verify({ invalidBefore: ib, invalidHereafter: ih })).toBe(true);
    });

    it('passes a transaction in the window end slot', async () => {
      fetchTxInfo.mockResolvedValueOnce(inSlot(ih));
      expect(await verify({ invalidBefore: ib, invalidHereafter: ih })).toBe(true);
    });

    it('refuses a transaction one slot after the window end with TOO_LATE', async () => {
      fetchTxInfo.mockResolvedValueOnce(inSlot(ih + 1));
      expect(await verify({ invalidBefore: ib, invalidHereafter: ih })).toEqual({
        error: `Transaction is in slot ${ih + 1}, after slot ${ih}`,
        code: 'TOO_LATE',
      });
    });

    it('checks each bound on its own', async () => {
      fetchTxInfo.mockResolvedValueOnce(inSlot(ib - 1));
      expect(await verify({ invalidHereafter: ih })).toBe(true);
      fetchTxInfo.mockResolvedValueOnce(inSlot(ih + 1));
      expect(await verify({ invalidBefore: ib })).toBe(true);
      fetchTxInfo.mockResolvedValueOnce(inSlot(ib - 1));
      expect(await verify({ invalidBefore: ib })).toMatchObject({ code: 'TOO_EARLY' });
      fetchTxInfo.mockResolvedValueOnce(inSlot(ih + 1));
      expect(await verify({ invalidHereafter: ih })).toMatchObject({ code: 'TOO_LATE' });
    });

    it('does not need a slot when neither bound is set', async () => {
      fetchTxInfo.mockResolvedValueOnce(inSlot(undefined));
      expect(await verify({})).toBe(true);
    });

    it.each([
      ['no slot', undefined],
      ['a null slot', null],
      ['a slot that is not a number', '141300000'],
      ['a negative slot', -1],
      ['a fractional slot', 1.5],
    ])('throws a ProviderError, never a verdict, for %s', async (_name, value) => {
      fetchTxInfo.mockResolvedValueOnce(inSlot(value));
      await expect(verify({ invalidBefore: ib })).rejects.toBeInstanceOf(ProviderError);
    });

    it('refuses a transaction not yet in a block as not found', async () => {
      fetchTxInfo.mockResolvedValueOnce(null);
      expect(await verify({ invalidBefore: ib })).toEqual({ error: 'Transaction not found' });
    });

    it('checks the window before asking for the depth', async () => {
      fetchTxInfo.mockResolvedValueOnce(inSlot(ib - 1));
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        treasuryDonation: 5000000,
        invalidBefore: ib,
        minConfirmations: 1,
      });
      expect(result).toMatchObject({ code: 'TOO_EARLY' });
      expect(fetchTxStatus).not.toHaveBeenCalled();
    });

    it.each([
      ['invalidBefore', { invalidBefore: -1 }],
      ['invalidBefore', { invalidBefore: 1.5 }],
      ['invalidHereafter', { invalidHereafter: Number.NaN }],
      ['invalidHereafter', { invalidHereafter: '141400000' as unknown as number }],
    ])('rejects a bad %s', async (name, window) => {
      expect(await verify(window)).toEqual({ error: `${name} must be a non-negative integer` });
      expect(fetchTxInfo).not.toHaveBeenCalled();
    });

    it('rejects an inverted window', async () => {
      expect(await verify({ invalidBefore: ib + 1, invalidHereafter: ib })).toEqual({
        error: 'invalidBefore must not be above invalidHereafter',
      });
      expect(fetchTxInfo).not.toHaveBeenCalled();
    });

    it('treats equal bounds as a window of one slot', async () => {
      const one = { invalidBefore: ib, invalidHereafter: ib };
      fetchTxInfo.mockResolvedValueOnce(inSlot(ib));
      expect(await verify(one)).toBe(true);
      fetchTxInfo.mockResolvedValueOnce(inSlot(ib - 1));
      expect(await verify(one)).toMatchObject({ code: 'TOO_EARLY' });
      fetchTxInfo.mockResolvedValueOnce(inSlot(ib + 1));
      expect(await verify(one)).toMatchObject({ code: 'TOO_LATE' });
    });
  });

  describe('message identifier', () => {
    const code = 'c4ae3be2b1ecaaa759a1faa36263b7479d473b3c615dd356894535c1995813f6';
    const other = 'e24077e48b3e857802b6d8cd2df41183ea215d7adc828b87185118be70133988';
    const withMetadata = (metadata: Record<string, unknown>): void => {
      fetchTxInfo.mockResolvedValueOnce(txWithTreasuryDonation);
      fetchTxMetadata.mockResolvedValueOnce({ txHash: validTxHash, metadata });
    };
    const verify = (): Promise<true | DepositError> =>
      verifyDeposit(validTxHash, stakeAddr, { treasuryDonation: 5000000, depositCode: code });
    const mismatch = {
      error: `Transaction message does not end in the message identifier ${code}`,
      code: 'DEPOSIT_CODE_MISMATCH',
    };

    it('passes a message whose last line is the code', async () => {
      withMetadata({ '674': { msg: ['Intersect Budget 2027 deposit', code] } });
      expect(await verify()).toBe(true);
      expect(fetchTxMetadata).toHaveBeenCalledWith(validTxHash);
    });

    it('passes a message that is the code alone, beside other keys and labels', async () => {
      withMetadata({ '674': { msg: [code], ver: 1 }, '721': { name: 'x' } });
      expect(await verify()).toBe(true);
    });

    it('passes when the code is last after another code', async () => {
      withMetadata({ '674': { msg: [other, code] } });
      expect(await verify()).toBe(true);
    });

    it.each([
      ['present but not last', { '674': { msg: [code, 'Intersect Budget 2027 deposit'] } }],
      ['last only after the required code', { '674': { msg: [code, other] } }],
      ['in uppercase', { '674': { msg: [code.toUpperCase()] } }],
      ['as bytes', { '674': { msg: [`0x${code}`] } }],
      ['under another label', { '675': { msg: [code] } }],
      ['outside an array', { '674': { msg: code } }],
      ['among lines that are not all strings', { '674': { msg: [1, code] } }],
      ['under a label that is not a map', { '674': [code] }],
      ['under a label with no value', { '674': null }],
      ['in an empty message', { '674': { msg: [] } }],
      ['absent, with no metadata at all', {}],
    ])('refuses the code %s with DEPOSIT_CODE_MISMATCH', async (_name, metadata) => {
      withMetadata(metadata);
      expect(await verify()).toEqual(mismatch);
    });

    it('throws a ProviderError, never a verdict, when the provider does not know the transaction', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithTreasuryDonation);
      fetchTxMetadata.mockResolvedValueOnce(null);
      await expect(verify()).rejects.toBeInstanceOf(ProviderError);
    });

    it('propagates a provider failure instead of reading it as a mismatch', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithTreasuryDonation);
      fetchTxMetadata.mockRejectedValueOnce(new ProviderError('Koios', 'down'));
      await expect(verify()).rejects.toBeInstanceOf(ProviderError);
    });

    it('does not ask for metadata when the option is unset or an earlier check fails', async () => {
      fetchTxInfo.mockResolvedValueOnce(txWithTreasuryDonation);
      expect(await verifyDeposit(validTxHash, stakeAddr, { treasuryDonation: 5000000 })).toBe(true);
      fetchTxInfo.mockResolvedValueOnce(txWithTreasuryDonation);
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        treasuryDonation: 10000000,
        depositCode: code,
      });
      expect(result).not.toBe(true);
      expect(fetchTxMetadata).not.toHaveBeenCalled();
    });

    it('checks the code before asking for the depth', async () => {
      withMetadata({ '674': { msg: [other] } });
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        treasuryDonation: 5000000,
        depositCode: code,
        minConfirmations: 1,
      });
      expect(result).toEqual(mismatch);
      expect(fetchTxStatus).not.toHaveBeenCalled();
    });

    it.each([
      ['an uppercase code', code.toUpperCase()],
      ['a short code', code.slice(2)],
      ['an empty code', ''],
    ])('rejects %s', async (_name, value) => {
      const result = await verifyDeposit(validTxHash, stakeAddr, {
        treasuryDonation: 5000000,
        depositCode: value,
      });
      expect(result).toEqual({ error: 'depositCode must be 64 lowercase hex characters' });
      expect(fetchTxInfo).not.toHaveBeenCalled();
    });
  });
});
