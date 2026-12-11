import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { proposerAddress } from '../__fixtures__/depositTx.js';
import { BlockfrostProvider } from './blockfrostProvider.js';
import { ProviderError } from './provider.js';

const HASH = 'a1'.repeat(32);
const OTHER = 'b2'.repeat(32);
const POLICY = 'ab'.repeat(28);

function json(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    headers: new Headers(),
  } as Response;
}

function output(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    address: proposerAddress,
    amount: [{ unit: 'lovelace', quantity: '1200000000' }],
    output_index: 0,
    data_hash: null,
    inline_datum: null,
    collateral: false,
    reference_script_hash: null,
    consumed_by_tx: null,
    ...overrides,
  };
}

/** An output without the spent-state field. */
function withoutSpentState(): Record<string, unknown> {
  const o = output();
  delete o.consumed_by_tx;
  return o;
}

const BLOCK = {
  time: 1797012048,
  height: 5517450,
  hash: 'b4baa56954e9e83eaa758c01bf72ad3be60679e550c8057c5aae81ae35fb9a5a',
  slot: 141328848,
  epoch: 330,
};

const PARAMS = {
  epoch: 330,
  min_fee_a: 44,
  min_fee_b: 155381,
  max_tx_size: 16384,
  max_val_size: '5000',
  coins_per_utxo_size: '4310',
};

function provider(): BlockfrostProvider {
  return new BlockfrostProvider({
    url: 'https://cardano-preprod.blockfrost.io/api/v0',
    projectId: 'test-project-id',
  });
}

describe('BlockfrostProvider chain state and submission', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    mockFetch.mockReset();
  });

  describe('fetchUtxos', () => {
    it('reads each transaction once and maps the outputs asked for', async () => {
      mockFetch
        .mockResolvedValueOnce(
          json({
            hash: HASH,
            inputs: [],
            outputs: [
              output({
                amount: [
                  { unit: 'lovelace', quantity: '1200000000' },
                  { unit: `${POLICY}746f6b656e`, quantity: '5' },
                ],
              }),
              output({
                output_index: 1,
                data_hash: 'ee'.repeat(32),
                inline_datum: 'd87980',
                reference_script_hash: 'ff'.repeat(28),
                consumed_by_tx: OTHER,
              }),
              output({ output_index: 2 }),
            ],
          }),
        )
        .mockResolvedValueOnce(json({ hash: OTHER, inputs: [], outputs: [output()] }));
      const utxos = await provider().fetchUtxos([`${HASH}#0`, `${HASH}#1`, `${OTHER}#0`]);
      expect(utxos).toEqual([
        {
          txHash: HASH,
          index: 0,
          address: proposerAddress,
          lovelace: 1_200_000_000n,
          assets: [{ policyId: POLICY, assetName: '746f6b656e', quantity: 5n }],
          datumHash: null,
          inlineDatum: null,
          referenceScriptHash: null,
          spent: false,
        },
        {
          txHash: HASH,
          index: 1,
          address: proposerAddress,
          lovelace: 1_200_000_000n,
          assets: [],
          datumHash: 'ee'.repeat(32),
          inlineDatum: 'd87980',
          referenceScriptHash: 'ff'.repeat(28),
          spent: true,
        },
        expect.objectContaining({ txHash: OTHER, index: 0 }),
      ]);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch.mock.calls[0][0]).toBe(
        `https://cardano-preprod.blockfrost.io/api/v0/txs/${HASH}/utxos`,
      );
    });

    it('skips a transaction Blockfrost does not know, a missing index and a collateral output', async () => {
      mockFetch
        .mockResolvedValueOnce(json({ status_code: 404 }, 404))
        .mockResolvedValueOnce(
          json({ hash: OTHER, outputs: [output({ output_index: 1, collateral: true })] }),
        );
      expect(await provider().fetchUtxos([`${HASH}#0`, `${OTHER}#1`, `${OTHER}#3`])).toEqual([]);
    });

    it.each([
      ['no outputs list', json({ hash: HASH })],
      ['an output without spent state', json({ hash: HASH, outputs: [withoutSpentState()] })],
      [
        'an output without lovelace',
        json({
          hash: HASH,
          outputs: [output({ amount: [{ unit: `${POLICY}aa`, quantity: '1' }] })],
        }),
      ],
      [
        'an output with a bad unit',
        json({ hash: HASH, outputs: [output({ amount: [{ unit: 'xyz', quantity: '1' }] })] }),
      ],
      [
        'an output with a bad datum hash',
        json({ hash: HASH, outputs: [output({ data_hash: 'x' })] }),
      ],
      [
        'an output with a bad inline datum',
        json({ hash: HASH, outputs: [output({ inline_datum: 'x' })] }),
      ],
      [
        'an output with a bad script hash',
        json({ hash: HASH, outputs: [output({ reference_script_hash: 'x' })] }),
      ],
      ['HTTP 500', json('upstream down', 500)],
    ])('reports %s as a ProviderError, never as no outputs', async (_name, response) => {
      mockFetch.mockResolvedValue(response);
      await expect(provider().fetchUtxos([`${HASH}#0`])).rejects.toBeInstanceOf(ProviderError);
    });
  });

  describe('fetchTip', () => {
    it('maps the latest block', async () => {
      mockFetch.mockResolvedValueOnce(json(BLOCK));
      expect(await provider().fetchTip()).toEqual({
        hash: BLOCK.hash,
        slot: 141328848,
        blockHeight: 5517450,
        epochNo: 330,
        time: 1797012048,
      });
    });

    it.each([
      ['a malformed block', json({ ...BLOCK, slot: null })],
      ['a 404', json({ status_code: 404 }, 404)],
    ])('reports %s as a ProviderError', async (_name, response) => {
      mockFetch.mockResolvedValueOnce(response);
      await expect(provider().fetchTip()).rejects.toBeInstanceOf(ProviderError);
    });
  });

  describe('fetchProtocolParams', () => {
    it('maps the latest parameters, reading numeric strings', async () => {
      mockFetch.mockResolvedValueOnce(json(PARAMS));
      expect(await provider().fetchProtocolParams()).toEqual({
        epochNo: 330,
        minFeeA: 44n,
        minFeeB: 155381n,
        coinsPerUtxoByte: 4310n,
        maxTxSize: 16384,
        maxValueSize: 5000,
      });
    });

    it('reports unusable parameters as a ProviderError', async () => {
      mockFetch.mockResolvedValueOnce(json({ ...PARAMS, coins_per_utxo_size: null }));
      await expect(provider().fetchProtocolParams()).rejects.toBeInstanceOf(ProviderError);
    });
  });

  describe('fetchTxStatus', () => {
    it('counts blocks made after the one holding the transaction', async () => {
      mockFetch
        .mockResolvedValueOnce(json({ hash: HASH, block_height: 5517440 }))
        .mockResolvedValueOnce(json(BLOCK));
      expect(await provider().fetchTxStatus(HASH)).toEqual({ txHash: HASH, confirmations: 10 });
    });

    it('reports null confirmations when Blockfrost does not know the transaction', async () => {
      mockFetch.mockResolvedValueOnce(json({ status_code: 404 }, 404));
      expect(await provider().fetchTxStatus(HASH)).toEqual({ txHash: HASH, confirmations: null });
    });

    it.each([
      ['a missing height', [json({ hash: HASH }), json(BLOCK)]],
      ['a height above the tip', [json({ hash: HASH, block_height: 9999999 }), json(BLOCK)]],
      ['HTTP 500', [json('boom', 500)]],
    ])('reports %s as a ProviderError', async (_name, responses) => {
      for (const response of responses) mockFetch.mockResolvedValueOnce(response);
      mockFetch.mockResolvedValue(json('boom', 500));
      await expect(provider().fetchTxStatus(HASH)).rejects.toBeInstanceOf(ProviderError);
    });
  });

  describe('fetchTxInfo', () => {
    it('maps the slot of the block holding the transaction', async () => {
      mockFetch.mockImplementation(async (url: string) =>
        url.endsWith('/utxos')
          ? json({ hash: HASH, inputs: [], outputs: [] })
          : json({
              hash: HASH,
              block: 'c3'.repeat(32),
              block_height: 5517440,
              block_time: 1797012048,
              slot: 141328848,
              output_amount: [{ unit: 'lovelace', quantity: '1000000' }],
              fees: '170000',
              treasury_donation: '0',
              deposit: '0',
            }),
      );
      const info = await provider().fetchTxInfo(HASH);
      expect(info).toMatchObject({ absolute_slot: 141328848, tx_timestamp: 1797012048 });
    });
  });

  describe('fetchTxMetadata', () => {
    it('maps the list by label, {} for none, and null when Blockfrost does not know the transaction', async () => {
      mockFetch.mockResolvedValueOnce(
        json([
          { label: '674', json_metadata: { msg: ['hello'] } },
          { label: '1', json_metadata: null },
        ]),
      );
      expect(await provider().fetchTxMetadata(HASH.toUpperCase())).toEqual({
        txHash: HASH,
        metadata: { '674': { msg: ['hello'] }, '1': null },
      });
      expect(mockFetch.mock.calls[0][0]).toBe(
        `https://cardano-preprod.blockfrost.io/api/v0/txs/${HASH}/metadata`,
      );
      mockFetch.mockResolvedValueOnce(json([]));
      expect(await provider().fetchTxMetadata(HASH)).toEqual({ txHash: HASH, metadata: {} });
      mockFetch.mockResolvedValueOnce(json({ status_code: 404 }, 404));
      expect(await provider().fetchTxMetadata(HASH)).toBeNull();
    });

    it.each([
      ['an object instead of a list', json({ label: '674', json_metadata: {} })],
      ['a row without a label', json([{ json_metadata: {} }])],
      ['a label that is not a number', json([{ label: 'msg', json_metadata: {} }])],
      ['a label with a leading zero', json([{ label: '0674', json_metadata: {} }])],
      [
        'a label listed twice',
        json([
          { label: '674', json_metadata: {} },
          { label: '674', json_metadata: {} },
        ]),
      ],
      ['a row that is not an object', json(['674'])],
      ['HTTP 500', json('boom', 500)],
    ])('reports %s as a ProviderError, never as no metadata', async (_name, response) => {
      mockFetch.mockResolvedValue(response);
      await expect(provider().fetchTxMetadata(HASH)).rejects.toBeInstanceOf(ProviderError);
    });
  });

  describe('submitTx', () => {
    it('posts the bytes as CBOR and reports the accepted id', async () => {
      mockFetch.mockResolvedValueOnce(json(HASH));
      expect(await provider().submitTx('84a0a0f5f6')).toEqual({ outcome: 'accepted', txId: HASH });
      const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://cardano-preprod.blockfrost.io/api/v0/tx/submit');
      expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/cbor');
      expect(Buffer.from(init.body as Uint8Array).toString('hex')).toBe('84a0a0f5f6');
    });

    it('reports a refusal naming spent inputs as its own outcome', async () => {
      mockFetch.mockResolvedValueOnce(
        json(
          {
            status_code: 400,
            error: 'Bad Request',
            message: 'All inputs are spent. Transaction has probably already been included',
          },
          400,
        ),
      );
      expect(await provider().submitTx('84a0a0f5f6')).toMatchObject({ outcome: 'inputs_spent' });
    });

    it('reports any other refusal as rejected, with its message or raw text', async () => {
      mockFetch.mockResolvedValueOnce(
        json({ status_code: 400, error: 'Bad Request', message: 'FeeTooSmallUTxO' }, 400),
      );
      expect(await provider().submitTx('84a0a0f5f6')).toEqual({
        outcome: 'rejected',
        detail: 'FeeTooSmallUTxO',
      });
      mockFetch.mockResolvedValueOnce(json('not json', 400));
      expect(await provider().submitTx('84a0a0f5f6')).toEqual({
        outcome: 'rejected',
        detail: 'not json',
      });
    });

    it.each([
      ['HTTP 500', (): unknown => mockFetch.mockResolvedValue(json('boom', 500))],
      ['HTTP 425 (mempool full)', (): unknown => mockFetch.mockResolvedValue(json('full', 425))],
      ['a network failure', (): unknown => mockFetch.mockRejectedValue(new Error('ECONNRESET'))],
      ['an answer without an id', (): unknown => mockFetch.mockResolvedValue(json('nope'))],
      [
        'an unreadable refusal',
        (): unknown =>
          mockFetch.mockResolvedValue({
            ok: false,
            status: 400,
            text: async (): Promise<never> => {
              throw new Error('stream closed');
            },
          }),
      ],
      [
        'an unreadable answer',
        (): unknown =>
          mockFetch.mockResolvedValue({
            ok: true,
            status: 200,
            json: async (): Promise<never> => {
              throw new SyntaxError('Unexpected end of JSON input');
            },
          }),
      ],
    ])('reports %s as a ProviderError', async (_name, arrange) => {
      arrange();
      await expect(provider().submitTx('84a0a0f5f6')).rejects.toBeInstanceOf(ProviderError);
    });
  });
});
