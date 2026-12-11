import {
  BaseAddress,
  BigNum,
  Credential,
  FixedTransaction,
  LinearFee,
  PointerAddress,
  Pointer,
  ScriptHash,
  Transaction,
  min_fee,
} from '@emurgo/cardano-serialization-lib-nodejs';
import { bech32 } from 'bech32';
import blake from 'blakejs';
import cbor from 'cbor';
import { describe, expect, it } from 'vitest';

import {
  PARAMS,
  BINDING_ID,
  SALT,
  TIP_SLOT,
  asset,
  baseAddress,
  cosignerKey,
  depositAddress,
  enterpriseAddress,
  keyHash,
  otherStakeKey,
  paymentKey,
  rebuildTx,
  requirement,
  secondPaymentKey,
  secondProposerAddress,
  stakeKey,
  txHashOf,
  utxo,
  walletWitnessSet,
  witness,
} from '../__fixtures__/depositTx.js';
import { assembleDepositTx } from './assembleDepositTx.js';
import { assertDepositTxShape } from './assertDepositTxShape.js';
import { buildDepositTx } from './buildDepositTx.js';
import {
  depositFeeCap,
  type BuildDepositTxParams,
  type DepositRequirement,
  type DepositTxRecord,
} from './depositTx.js';
import type { ChainUtxo } from './provider.js';
import { ledgerMinFee } from './txBytes.js';

const { blake2b } = blake;

/** A donation with one text line, paid from two inputs under two payment keys. */
const DONATION_CANDIDATES: ChainUtxo[] = [
  utxo({ txHash: txHashOf(0xa1), index: 0, lovelace: 600_000_000n }),
  utxo({
    txHash: txHashOf(0xb2),
    index: 1,
    lovelace: 700_000_000n,
    address: secondProposerAddress,
  }),
];

/** A payment with no text lines and no donation, paid from one input carrying tokens. */
const PAYMENT_REQUIREMENT = requirement({
  treasuryDonation: 0n,
  payment: { address: depositAddress, amount: 100_000_000n },
  message: { lines: [], bindingId: BINDING_ID, salt: SALT },
});
const PAYMENT_CANDIDATES: ChainUtxo[] = [
  utxo({
    txHash: txHashOf(0xc3),
    index: 2,
    lovelace: 150_000_000n,
    assets: [asset('746f6b656e', 5n), asset('', 7n)],
  }),
];

const GOLDEN_DONATION = {
  txId: '16a2591b2fd62fdb230efef14e51a8baaf7e1052e09a8b87d2fbe5ffc5220dab',
  txHex:
    '84a70082825820a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a100825820b2' +
    'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b201018182583900b89520cd956f' +
    '7b0adbba16df0d26bd015a427955e3bf8faae069118d008b47844d92812fc30d1f0ac9b6fbf38778ccba9db8' +
    '312ad90790791a11debf5b021a0002e3a5031a086c88d807582010f1fb20fc85c34b2866811dc168942b14a0' +
    '61845255a42c4576256e0ba8d19f0e82581c008b47844d92812fc30d1f0ac9b6fbf38778ccba9db8312ad907' +
    '9079581c8a95c8ed588306ea88860b54eb0c65e77dfab999789cc5e6ca008799161a3b9aca00a0f5a11902a2' +
    'a1636d736782781d496e74657273656374204275646765742032303237206465706f73697478403530333532' +
    '3738393462643964356363393264386664663064393532383466333130356433343038303831313866373835' +
    '383961313362383233663930323230',
};
const GOLDEN_PAYMENT = {
  txId: 'b39b37b85eb2c39c181dc2179f98c2c1fa4e160452182e2d9772d08e9d8789a2',
  txHex:
    '84a60081825820c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c30201828258' +
    '1d60fd5939fb5601e5b41eee666dba14c0a7d151d4cd9b0e16691ce3a9a41a05f5e100825839000d6a577e94' +
    '41ad8ed9663931906e4d43ece8f82c712b1d0235affb06008b47844d92812fc30d1f0ac9b6fbf38778ccba9d' +
    'b8312ad9079079821a02f81d2fa1581cabababababababababababababababababababababababababababab' +
    'a2400745746f6b656e05021a0002d351031a086c88d807582013a3317094b809cb5538d7b5adfdd1f12f0170' +
    'a515a7c1ad31979d0ffd416daf0e82581c008b47844d92812fc30d1f0ac9b6fbf38778ccba9db8312ad90790' +
    '79581c8a95c8ed588306ea88860b54eb0c65e77dfab999789cc5e6ca008799a0f5a11902a2a1636d73678178' +
    '4035303335323738393462643964356363393264386664663064393532383466333130356433343038303831' +
    '313866373835383961313362383233663930323230',
};

function build(overrides: Partial<BuildDepositTxParams> = {}): ReturnType<typeof buildDepositTx> {
  return buildDepositTx({
    requirement: requirement(),
    candidates: DONATION_CANDIDATES,
    tipSlot: TIP_SLOT,
    protocolParams: PARAMS,
    ...overrides,
  });
}

function built(overrides: Partial<BuildDepositTxParams> = {}): DepositTxRecord {
  const result = build(overrides);
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
  return result.tx;
}

function expectRefusal(overrides: Partial<BuildDepositTxParams>, code: string): void {
  const result = build(overrides);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.code).toBe(code);
}

function addressBytes(address: string): Buffer {
  return Buffer.from(bech32.fromWords(bech32.decode(address, 1023).words));
}

function blake256(bytes: Uint8Array): Buffer {
  return Buffer.from(blake2b(bytes, undefined, 32));
}

/** Decodes with the `cbor` package, which shares no code with CSL or the helpers' reader. */
function decode(hex: string): unknown {
  return cbor.decodeFirstSync(Buffer.from(hex, 'hex'), {
    preferMap: true,
    preventDuplicateKeys: true,
  });
}

/** Signs a record's body with the wallet keys and the co-signer and returns the final transaction. */
function signAndAssemble(
  tx: DepositTxRecord,
  req: DepositRequirement,
  walletKeys = [paymentKey, secondPaymentKey, stakeKey],
): string {
  const result = assembleDepositTx({
    expected: { requirement: req, inputs: tx.inputs, ttl: tx.ttl, protocolParams: PARAMS },
    bodyHex: tx.bodyHex,
    auxiliaryDataHex: tx.auxiliaryDataHex,
    walletWitness: walletWitnessSet(walletKeys, tx.txId),
    cosignerWitness: witness(cosignerKey, tx.txId),
  });
  if (!result.ok || result.stage !== 'assembled') throw new Error(JSON.stringify(result));
  return result.txHex;
}

describe('buildDepositTx golden vectors', () => {
  it('builds a donation with a text line to the same bytes every time', () => {
    const tx = built();
    expect(tx.txId).toBe(GOLDEN_DONATION.txId);
    expect(tx.txHex).toBe(GOLDEN_DONATION.txHex);
    expect(tx.witnessCount).toBe(4);
    expect(tx.ttl).toBe(TIP_SLOT + 1_800);
  });

  it('builds a payment with no text lines to the same bytes every time', () => {
    const tx = built({ requirement: PAYMENT_REQUIREMENT, candidates: PAYMENT_CANDIDATES });
    expect(tx.txId).toBe(GOLDEN_PAYMENT.txId);
    expect(tx.txHex).toBe(GOLDEN_PAYMENT.txHex);
    expect(tx.witnessCount).toBe(3);
  });
});

describe('buildDepositTx bytes, read by an independent decoder', () => {
  const cases = [
    {
      name: 'donation with a text line',
      req: requirement(),
      candidates: DONATION_CANDIDATES,
      keys: [0, 1, 2, 3, 7, 14, 22],
      lines: ['Intersect Budget 2027 deposit'],
    },
    {
      name: 'payment with no text lines',
      req: PAYMENT_REQUIREMENT,
      candidates: PAYMENT_CANDIDATES,
      keys: [0, 1, 2, 3, 7, 14],
      lines: [],
    },
  ];

  it.each(cases)('$name', ({ req, candidates, keys, lines }) => {
    const tx = built({ requirement: req, candidates });
    const root = decode(tx.txHex) as [Map<number, unknown>, Map<number, unknown>, boolean, unknown];

    expect(Array.isArray(root)).toBe(true);
    expect(root).toHaveLength(4);
    const [body, witnessSet, isValid, aux] = root;
    expect(isValid).toBe(true);
    expect(witnessSet.size).toBe(0);
    expect([...body.keys()].sort((a, b) => a - b)).toEqual(keys);

    // Inputs: exactly the selection, in ledger order.
    const inputs = body.get(0) as [Buffer, number][];
    const refs = inputs.map(([id, index]) => `${id.toString('hex')}#${index}`);
    expect(refs).toEqual(
      tx.inputs.map((u) => `${u.txHash}#${u.index}`).sort((a, b) => (a < b ? -1 : 1)),
    );

    // Outputs: the payment first when there is one, then the change.
    const outputs = body.get(1) as [Buffer, unknown][];
    expect(outputs).toHaveLength(req.payment ? 2 : 1);
    if (req.payment) {
      expect(outputs[0]).toEqual([addressBytes(req.payment.address), 100_000_000]);
    }
    const [changeAddress, changeValue] = outputs[outputs.length - 1];
    expect(changeAddress.equals(addressBytes(tx.inputs[0].address))).toBe(true);
    const tokens = candidates.flatMap((u) => u.assets);
    if (tokens.length === 0) {
      expect(BigInt(changeValue as number)).toBe(tx.change.lovelace);
    } else {
      const [coin, multiAsset] = changeValue as [number, Map<Buffer, Map<Buffer, number>>];
      expect(BigInt(coin)).toBe(tx.change.lovelace);
      const decoded = [...multiAsset].flatMap(([policy, names]) =>
        [...names].map(([name, qty]) => [policy.toString('hex'), name.toString('hex'), qty]),
      );
      expect(decoded.sort()).toEqual(
        tokens.map((t) => [t.policyId, t.assetName, Number(t.quantity)]).sort(),
      );
    }

    // Value is conserved.
    const fee = BigInt(body.get(2) as number);
    expect(fee).toBe(tx.fee);
    const paid = outputs.reduce(
      (sum, [, value]) => sum + BigInt(Array.isArray(value) ? value[0] : (value as number)),
      0n,
    );
    const spent = tx.inputs.reduce((sum, u) => sum + u.lovelace, 0n);
    expect(spent).toBe(paid + fee + req.treasuryDonation);

    expect(body.get(3)).toBe(TIP_SLOT + 1_800);
    expect(body.has(8)).toBe(false);

    // Required signers: exactly the co-signer and the stake key.
    const signers = (body.get(14) as Buffer[]).map((b) => b.toString('hex')).sort();
    expect(signers).toEqual([req.cosignerKeyHash, req.stakeKeyHash].sort());

    if (req.treasuryDonation > 0n)
      expect(BigInt(body.get(22) as number)).toBe(req.treasuryDonation);

    // The message: label 674, any text lines, then the salted hash; key 7 is its hash.
    const auxHex = tx.auxiliaryDataHex;
    expect(tx.txHex.endsWith(auxHex)).toBe(true);
    expect((body.get(7) as Buffer).equals(blake256(Buffer.from(auxHex, 'hex')))).toBe(true);
    const metadata = aux as Map<number, Map<string, string[]>>;
    expect([...metadata.keys()]).toEqual([674]);
    const msg = metadata.get(674) as Map<string, string[]>;
    expect([...msg.keys()]).toEqual(['msg']);
    const hashLine = blake256(
      Buffer.concat([Buffer.from(BINDING_ID, 'utf8'), Buffer.from(SALT, 'hex')]),
    ).toString('hex');
    expect(msg.get('msg')).toEqual([...lines, hashLine]);
    expect(hashLine).toMatch(/^[0-9a-f]{64}$/);

    // The body hash is the transaction id CSL computes from the same bytes.
    expect(FixedTransaction.from_hex(tx.txHex).transaction_hash().to_hex()).toBe(tx.txId);
    expect(
      assertDepositTxShape(tx.txHex, {
        requirement: req,
        inputs: tx.inputs,
        ttl: tx.ttl,
        protocolParams: PARAMS,
      }),
    ).toEqual({ ok: true, txId: tx.txId, fee: tx.fee });
  });
});

describe('buildDepositTx and the builder traps', () => {
  it('never accepts a fee of 1 lovelace', () => {
    const tx = built();
    const expected = {
      requirement: requirement(),
      inputs: tx.inputs,
      ttl: tx.ttl,
      protocolParams: PARAMS,
    };
    const result = assertDepositTxShape(rebuildTx(tx.txHex, { fee: 1n }), expected);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.violations.map((v) => v.code)).toContain('FEE_BELOW_MINIMUM');
    }
    expect(tx.fee).toBeGreaterThan(1n);
  });

  it('adds an input rather than burn a leftover below the minimum change into the fee', () => {
    // The first input covers the donation and the fee but leaves about 0.5 ada.
    const tight = utxo({ txHash: txHashOf(0xd4), lovelace: 1_000_700_000n });
    const small = utxo({ txHash: txHashOf(0xe5), lovelace: 5_000_000n });

    const alone = build({ candidates: [tight] });
    expect(alone).toMatchObject({ ok: false, code: 'INSUFFICIENT_FUNDS' });

    const tx = built({ candidates: [tight, small] });
    expect(tx.inputs.map((u) => u.txHash)).toEqual([tight.txHash, small.txHash]);
    const signed = signAndAssemble(tx, requirement(), [paymentKey, stakeKey]);
    expect(tx.fee).toBe(ledgerMinFee(signed.length / 2, PARAMS.minFeeA, PARAMS.minFeeB));
    expect(tx.change.lovelace).toBe(1_005_700_000n - 1_000_000_000n - tx.fee);
  });

  it('refuses a transaction whose leftover went into the fee', () => {
    const tx = built();
    const burned = rebuildTx(tx.txHex, { outputs: [], fee: tx.fee + tx.change.lovelace });
    const result = assertDepositTxShape(burned, {
      requirement: requirement(),
      inputs: tx.inputs,
      ttl: tx.ttl,
      protocolParams: PARAMS,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.violations.map((v) => v.code)).toEqual(
        expect.arrayContaining(['OUTPUTS_MISMATCH', 'FEE_ABOVE_CAP']),
      );
    }
  });

  it('prices one witness per input payment key plus the co-signer and the stake key', () => {
    const tx = built();
    expect(tx.paymentKeyHashes).toEqual([keyHash(secondPaymentKey), keyHash(paymentKey)]);
    expect(tx.witnessCount).toBe(4);

    // Signed with all four, the transaction needs exactly the fee it pays.
    const signed = signAndAssemble(tx, requirement());
    expect(tx.fee).toBe(ledgerMinFee(signed.length / 2, PARAMS.minFeeA, PARAMS.minFeeB));
    // CSL counts the validity flag byte the ledger leaves out, so it asks one byte more.
    const linear = LinearFee.new(BigNum.from_str('44'), BigNum.from_str('155381'));
    expect(BigInt(min_fee(Transaction.from_hex(signed), linear).to_str())).toBe(tx.fee + 44n);

    // A fee priced for the input keys alone is short by two witnesses of 101 bytes each.
    const short = rebuildTx(tx.txHex, { fee: tx.fee - 2n * 101n * 44n });
    const result = assertDepositTxShape(short, {
      requirement: requirement(),
      inputs: tx.inputs,
      ttl: tx.ttl,
      protocolParams: PARAMS,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.violations.map((v) => v.code)).toContain('FEE_BELOW_MINIMUM');
    }
  });

  it('prices a payment key shared by two inputs once', () => {
    const tx = built({
      candidates: [
        utxo({ txHash: txHashOf(0xa1), lovelace: 600_000_000n }),
        utxo({ txHash: txHashOf(0xa2), lovelace: 600_000_000n }),
      ],
    });
    expect(tx.paymentKeyHashes).toEqual([keyHash(paymentKey)]);
    expect(tx.witnessCount).toBe(3);
  });
});

describe('buildDepositTx input selection', () => {
  it('takes ada-only outputs before token outputs, largest first', () => {
    const tokens = utxo({
      txHash: txHashOf(0x01),
      lovelace: 5_000_000_000n,
      assets: [asset('aa', 1n)],
    });
    const small = utxo({ txHash: txHashOf(0x02), lovelace: 100_000_000n });
    const large = utxo({ txHash: txHashOf(0x03), lovelace: 2_000_000_000n });
    const tx = built({ candidates: [tokens, small, large] });
    expect(tx.inputs.map((u) => u.txHash)).toEqual([large.txHash]);
    expect(tx.change.assets).toEqual([]);
  });

  it('falls back to token outputs and carries every token to change', () => {
    const a = utxo({
      txHash: txHashOf(0x01),
      lovelace: 600_000_000n,
      assets: [asset('aa', 1n), asset('bb', 2n)],
    });
    const b = utxo({ txHash: txHashOf(0x02), lovelace: 500_000_000n, assets: [asset('aa', 3n)] });
    const tx = built({ candidates: [a, b] });
    expect(tx.change.assets).toEqual([asset('aa', 4n), asset('bb', 2n)]);
  });

  it('spends the required input first and sends change to its address', () => {
    const required = utxo({
      txHash: txHashOf(0x09),
      lovelace: 50_000_000n,
      address: secondProposerAddress,
    });
    const large = utxo({ txHash: txHashOf(0x03), lovelace: 2_000_000_000n });
    const tx = built({
      candidates: [large, required],
      requiredInput: `${required.txHash.toUpperCase()}#0`,
    });
    expect(tx.inputs.map((u) => u.txHash)).toEqual([required.txHash, large.txHash]);
    expect(tx.change.address).toBe(secondProposerAddress);
  });

  it('refuses when the required input is not eligible', () => {
    const spent = utxo({ txHash: txHashOf(0x09), spent: true });
    expectRefusal(
      { candidates: [...DONATION_CANDIDATES, spent], requiredInput: `${spent.txHash}#0` },
      'REQUIRED_INPUT_UNAVAILABLE',
    );
    expectRefusal({ requiredInput: 'not-a-ref' }, 'REQUIRED_INPUT_UNAVAILABLE');
  });

  it('drops every candidate a deposit may not spend', () => {
    const scriptAddress = BaseAddress.new(
      0,
      Credential.from_scripthash(ScriptHash.from_hex('cd'.repeat(28))),
      Credential.from_keyhash(stakeKey.to_public().hash()),
    )
      .to_address()
      .to_bech32();
    const pointerAddress = PointerAddress.new(
      0,
      Credential.from_keyhash(paymentKey.to_public().hash()),
      Pointer.new_pointer(BigNum.from_str('1'), BigNum.from_str('2'), BigNum.from_str('3')),
    )
      .to_address()
      .to_bech32();
    const ineligible = [
      utxo({ spent: true }),
      utxo({ spent: null as unknown as boolean }),
      utxo({ datumHash: 'ee'.repeat(32) }),
      utxo({ inlineDatum: 'd87980' }),
      utxo({ referenceScriptHash: 'ff'.repeat(28) }),
      utxo({ address: baseAddress(paymentKey, otherStakeKey) }),
      utxo({ address: enterpriseAddress(paymentKey) }),
      utxo({ address: scriptAddress }),
      utxo({ address: pointerAddress }),
      utxo({ address: baseAddress(paymentKey, stakeKey, 1) }),
      utxo({ lovelace: 0n }),
      utxo({ txHash: 'zz' }),
      utxo({ assets: [asset('aa', 0n)] }),
      utxo({ assets: [{ policyId: 'ab', assetName: '', quantity: 1n }] }),
    ];
    expectRefusal({ candidates: ineligible }, 'NO_ELIGIBLE_INPUTS');
  });

  it('counts a candidate listed twice once', () => {
    const one = utxo({ lovelace: 1_100_000_000n });
    const tx = built({ candidates: [one, { ...one }] });
    expect(tx.inputs).toHaveLength(1);
  });

  it('refuses when the candidates cannot cover the deposit', () => {
    expectRefusal({ candidates: [utxo({ lovelace: 900_000_000n })] }, 'INSUFFICIENT_FUNDS');
  });

  it('refuses rather than spend more than 20 inputs', () => {
    const many = Array.from({ length: 21 }, (_, i) =>
      utxo({ txHash: txHashOf(i + 1), lovelace: 50_000_000n }),
    );
    expectRefusal({ candidates: many }, 'TOO_MANY_INPUTS');
  });

  it('skips a token output that would overfill the change value', () => {
    const tokens = utxo({
      txHash: txHashOf(0x01),
      lovelace: 900_000_000n,
      assets: [asset('aa', 1n)],
    });
    const ada = utxo({ txHash: txHashOf(0x02), lovelace: 400_000_000n });
    const ada2 = utxo({ txHash: txHashOf(0x03), lovelace: 700_000_000n });
    const tx = built({
      candidates: [tokens, ada, ada2],
      protocolParams: { ...PARAMS, maxValueSize: 20 },
    });
    expect(tx.inputs.map((u) => u.txHash)).toEqual([ada2.txHash, ada.txHash]);
    expectRefusal(
      {
        candidates: [tokens, ada],
        requiredInput: `${tokens.txHash}#0`,
        protocolParams: { ...PARAMS, maxValueSize: 20 },
      },
      'CHANGE_VALUE_TOO_LARGE',
    );
  });
});

describe('buildDepositTx shape', () => {
  it('writes no donation when the donation is zero', () => {
    const tx = built({ requirement: PAYMENT_REQUIREMENT, candidates: PAYMENT_CANDIDATES });
    const [body] = decode(tx.txHex) as [Map<number, unknown>];
    expect(body.has(22)).toBe(false);
  });

  it('writes the donation and the payment together', () => {
    const req = requirement({ payment: { address: depositAddress, amount: 100_000_000n } });
    const tx = built({ requirement: req });
    const [body] = decode(tx.txHex) as [Map<number, unknown>];
    expect(body.get(22)).toBe(1_000_000_000);
    expect((body.get(1) as unknown[]).length).toBe(2);
  });

  it('accepts a 64-byte line of multibyte characters and refuses a 65-byte line', () => {
    const ok = requirement({
      message: { lines: ['é'.repeat(32)], bindingId: BINDING_ID, salt: SALT },
    });
    expect(build({ requirement: ok }).ok).toBe(true);
    const long = requirement({
      message: { lines: ['a'.repeat(65)], bindingId: BINDING_ID, salt: SALT },
    });
    expectRefusal({ requirement: long }, 'MESSAGE_LINE_TOO_LONG');
  });

  it('refuses a payment below its minimum ada', () => {
    const req = requirement({ payment: { address: depositAddress, amount: 500_000n } });
    expectRefusal({ requirement: req }, 'PAYMENT_BELOW_MIN_UTXO');
  });

  it('builds at the maximum size, within the fee cap, and refuses one byte less', () => {
    const tx = built();
    const signedSize = signAndAssemble(tx, requirement()).length / 2;
    const atLimit = { ...PARAMS, maxTxSize: signedSize };
    const fitted = built({ protocolParams: atLimit });
    expect(fitted.txHex).toBe(tx.txHex);
    expect(fitted.fee).toBeLessThanOrEqual(depositFeeCap(atLimit));
    expect(
      assertDepositTxShape(fitted.txHex, {
        requirement: requirement(),
        inputs: fitted.inputs,
        ttl: fitted.ttl,
        protocolParams: atLimit,
      }),
    ).toMatchObject({ ok: true });
    expectRefusal({ protocolParams: { ...PARAMS, maxTxSize: signedSize - 1 } }, 'TX_TOO_LARGE');
  });

  it('pays far less than the fee cap for an ordinary deposit', () => {
    expect(depositFeeCap(PARAMS)).toBe(876_277n);
    expect(built().fee).toBeLessThan(depositFeeCap(PARAMS));
  });

  it.each([
    ['no params', null],
    ['a bad network', { requirement: requirement({ networkId: 2 as 0 }) }],
    ['a bad stake key hash', { requirement: requirement({ stakeKeyHash: 'ab' }) }],
    ['a bad co-signer key hash', { requirement: requirement({ cosignerKeyHash: 'ab' }) }],
    [
      'the co-signer as the stake key',
      { requirement: requirement({ cosignerKeyHash: keyHash(stakeKey) }) },
    ],
    ['a negative donation', { requirement: requirement({ treasuryDonation: -1n }) }],
    [
      'a number donation',
      { requirement: requirement({ treasuryDonation: 1 as unknown as bigint }) },
    ],
    ['nothing to pay', { requirement: requirement({ treasuryDonation: 0n, payment: null }) }],
    [
      'a payment on another network',
      {
        requirement: requirement({
          payment: { address: enterpriseAddress(paymentKey, 1), amount: 5_000_000n },
        }),
      },
    ],
    [
      'a zero payment',
      { requirement: requirement({ payment: { address: depositAddress, amount: 0n } }) },
    ],
    ['no message', { requirement: requirement({ message: null as never }) }],
    [
      'message lines that are not strings',
      {
        requirement: requirement({
          message: { lines: [1 as unknown as string], bindingId: BINDING_ID, salt: SALT },
        }),
      },
    ],
    [
      'an empty binding id',
      { requirement: requirement({ message: { lines: [], bindingId: '', salt: SALT } }) },
    ],
    [
      'a short salt',
      {
        requirement: requirement({ message: { lines: [], bindingId: BINDING_ID, salt: 'ab' } }),
      },
    ],
    ['a bad fee parameter', { protocolParams: { ...PARAMS, minFeeA: 0n } }],
    ['a bad size parameter', { protocolParams: { ...PARAMS, maxTxSize: 1.5 } }],
    ['a negative tip', { tipSlot: -1 }],
    ['candidates that are not a list', { candidates: null as never }],
  ])('refuses %s as an invalid request', (_name, overrides) => {
    const result =
      overrides === null
        ? buildDepositTx(null as never)
        : build(overrides as Partial<BuildDepositTxParams>);
    expect(result).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
  });
});
