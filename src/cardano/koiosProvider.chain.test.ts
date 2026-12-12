import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { proposerAddress } from '../__fixtures__/depositTx.js';
import { KoiosProvider } from './koiosProvider.js';
import { ProviderError } from './provider.js';

const HASH = 'a1'.repeat(32);
const ADDRESS = proposerAddress;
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

function koiosUtxoRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tx_hash: HASH,
    tx_index: 0,
    address: ADDRESS,
    value: '1200000000',
    stake_address: 'stake_test1...',
    payment_cred: 'cd'.repeat(28),
    epoch_no: 330,
    block_height: 5517000,
    block_time: 1797000000,
    datum_hash: null,
    inline_datum: null,
    reference_script: null,
    asset_list: [],
    is_spent: false,
    ...overrides,
  };
}

const TIP_ROW = {
  hash: 'b4baa56954e9e83eaa758c01bf72ad3be60679e550c8057c5aae81ae35fb9a5a',
  epoch_no: 330,
  era: 'Conway',
  abs_slot: 141328848,
  epoch_slot: 410448,
  block_height: 5517450,
  block_no: 5517450,
  block_time: 1797012048,
};

const PARAMS_ROW = {
  epoch_no: 330,
  min_fee_a: 44,
  min_fee_b: 155381,
  max_tx_size: 16384,
  max_val_size: 5000,
  coins_per_utxo_size: '4310',
};

function provider(): KoiosProvider {
  return new KoiosProvider({ apiUrl: 'https://preprod.koios.rest/api/v1', apiToken: 'test-token' });
}

describe('KoiosProvider chain state and submission', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    mockFetch.mockReset();
  });

  describe('fetchUtxos', () => {
    it('maps rows, including tokens, datums, scripts and spent state', async () => {
      mockFetch.mockResolvedValueOnce(
        json([
          koiosUtxoRow({
            asset_list: [
              { policy_id: POLICY, asset_name: '746f6b656e', fingerprint: 'asset1', quantity: '5' },
            ],
          }),
          koiosUtxoRow({
            tx_index: 1,
            datum_hash: 'ee'.repeat(32),
            inline_datum: { bytes: 'D87980', value: { constructor: 0, fields: [] } },
            reference_script: { hash: 'ff'.repeat(28), size: 10, type: 'plutusV3' },
            is_spent: true,
          }),
        ]),
      );
      const utxos = await provider().fetchUtxos([`${HASH}#0`, `${HASH}#1`]);
      expect(utxos).toEqual([
        {
          txHash: HASH,
          index: 0,
          address: ADDRESS,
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
          address: ADDRESS,
          lovelace: 1_200_000_000n,
          assets: [],
          datumHash: 'ee'.repeat(32),
          inlineDatum: 'd87980',
          referenceScriptHash: 'ff'.repeat(28),
          spent: true,
        },
      ]);
      const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://preprod.koios.rest/api/v1/utxo_info');
      expect(JSON.parse(init.body as string)).toEqual({
        _utxo_refs: [`${HASH}#0`, `${HASH}#1`],
        _extended: true,
      });
    });

    it('returns only the outputs Koios found', async () => {
      mockFetch.mockResolvedValueOnce(json([]));
      expect(await provider().fetchUtxos([`${HASH}#7`])).toEqual([]);
    });

    it('asks for at most 50 references per request', async () => {
      mockFetch.mockResolvedValue(json([]));
      const refs = Array.from({ length: 120 }, (_, i) => `${HASH}#${i}`);
      await provider().fetchUtxos(refs);
      const sizes = mockFetch.mock.calls.map(
        ([, init]) => JSON.parse((init as RequestInit).body as string)._utxo_refs.length,
      );
      expect(sizes).toEqual([50, 50, 20]);
    });

    it.each([
      ['a non-list answer', json({ message: 'odd' })],
      ['a row without spent state', json([koiosUtxoRow({ is_spent: null })])],
      ['a row with a bad value', json([koiosUtxoRow({ value: '-1' })])],
      ['a row with a bad datum hash', json([koiosUtxoRow({ datum_hash: 'xyz' })])],
      ['a row with a bad inline datum', json([koiosUtxoRow({ inline_datum: { value: 1 } })])],
      ['a row with a bad script', json([koiosUtxoRow({ reference_script: { size: 1 } })])],
      [
        'a row with a bad token',
        json([koiosUtxoRow({ asset_list: [{ policy_id: 'ab', asset_name: '', quantity: '1' }] })]),
      ],
      ['HTTP 500', json('upstream down', 500)],
    ])('reports %s as a ProviderError, never as no outputs', async (_name, response) => {
      mockFetch.mockResolvedValue(response);
      await expect(provider().fetchUtxos([`${HASH}#0`])).rejects.toBeInstanceOf(ProviderError);
    });

    it('reports a network failure as a ProviderError', async () => {
      mockFetch.mockRejectedValue(new Error('ECONNRESET'));
      await expect(provider().fetchUtxos([`${HASH}#0`])).rejects.toBeInstanceOf(ProviderError);
    });
  });

  describe('fetchTip', () => {
    it('maps the tip', async () => {
      mockFetch.mockResolvedValueOnce(json([TIP_ROW]));
      expect(await provider().fetchTip()).toEqual({
        hash: TIP_ROW.hash,
        slot: 141328848,
        blockHeight: 5517450,
        epochNo: 330,
        time: 1797012048,
      });
    });

    it.each([
      ['no rows', json([])],
      ['a malformed row', json([{ ...TIP_ROW, abs_slot: 'x' }])],
      ['HTTP 503', json('busy', 503)],
    ])('reports %s as a ProviderError', async (_name, response) => {
      mockFetch.mockResolvedValue(response);
      await expect(provider().fetchTip()).rejects.toBeInstanceOf(ProviderError);
    });
  });

  describe('fetchProtocolParams', () => {
    it("reads the tip's epoch, then that epoch's parameters", async () => {
      mockFetch.mockResolvedValueOnce(json([TIP_ROW])).mockResolvedValueOnce(json([PARAMS_ROW]));
      expect(await provider().fetchProtocolParams()).toEqual({
        epochNo: 330,
        minFeeA: 44n,
        minFeeB: 155381n,
        coinsPerUtxoByte: 4310n,
        maxTxSize: 16384,
        maxValueSize: 5000,
      });
      expect(mockFetch.mock.calls[1][0]).toContain('/epoch_params?_epoch_no=330&select=');
    });

    it.each([
      ['no rows', []],
      ['another epoch', [{ ...PARAMS_ROW, epoch_no: 329 }]],
      ['a zero fee', [{ ...PARAMS_ROW, min_fee_a: 0 }]],
      ['a missing size', [{ ...PARAMS_ROW, max_val_size: null }]],
    ])('reports %s as a ProviderError', async (_name, rows) => {
      mockFetch.mockResolvedValueOnce(json([TIP_ROW])).mockResolvedValueOnce(json(rows));
      await expect(provider().fetchProtocolParams()).rejects.toBeInstanceOf(ProviderError);
    });
  });

  describe('fetchTxStatus', () => {
    it('maps confirmations, and null when Koios does not know the transaction', async () => {
      mockFetch.mockResolvedValueOnce(json([{ tx_hash: HASH, num_confirmations: 12 }]));
      expect(await provider().fetchTxStatus(HASH)).toEqual({ txHash: HASH, confirmations: 12 });
      mockFetch.mockResolvedValueOnce(json([{ tx_hash: HASH, num_confirmations: null }]));
      expect(await provider().fetchTxStatus(HASH)).toEqual({ txHash: HASH, confirmations: null });
    });

    it.each([
      ['no rows', json([])],
      ['another hash', json([{ tx_hash: 'b2'.repeat(32), num_confirmations: 1 }])],
      ['a bad count', json([{ tx_hash: HASH, num_confirmations: -1 }])],
      ['HTTP 500', json('error', 500)],
    ])('reports %s as a ProviderError, never as unknown to the chain', async (_name, response) => {
      mockFetch.mockResolvedValue(response);
      await expect(provider().fetchTxStatus(HASH)).rejects.toBeInstanceOf(ProviderError);
    });
  });

  describe('fetchTxMetadata', () => {
    it('maps the metadata by label, {} for none, and null when Koios does not know the transaction', async () => {
      const metadata = { '674': { msg: ['hello'] }, '721': { a: 1 } };
      mockFetch.mockResolvedValueOnce(json([{ tx_hash: HASH, metadata }]));
      expect(await provider().fetchTxMetadata(HASH.toUpperCase())).toEqual({
        txHash: HASH,
        metadata,
      });
      const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://preprod.koios.rest/api/v1/tx_metadata');
      expect(JSON.parse(init.body as string)).toEqual({ _tx_hashes: [HASH] });

      mockFetch.mockResolvedValueOnce(json([{ tx_hash: HASH, metadata: null }]));
      expect(await provider().fetchTxMetadata(HASH)).toEqual({ txHash: HASH, metadata: {} });
      mockFetch.mockResolvedValueOnce(json([]));
      expect(await provider().fetchTxMetadata(HASH)).toBeNull();
    });

    it.each([
      [
        'two rows',
        json([
          { tx_hash: HASH, metadata: null },
          { tx_hash: HASH, metadata: null },
        ]),
      ],
      ['another hash', json([{ tx_hash: 'b2'.repeat(32), metadata: null }])],
      ['metadata that is a list', json([{ tx_hash: HASH, metadata: [] }])],
      ['metadata that is a string', json([{ tx_hash: HASH, metadata: '674' }])],
      ['a null answer', json(null)],
      ['HTTP 500', json('error', 500)],
    ])('reports %s as a ProviderError, never as no metadata', async (_name, response) => {
      mockFetch.mockResolvedValue(response);
      await expect(provider().fetchTxMetadata(HASH)).rejects.toBeInstanceOf(ProviderError);
    });
  });

  describe('submitTx', () => {
    it('posts the bytes as CBOR and reports the accepted id', async () => {
      mockFetch.mockResolvedValueOnce(json(HASH, 202));
      expect(await provider().submitTx('84a0a0f5f6')).toEqual({ outcome: 'accepted', txId: HASH });
      const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://preprod.koios.rest/api/v1/submittx');
      expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/cbor');
      expect(Buffer.from(init.body as Uint8Array).toString('hex')).toBe('84a0a0f5f6');
    });

    it('reports a refusal naming spent inputs as its own outcome', async () => {
      mockFetch.mockResolvedValueOnce(
        json('{"contents":"ConwayUtxowFailure (UtxoFailure (BadInputsUTxO (fromList [])))"}', 400),
      );
      expect(await provider().submitTx('84a0a0f5f6')).toMatchObject({ outcome: 'inputs_spent' });
    });

    it('reports any other refusal as rejected, with its text', async () => {
      mockFetch.mockResolvedValueOnce(json('FeeTooSmallUTxO', 400));
      expect(await provider().submitTx('84a0a0f5f6')).toEqual({
        outcome: 'rejected',
        detail: 'FeeTooSmallUTxO',
      });
    });

    it.each([
      ['HTTP 500', (): unknown => mockFetch.mockResolvedValue(json('boom', 500))],
      ['HTTP 429', (): unknown => mockFetch.mockResolvedValue(json('slow down', 429))],
      ['a network failure', (): unknown => mockFetch.mockRejectedValue(new Error('ECONNRESET'))],
      ['an answer without an id', (): unknown => mockFetch.mockResolvedValue(json({ ok: 1 }, 202))],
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
            status: 202,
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
