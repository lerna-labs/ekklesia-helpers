import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { proposerAddress } from '../__fixtures__/depositTx.js';
import {
  fetchChainTip,
  fetchProtocolParams,
  fetchTxMetadata,
  fetchTxStatus,
  fetchUtxosByRef,
  resetProviders,
  submitTransaction,
} from './cardanoApi.js';
import { ProviderError } from './provider.js';
import { blake2b256Hex } from './txBytes.js';

const HASH = 'a1'.repeat(32);
/** A minimal transaction: an empty body, an empty witness set, valid, no auxiliary data. */
const TX = '84a0a0f5f6';
const TX_ID = blake2b256Hex(Buffer.from([0xa0]));

function json(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    headers: new Headers(),
  } as Response;
}

describe('cardanoApi chain state and submission', () => {
  const ORIGINAL_ENV = process.env;
  const mockFetch = vi.fn();

  beforeEach(() => {
    resetProviders();
    process.env = {
      ...ORIGINAL_ENV,
      API_URL: 'https://preprod.koios.rest/api/v1',
      API_TOKEN: 'test-token',
    };
    delete process.env.BLOCKFROST_URL;
    delete process.env.BLOCKFROST_PROJECT_ID;
    delete process.env.PRIMARY_PROVIDER;
    vi.stubGlobal('fetch', mockFetch);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    resetProviders();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    mockFetch.mockReset();
  });

  describe('fetchUtxosByRef', () => {
    it('asks once per distinct reference, lowercased', async () => {
      mockFetch.mockResolvedValueOnce(json([]));
      await fetchUtxosByRef([`${HASH.toUpperCase()}#1`, `${HASH}#1`, `${HASH}#0`]);
      const body = JSON.parse((mockFetch.mock.calls[0][1] as RequestInit).body as string);
      expect(body._utxo_refs).toEqual([`${HASH}#1`, `${HASH}#0`]);
    });

    it('returns no outputs for no references without asking', async () => {
      expect(await fetchUtxosByRef([])).toEqual([]);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it.each([['abc#0'], [`${HASH}#-1`], [`${HASH}#65536`], [`${HASH}#01`], [HASH]])(
      'refuses the reference %s before asking',
      async (ref) => {
        await expect(fetchUtxosByRef([ref])).rejects.toThrow('Not a UTxO reference');
        expect(mockFetch).not.toHaveBeenCalled();
      },
    );

    it('falls back to Blockfrost when Koios fails', async () => {
      process.env.BLOCKFROST_URL = 'https://cardano-preprod.blockfrost.io/api/v0';
      process.env.BLOCKFROST_PROJECT_ID = 'test-project-id';
      mockFetch.mockResolvedValueOnce(json('down', 503)).mockResolvedValueOnce(
        json({
          hash: HASH,
          outputs: [
            {
              address: proposerAddress,
              amount: [{ unit: 'lovelace', quantity: '5000000' }],
              output_index: 0,
              data_hash: null,
              inline_datum: null,
              collateral: false,
              reference_script_hash: null,
              consumed_by_tx: null,
            },
          ],
        }),
      );
      const utxos = await fetchUtxosByRef([`${HASH}#0`]);
      expect(utxos).toMatchObject([{ txHash: HASH, index: 0, lovelace: 5_000_000n, spent: false }]);
    });

    it('throws a ProviderError when no provider can answer', async () => {
      mockFetch.mockResolvedValue(json('down', 503));
      await expect(fetchUtxosByRef([`${HASH}#0`])).rejects.toBeInstanceOf(ProviderError);
    });
  });

  describe('fetchChainTip and fetchProtocolParams', () => {
    it('return what the provider reports', async () => {
      const tip = {
        hash: 'b4'.repeat(32),
        epoch_no: 330,
        abs_slot: 141328848,
        block_height: 5517450,
        block_time: 1797012048,
      };
      mockFetch.mockResolvedValueOnce(json([tip]));
      expect(await fetchChainTip()).toMatchObject({ slot: 141328848, epochNo: 330 });

      mockFetch.mockResolvedValueOnce(json([tip])).mockResolvedValueOnce(
        json([
          {
            epoch_no: 330,
            min_fee_a: 44,
            min_fee_b: 155381,
            max_tx_size: 16384,
            max_val_size: 5000,
            coins_per_utxo_size: '4310',
          },
        ]),
      );
      expect(await fetchProtocolParams()).toMatchObject({ minFeeA: 44n, coinsPerUtxoByte: 4310n });
    });

    it('throw a ProviderError when the provider fails', async () => {
      mockFetch.mockResolvedValue(json('down', 500));
      await expect(fetchChainTip()).rejects.toBeInstanceOf(ProviderError);
      await expect(fetchProtocolParams()).rejects.toBeInstanceOf(ProviderError);
    });
  });

  describe('fetchTxStatus', () => {
    it('reports the confirmations', async () => {
      mockFetch.mockResolvedValueOnce(json([{ tx_hash: HASH, num_confirmations: 3 }]));
      expect(await fetchTxStatus(HASH.toUpperCase())).toEqual({ txHash: HASH, confirmations: 3 });
    });

    it('refuses a value that is not a transaction hash before asking', async () => {
      await expect(fetchTxStatus('abc')).rejects.toThrow('Not a transaction hash');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('throws a ProviderError when the provider fails, never null confirmations', async () => {
      mockFetch.mockResolvedValue(json('down', 500));
      await expect(fetchTxStatus(HASH)).rejects.toBeInstanceOf(ProviderError);
    });
  });

  describe('fetchTxMetadata', () => {
    it('reports the metadata, and null when the provider does not know the transaction', async () => {
      const metadata = { '674': { msg: ['hello'] } };
      mockFetch.mockResolvedValueOnce(json([{ tx_hash: HASH, metadata }]));
      expect(await fetchTxMetadata(HASH.toUpperCase())).toEqual({ txHash: HASH, metadata });
      mockFetch.mockResolvedValueOnce(json([]));
      expect(await fetchTxMetadata(HASH)).toBeNull();
    });

    it('refuses a value that is not a transaction hash before asking', async () => {
      await expect(fetchTxMetadata('abc')).rejects.toThrow('Not a transaction hash');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('throws a ProviderError when the provider fails, never null', async () => {
      mockFetch.mockResolvedValue(json('down', 500));
      await expect(fetchTxMetadata(HASH)).rejects.toBeInstanceOf(ProviderError);
    });
  });

  describe('submitTransaction', () => {
    it('reports accepted with the id of the submitted body', async () => {
      mockFetch.mockResolvedValueOnce(json(TX_ID, 202));
      expect(await submitTransaction(TX)).toEqual({
        outcome: 'accepted',
        txId: TX_ID,
        detail: null,
      });
    });

    it('reports unknown when the provider answers with another id', async () => {
      mockFetch.mockResolvedValueOnce(json(HASH, 202));
      expect(await submitTransaction(TX)).toMatchObject({ outcome: 'unknown', txId: TX_ID });
    });

    it('reports spent inputs as their own outcome', async () => {
      mockFetch.mockResolvedValueOnce(json('BadInputsUTxO', 400));
      expect(await submitTransaction(TX)).toEqual({
        outcome: 'inputs_spent',
        txId: TX_ID,
        detail: 'BadInputsUTxO',
      });
    });

    it('reports a ledger refusal as rejected', async () => {
      mockFetch.mockResolvedValueOnce(json('OutsideValidityIntervalUTxO', 400));
      expect(await submitTransaction(TX)).toEqual({
        outcome: 'rejected',
        txId: TX_ID,
        detail: 'OutsideValidityIntervalUTxO',
      });
    });

    it.each([
      ['an HTTP 500', (): unknown => mockFetch.mockResolvedValue(json('boom', 500))],
      [
        'a timeout or network failure',
        (): unknown => mockFetch.mockRejectedValue(new Error('ETIMEDOUT')),
      ],
      ['an answer without an id', (): unknown => mockFetch.mockResolvedValue(json({}, 202))],
    ])('reports %s as unknown, never as rejected or expired', async (_name, arrange) => {
      arrange();
      const result = await submitTransaction(TX);
      expect(result.outcome).toBe('unknown');
      expect(result.txId).toBe(TX_ID);
      expect(result.detail).toEqual(expect.any(String));
    });

    it('submits through Blockfrost when Koios fails', async () => {
      process.env.BLOCKFROST_URL = 'https://cardano-preprod.blockfrost.io/api/v0';
      process.env.BLOCKFROST_PROJECT_ID = 'test-project-id';
      mockFetch.mockResolvedValueOnce(json('down', 503)).mockResolvedValueOnce(json(TX_ID));
      expect(await submitTransaction(TX)).toMatchObject({ outcome: 'accepted', txId: TX_ID });
      expect(mockFetch.mock.calls[1][0]).toBe(
        'https://cardano-preprod.blockfrost.io/api/v0/tx/submit',
      );
    });

    it('refuses bytes that are not a transaction before submitting', async () => {
      await expect(submitTransaction('zz')).rejects.toThrow();
      await expect(submitTransaction('a0')).rejects.toThrow();
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });
});
