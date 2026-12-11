import {
  AuxiliaryData,
  BigNum,
  Certificate,
  Certificates,
  Credential,
  DataHash,
  GeneralTransactionMetadata,
  NativeScript,
  NativeScripts,
  PlutusData,
  ScriptPubkey,
  StakeRegistration,
  TransactionMetadatum,
  TransactionWitnessSet,
} from '@emurgo/cardano-serialization-lib-nodejs';
import cbor from 'cbor';
import { describe, expect, it } from 'vitest';

import {
  CODE,
  PARAMS,
  TIP_SLOT,
  asset,
  depositAddress,
  keyHash,
  output,
  paymentKey,
  rebuildTx,
  requirement,
  secondProposerAddress,
  stakeKey,
  strangerKey,
  txHashOf,
  utxo,
} from '../__fixtures__/depositTx.js';
import { assertDepositTxShape } from './assertDepositTxShape.js';
import { buildDepositTx } from './buildDepositTx.js';
import {
  depositFeeCap,
  type DepositRequirement,
  type DepositShapeViolation,
  type DepositTxExpectation,
  type DepositTxRecord,
} from './depositTx.js';
import { blake2b256Hex, dummyWitnessSet, joinTransaction, ledgerMinFee } from './txBytes.js';

const PAYMENT_REQ = requirement({ payment: { address: depositAddress, amount: 100_000_000n } });

const OTHER_CODE = 'e24077e48b3e857802b6d8cd2df41183ea215d7adc828b87185118be70133988';

function setup(
  req: DepositRequirement = requirement(),
  invalidBefore: number | null = null,
): {
  tx: DepositTxRecord;
  expected: DepositTxExpectation;
} {
  const result = buildDepositTx({
    requirement: req,
    candidates: [
      utxo({ txHash: txHashOf(0xa1), lovelace: 900_000_000n, assets: [asset('aa', 2n)] }),
      utxo({ txHash: txHashOf(0xb2), lovelace: 800_000_000n, address: secondProposerAddress }),
    ],
    tipSlot: TIP_SLOT,
    invalidBefore,
    protocolParams: PARAMS,
  });
  if (!result.ok) throw new Error(result.code);
  const tx = result.tx;
  return {
    tx,
    expected: {
      requirement: req,
      inputs: tx.inputs,
      ttl: tx.ttl,
      invalidBefore: tx.invalidBefore,
      protocolParams: PARAMS,
    },
  };
}

/** A label 674 message with the given lines, and the matching auxiliary data hash. */
function message(lines: string[]): { aux: AuxiliaryData; auxHash: string } {
  const aux = AuxiliaryData.new();
  const metadata = GeneralTransactionMetadata.new();
  metadata.insert(
    BigNum.from_str('674'),
    TransactionMetadatum.from_bytes(cbor.encode(new Map([['msg', lines]]))),
  );
  aux.set_metadata(metadata);
  return { aux, auxHash: blake2b256Hex(Buffer.from(aux.to_bytes())) };
}

function codes(txHex: string, expected: DepositTxExpectation): DepositShapeViolation['code'][] {
  const result = assertDepositTxShape(txHex, expected);
  return result.ok ? [] : result.violations.map((v) => v.code);
}

describe('assertDepositTxShape', () => {
  it('accepts a built transaction, with and without a payment', () => {
    for (const req of [requirement(), PAYMENT_REQ]) {
      const { tx, expected } = setup(req);
      expect(assertDepositTxShape(tx.txHex, expected)).toEqual({
        ok: true,
        txId: tx.txId,
        fee: tx.fee,
      });
    }
  });

  it('refuses a transaction with the message stripped', () => {
    const { tx, expected } = setup();
    const stripped = rebuildTx(tx.txHex, { auxHash: null, aux: 'drop' });
    expect(codes(stripped, expected)).toEqual(
      expect.arrayContaining(['BODY_KEY_MISSING', 'AUXILIARY_DATA_MISMATCH']),
    );
    // Stripping the metadata alone leaves key 7 pointing at nothing.
    expect(codes(rebuildTx(tx.txHex, { aux: 'drop' }), expected)).toContain(
      'AUXILIARY_DATA_MISMATCH',
    );
  });

  it('accepts a message whose last line is exactly the code', () => {
    const { tx, expected } = setup();
    expect(
      codes(rebuildTx(tx.txHex, message(['Intersect Budget 2027 deposit', CODE])), expected),
    ).toEqual([]);
  });

  it.each([
    ['without the code', ['Intersect Budget 2027 deposit']],
    ['with the code present but not last', [CODE, 'Intersect Budget 2027 deposit']],
    ['with another code last', ['Intersect Budget 2027 deposit', OTHER_CODE]],
    ['with two codes', ['Intersect Budget 2027 deposit', OTHER_CODE, CODE]],
    ['with the code in uppercase', ['Intersect Budget 2027 deposit', CODE.toUpperCase()]],
  ])('refuses a message %s', (_name, lines) => {
    const { tx, expected } = setup();
    // A longer message also outgrows the fee; only the message check is under test here.
    expect(
      codes(rebuildTx(tx.txHex, message(lines)), expected).filter(
        (code) => code !== 'FEE_BELOW_MINIMUM',
      ),
    ).toEqual(['AUXILIARY_DATA_MISMATCH']);
  });

  it('refuses a transaction carrying the code of another vote', () => {
    const { tx, expected } = setup();
    const otherVote = {
      ...expected,
      requirement: requirement({
        message: { lines: ['Intersect Budget 2027 deposit'], code: OTHER_CODE },
      }),
    };
    expect(codes(tx.txHex, otherVote)).toEqual(['AUXILIARY_DATA_MISMATCH']);
  });

  it('refuses an auxiliary data hash that does not match', () => {
    const { tx, expected } = setup();
    expect(codes(rebuildTx(tx.txHex, { auxHash: '00'.repeat(32) }), expected)).toEqual([
      'AUXILIARY_DATA_MISMATCH',
    ]);
  });

  it('refuses a certificate in the body', () => {
    const { tx, expected } = setup();
    const certs = Certificates.new();
    certs.add(
      Certificate.new_stake_registration(
        StakeRegistration.new(Credential.from_keyhash(stakeKey.to_public().hash())),
      ),
    );
    expect(codes(rebuildTx(tx.txHex, { extra: (b) => b.set_certs(certs) }), expected)).toContain(
      'BODY_KEY_UNEXPECTED',
    );
  });

  it.each([4, 5, 8, 9, 11, 13, 15, 16, 17, 18, 19, 20, 21])(
    'refuses body key %i, written by another encoder',
    (key) => {
      const { tx, expected } = setup();
      const body = cbor.decodeFirstSync(Buffer.from(tx.bodyHex, 'hex'), { preferMap: true }) as Map<
        number,
        unknown
      >;
      body.set(key, 0);
      const bytes = joinTransaction(
        cbor.encode(body),
        Buffer.from([0xa0]),
        Buffer.from(tx.auxiliaryDataHex, 'hex'),
      );
      expect(codes(bytes.toString('hex'), expected)).toContain('BODY_KEY_UNEXPECTED');
    },
  );

  it('refuses a fee below the minimum', () => {
    const { tx, expected } = setup();
    expect(codes(rebuildTx(tx.txHex, { fee: tx.fee - 1n }), expected)).toEqual(
      expect.arrayContaining(['FEE_BELOW_MINIMUM', 'VALUE_NOT_CONSERVED']),
    );
  });

  it('accepts a fee at the cap and refuses one lovelace over it', () => {
    const { tx, expected } = setup();
    const cap = depositFeeCap(PARAMS);
    expect(cap).toBe(44n * 16_384n + 155_381n);
    // Keep value conserved: whatever the fee gains, change gives up.
    const withFee = (fee: bigint): string =>
      rebuildTx(tx.txHex, {
        fee,
        outputs: [
          output(expected.inputs[0].address, tx.change.lovelace + tx.fee - fee, [['aa', 2n]]),
        ],
      });
    expect(assertDepositTxShape(withFee(cap), expected)).toEqual({
      ok: true,
      txId: expect.any(String),
      fee: cap,
    });
    expect(codes(withFee(cap + 1n), expected)).toEqual(['FEE_ABOVE_CAP']);
    // The cap follows the parameters it is given.
    const smaller = { ...expected, protocolParams: { ...PARAMS, maxTxSize: 4_000 } };
    expect(codes(withFee(depositFeeCap(smaller.protocolParams) + 1n), smaller)).toEqual([
      'FEE_ABOVE_CAP',
    ]);
  });

  it('refuses another validity end, or none', () => {
    const { tx, expected } = setup();
    expect(codes(rebuildTx(tx.txHex, { ttl: tx.ttl + 1 }), expected)).toEqual(['TTL_MISMATCH']);
    expect(codes(rebuildTx(tx.txHex, { ttl: null }), expected)).toEqual(
      expect.arrayContaining(['BODY_KEY_MISSING', 'TTL_MISMATCH']),
    );
  });

  it('accepts the validity start it expects and refuses another, none, or one not expected', () => {
    const start = TIP_SLOT - 100;
    const { tx, expected } = setup(requirement(), start);
    expect(expected.invalidBefore).toBe(start);
    expect(codes(tx.txHex, expected)).toEqual([]);
    expect(codes(rebuildTx(tx.txHex, { invalidBefore: start + 1 }), expected)).toEqual([
      'VALIDITY_START_MISMATCH',
    ]);
    expect(codes(rebuildTx(tx.txHex, { invalidBefore: null }), expected)).toEqual([
      'BODY_KEY_MISSING',
    ]);
    expect(codes(tx.txHex, { ...expected, invalidBefore: null })).toEqual(['BODY_KEY_UNEXPECTED']);
    const plain = setup();
    expect(codes(plain.tx.txHex, { ...plain.expected, invalidBefore: start })).toEqual([
      'BODY_KEY_MISSING',
    ]);
  });

  it('refuses required signers other than the co-signer and the stake key', () => {
    const { tx, expected } = setup();
    const { cosignerKeyHash, stakeKeyHash } = expected.requirement;
    for (const signers of [
      [stakeKeyHash],
      [cosignerKeyHash, stakeKeyHash, keyHash(strangerKey)],
      [cosignerKeyHash, keyHash(paymentKey)],
    ]) {
      expect(codes(rebuildTx(tx.txHex, { requiredSigners: signers }), expected)).toContain(
        'REQUIRED_SIGNERS_MISMATCH',
      );
    }
  });

  it('refuses a missing, wrong or unexpected donation', () => {
    const { tx, expected } = setup();
    expect(codes(rebuildTx(tx.txHex, { donation: 999_999_999n }), expected)).toEqual(
      expect.arrayContaining(['DONATION_MISMATCH']),
    );
    expect(codes(rebuildTx(tx.txHex, { donation: null }), expected)).toEqual(
      expect.arrayContaining(['BODY_KEY_MISSING', 'DONATION_MISMATCH']),
    );
    const noDonation = {
      ...expected,
      requirement: { ...PAYMENT_REQ, treasuryDonation: 0n },
    };
    const payment = setup(noDonation.requirement);
    expect(
      codes(rebuildTx(payment.tx.txHex, { donation: 1n }), {
        ...payment.expected,
      }),
    ).toEqual(expect.arrayContaining(['BODY_KEY_UNEXPECTED']));
  });

  it('refuses inputs other than the stored selection', () => {
    const { tx, expected } = setup();
    const swapped = { ...expected, inputs: [utxo({ txHash: txHashOf(0xcc) }), ...expected.inputs] };
    expect(codes(tx.txHex, swapped)).toEqual(
      expect.arrayContaining(['INPUTS_MISMATCH', 'CHANGE_OUTPUT_MISMATCH']),
    );
  });

  it('refuses a stored input a deposit may not spend', () => {
    const { tx, expected } = setup();
    const withDatum = {
      ...expected,
      inputs: [{ ...expected.inputs[0], datumHash: 'ee'.repeat(32) }, ...expected.inputs.slice(1)],
    };
    expect(codes(tx.txHex, withDatum)).toEqual(['INPUT_NOT_ELIGIBLE']);
  });

  it('refuses change sent anywhere but the first input address', () => {
    const { tx, expected } = setup();
    const reordered = { ...expected, inputs: [...expected.inputs].reverse() };
    expect(codes(tx.txHex, reordered)).toEqual(['CHANGE_OUTPUT_MISMATCH']);
  });

  it('refuses change that drops a token', () => {
    const { tx, expected } = setup();
    const change = output(expected.inputs[0].address, tx.change.lovelace);
    expect(codes(rebuildTx(tx.txHex, { outputs: [change] }), expected)).toEqual(
      expect.arrayContaining(['CHANGE_OUTPUT_MISMATCH']),
    );
  });

  it('refuses a payment output that is not exactly the payment', () => {
    const { tx, expected } = setup(PAYMENT_REQ);
    const change = output(expected.inputs[0].address, tx.change.lovelace, [['aa', 2n]]);
    for (const payment of [
      output(depositAddress, 100_000_001n),
      output(secondProposerAddress, 100_000_000n),
      output(depositAddress, 100_000_000n, [['bb', 1n]]),
    ]) {
      expect(codes(rebuildTx(tx.txHex, { outputs: [payment, change] }), expected)).toContain(
        'PAYMENT_OUTPUT_MISMATCH',
      );
    }
    expect(codes(rebuildTx(tx.txHex, { outputs: [change] }), expected)).toContain(
      'OUTPUTS_MISMATCH',
    );
  });

  it('refuses a payment output that carries a datum hash or an inline datum', () => {
    const { tx, expected } = setup(PAYMENT_REQ);
    const change = output(expected.inputs[0].address, tx.change.lovelace, [['aa', 2n]]);
    const withHash = output(depositAddress, 100_000_000n);
    withHash.set_data_hash(DataHash.from_hex('ee'.repeat(32)));
    const withInline = output(depositAddress, 100_000_000n);
    withInline.set_plutus_data(PlutusData.from_hex('d87980'));
    for (const payment of [withHash, withInline]) {
      const found = codes(rebuildTx(tx.txHex, { outputs: [payment, change] }), expected);
      // The datum also makes the transaction larger than its fee pays for.
      expect(found.filter((code) => code !== 'FEE_BELOW_MINIMUM')).toEqual([
        'PAYMENT_OUTPUT_MISMATCH',
      ]);
    }
  });

  it('refuses outputs below their minimum ada or above the value size', () => {
    const { tx, expected } = setup(PAYMENT_REQ);
    expect(
      codes(tx.txHex, {
        ...expected,
        protocolParams: { ...PARAMS, coinsPerUtxoByte: 10_000_000n },
      }),
    ).toContain('OUTPUT_BELOW_MIN_UTXO');
    expect(
      codes(tx.txHex, { ...expected, protocolParams: { ...PARAMS, maxValueSize: 10 } }),
    ).toContain('OUTPUT_VALUE_TOO_LARGE');
  });

  it('refuses a transaction over the maximum size, whose fee is then over the cap too', () => {
    const { tx, expected } = setup();
    expect(codes(tx.txHex, { ...expected, protocolParams: { ...PARAMS, maxTxSize: 400 } })).toEqual(
      ['FEE_ABOVE_CAP', 'TX_TOO_LARGE'],
    );
  });

  it('refuses a witness set holding anything but vkey witnesses', () => {
    const { tx, expected } = setup();
    const scripts = NativeScripts.new();
    scripts.add(NativeScript.new_script_pubkey(ScriptPubkey.new(stakeKey.to_public().hash())));
    const witnessSet = TransactionWitnessSet.new();
    witnessSet.set_native_scripts(scripts);
    expect(codes(rebuildTx(tx.txHex, { witnessSet }), expected)).toContain(
      'WITNESS_SET_NOT_VKEY_ONLY',
    );
  });

  it('refuses a transaction marked invalid', () => {
    const { tx, expected } = setup();
    const bytes = Buffer.from(tx.txHex, 'hex');
    const flag = 1 + tx.bodyHex.length / 2 + 1;
    expect(bytes[flag]).toBe(0xf5);
    bytes[flag] = 0xf4;
    expect(codes(bytes.toString('hex'), expected)).toEqual(['TX_FLAG_INVALID']);
  });

  it.each([
    ['not hex', 'zz'],
    ['empty', ''],
    ['a bare integer', '00'],
    ['trailing bytes', 'TRAILING'],
  ])('refuses bytes that are %s', (_name, hex) => {
    const { tx, expected } = setup();
    const input = hex === 'TRAILING' ? `${tx.txHex}00` : hex;
    expect(codes(input, expected)).toEqual(['TX_UNDECODABLE']);
  });

  it('refuses an expectation it cannot check against', () => {
    const { tx, expected } = setup();
    for (const bad of [
      null,
      { ...expected, inputs: [] },
      { ...expected, ttl: -1 },
      { ...expected, invalidBefore: -1 },
      { ...expected, invalidBefore: 1.5 },
      { ...expected, invalidBefore: expected.ttl },
      { ...expected, protocolParams: { ...PARAMS, minFeeB: 0n } },
      { ...expected, requirement: { ...expected.requirement, stakeKeyHash: 'ab' } },
    ]) {
      expect(codes(tx.txHex, bad as DepositTxExpectation)).toEqual(['INVALID_EXPECTATION']);
    }
  });

  it('accepts the same transaction re-encoded with map outputs and tagged sets', () => {
    const { tx, expected } = setup(PAYMENT_REQ);
    const body = cbor.decodeFirstSync(Buffer.from(tx.bodyHex, 'hex'), { preferMap: true }) as Map<
      number,
      unknown
    >;
    const tagged = (items: unknown): cbor.Tagged => new cbor.Tagged(258, items);
    body.set(0, tagged(body.get(0)));
    body.set(14, tagged(body.get(14)));
    const [payment, change] = body.get(1) as [Buffer, unknown][];
    body.set(1, [
      new Map<number, unknown>([
        [0, payment[0]],
        [1, payment[1]],
      ]),
      change,
    ]);
    // Re-price for the larger encoding and take the difference out of change.
    const priced = (fee: bigint): Buffer => {
      body.set(2, Number(fee));
      const changeValue = change[1] as [number, unknown];
      body.set(1, [
        (body.get(1) as unknown[])[0],
        [change[0], [Number(tx.change.lovelace + tx.fee - fee), changeValue[1]]],
      ]);
      return cbor.encode(body);
    };
    let fee = tx.fee;
    for (let i = 0; i < 3; i++) {
      const size =
        1 +
        priced(fee).length +
        dummyWitnessSet(tx.witnessCount).length +
        1 +
        tx.auxiliaryDataHex.length / 2;
      fee = ledgerMinFee(size, PARAMS.minFeeA, PARAMS.minFeeB);
    }
    const reencoded = joinTransaction(
      priced(fee),
      Buffer.from([0xa0]),
      Buffer.from(tx.auxiliaryDataHex, 'hex'),
    ).toString('hex');
    expect(fee).toBeGreaterThan(tx.fee);
    const result = assertDepositTxShape(reencoded, expected);
    expect(result).toMatchObject({ ok: true, fee });
  });
});
