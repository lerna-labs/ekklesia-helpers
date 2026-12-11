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
  CODE,
  PARAMS,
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

/** A vote's window around the tip, ending before the tip's own 1800-slot validity. */
const WINDOW = { invalidBefore: TIP_SLOT - 86_400, invalidHereafter: TIP_SLOT + 900 };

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
  message: { lines: [], code: CODE },
});
const PAYMENT_CANDIDATES: ChainUtxo[] = [
  utxo({
    txHash: txHashOf(0xc3),
    index: 2,
    lovelace: 150_000_000n,
    assets: [asset('746f6b656e', 5n), asset('', 7n)],
  }),
];

const TEXT_LINE = 'Intersect Budget 2027 deposit';
/** A donation and a payment in one transaction, with a text line. */
const BOTH_REQUIREMENT = requirement({
  payment: { address: depositAddress, amount: 100_000_000n },
});

/** The other kinds the bytes are pinned for, each built in {@link WINDOW}. */
const WINDOWED_KINDS = {
  donationNoText: {
    requirement: requirement({ message: { lines: [], code: CODE } }),
    candidates: DONATION_CANDIDATES,
  },
  paymentWithText: {
    requirement: { ...PAYMENT_REQUIREMENT, message: { lines: [TEXT_LINE], code: CODE } },
    candidates: PAYMENT_CANDIDATES,
  },
  bothWithText: { requirement: BOTH_REQUIREMENT, candidates: DONATION_CANDIDATES },
  bothNoText: {
    requirement: { ...BOTH_REQUIREMENT, message: { lines: [], code: CODE } },
    candidates: DONATION_CANDIDATES,
  },
};

const GOLDEN_DONATION = {
  txId: 'a70d5b226dc401ce483cf14a584e0801cafad552b6f37af519aee0f3d06a2ce1',
  txHex:
    '84a80082825820a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a100825820b2' +
    'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b201018182583900b89520cd956f' +
    '7b0adbba16df0d26bd015a427955e3bf8faae069118d008b47844d92812fc30d1f0ac9b6fbf38778ccba9db8' +
    '312ad90790791a11debe53021a0002e4ad031a086c85540758203feeba5661825e3c6b56d66166773c8ecf03' +
    '0af0a9051a6a6d88826b3907539b081a086b30500e82581c008b47844d92812fc30d1f0ac9b6fbf38778ccba' +
    '9db8312ad9079079581c8a95c8ed588306ea88860b54eb0c65e77dfab999789cc5e6ca008799161a3b9aca00' +
    'a0f5a11902a2a1636d736782781d496e74657273656374204275646765742032303237206465706f73697478' +
    '4063346165336265326231656361616137353961316661613336323633623734373964343733623363363135' +
    '646433353638393435333563313939353831336636',
};
const GOLDEN_PAYMENT = {
  txId: '0806fd09b75c6059d6c033f55979339eb2ab7ed347a75b9af78671573e646fba',
  txHex:
    '84a60081825820c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c30201828258' +
    '1d60fd5939fb5601e5b41eee666dba14c0a7d151d4cd9b0e16691ce3a9a41a05f5e100825839000d6a577e94' +
    '41ad8ed9663931906e4d43ece8f82c712b1d0235affb06008b47844d92812fc30d1f0ac9b6fbf38778ccba9d' +
    'b8312ad9079079821a02f81d2fa1581cabababababababababababababababababababababababababababab' +
    'a2400745746f6b656e05021a0002d351031a086c88d80758204f1d6707a3fd10ff6fc2ff3014b114adb75835' +
    '76283441f80bda4e2cbd2e30a20e82581c008b47844d92812fc30d1f0ac9b6fbf38778ccba9db8312ad90790' +
    '79581c8a95c8ed588306ea88860b54eb0c65e77dfab999789cc5e6ca008799a0f5a11902a2a1636d73678178' +
    '4063346165336265326231656361616137353961316661613336323633623734373964343733623363363135' +
    '646433353638393435333563313939353831336636',
};

const GOLDEN_DONATION_NO_TEXT = {
  txId: 'afd59dfda80400da9437d1fa5078e1ff2e1fad457a55f776df03bdf141281071',
  txHex:
    '84a80082825820a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a100825820b2' +
    'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b201018182583900b89520cd956f' +
    '7b0adbba16df0d26bd015a427955e3bf8faae069118d008b47844d92812fc30d1f0ac9b6fbf38778ccba9db8' +
    '312ad90790791a11dec3a7021a0002df59031a086c85540758204f1d6707a3fd10ff6fc2ff3014b114adb758' +
    '3576283441f80bda4e2cbd2e30a2081a086b30500e82581c008b47844d92812fc30d1f0ac9b6fbf38778ccba' +
    '9db8312ad9079079581c8a95c8ed588306ea88860b54eb0c65e77dfab999789cc5e6ca008799161a3b9aca00' +
    'a0f5a11902a2a1636d7367817840633461653362653262316563616161373539613166616133363236336237' +
    '34373964343733623363363135646433353638393435333563313939353831336636',
};
const GOLDEN_PAYMENT_WITH_TEXT = {
  txId: '9112907a3eedad4652e53d5c1c60f3f0fbafa1a73cb1648366310d4b0eb5d2ce',
  txHex:
    '84a70081825820c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c30201828258' +
    '1d60fd5939fb5601e5b41eee666dba14c0a7d151d4cd9b0e16691ce3a9a41a05f5e100825839000d6a577e94' +
    '41ad8ed9663931906e4d43ece8f82c712b1d0235affb06008b47844d92812fc30d1f0ac9b6fbf38778ccba9d' +
    'b8312ad9079079821a02f816d3a1581cabababababababababababababababababababababababababababab' +
    'a2400745746f6b656e05021a0002d9ad031a086c85540758203feeba5661825e3c6b56d66166773c8ecf030a' +
    'f0a9051a6a6d88826b3907539b081a086b30500e82581c008b47844d92812fc30d1f0ac9b6fbf38778ccba9d' +
    'b8312ad9079079581c8a95c8ed588306ea88860b54eb0c65e77dfab999789cc5e6ca008799a0f5a11902a2a1' +
    '636d736782781d496e74657273656374204275646765742032303237206465706f7369747840633461653362' +
    '6532623165636161613735396131666161333632363362373437396434373362336336313564643335363839' +
    '3435333563313939353831336636',
};
const GOLDEN_BOTH_WITH_TEXT = {
  txId: 'c4850ded4a1c42c9650388cdde27a80561ce99f2d557b975eceb35efc6a97737',
  txHex:
    '84a80082825820a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a100825820b2' +
    'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b201018282581d60fd5939fb5601' +
    'e5b41eee666dba14c0a7d151d4cd9b0e16691ce3a9a41a05f5e10082583900b89520cd956f7b0adbba16df0d' +
    '26bd015a427955e3bf8faae069118d008b47844d92812fc30d1f0ac9b6fbf38778ccba9db8312ad90790791a' +
    '0be8d6f7021a0002eb09031a086c85540758203feeba5661825e3c6b56d66166773c8ecf030af0a9051a6a6d' +
    '88826b3907539b081a086b30500e82581c008b47844d92812fc30d1f0ac9b6fbf38778ccba9db8312ad90790' +
    '79581c8a95c8ed588306ea88860b54eb0c65e77dfab999789cc5e6ca008799161a3b9aca00a0f5a11902a2a1' +
    '636d736782781d496e74657273656374204275646765742032303237206465706f7369747840633461653362' +
    '6532623165636161613735396131666161333632363362373437396434373362336336313564643335363839' +
    '3435333563313939353831336636',
};
const GOLDEN_BOTH_NO_TEXT = {
  txId: '52404aff0d02630e73d25e54744f9b11b2a6ba476a36d65e67b6f90bf3822d0e',
  txHex:
    '84a80082825820a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a100825820b2' +
    'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b201018282581d60fd5939fb5601' +
    'e5b41eee666dba14c0a7d151d4cd9b0e16691ce3a9a41a05f5e10082583900b89520cd956f7b0adbba16df0d' +
    '26bd015a427955e3bf8faae069118d008b47844d92812fc30d1f0ac9b6fbf38778ccba9db8312ad90790791a' +
    '0be8dc4b021a0002e5b5031a086c85540758204f1d6707a3fd10ff6fc2ff3014b114adb7583576283441f80b' +
    'da4e2cbd2e30a2081a086b30500e82581c008b47844d92812fc30d1f0ac9b6fbf38778ccba9db8312ad90790' +
    '79581c8a95c8ed588306ea88860b54eb0c65e77dfab999789cc5e6ca008799161a3b9aca00a0f5a11902a2a1' +
    '636d736781784063346165336265326231656361616137353961316661613336323633623734373964343733' +
    '623363363135646433353638393435333563313939353831336636',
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

/** A test network address with exactly these bytes, valid bech32 whatever they hold. */
function addressOf(hex: string): string {
  return bech32.encode('addr_test', bech32.toWords(Buffer.from(hex, 'hex')), 1023);
}

/** A payment of 5 ada to an address with exactly these bytes. */
function payingTo(hex: string): Partial<BuildDepositTxParams> {
  return { requirement: requirement({ payment: { address: addressOf(hex), amount: 5_000_000n } }) };
}

const HASH = 'ab'.repeat(28);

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
    expected: {
      requirement: req,
      inputs: tx.inputs,
      ttl: tx.ttl,
      invalidBefore: tx.invalidBefore,
      protocolParams: PARAMS,
    },
    bodyHex: tx.bodyHex,
    auxiliaryDataHex: tx.auxiliaryDataHex,
    walletWitness: walletWitnessSet(walletKeys, tx.txId),
    cosignerWitness: witness(cosignerKey, tx.txId),
  });
  if (!result.ok || result.stage !== 'assembled') throw new Error(JSON.stringify(result));
  return result.txHex;
}

describe('buildDepositTx golden vectors', () => {
  it('builds a donation with a text line, in a window, to the same bytes every time', () => {
    const tx = built(WINDOW);
    expect(tx.txId).toBe(GOLDEN_DONATION.txId);
    expect(tx.txHex).toBe(GOLDEN_DONATION.txHex);
    expect(tx.witnessCount).toBe(4);
    expect(tx.invalidBefore).toBe(WINDOW.invalidBefore);
    expect(tx.ttl).toBe(WINDOW.invalidHereafter);
  });

  it('builds a payment with no text lines and no window to the same bytes every time', () => {
    const tx = built({ requirement: PAYMENT_REQUIREMENT, candidates: PAYMENT_CANDIDATES });
    expect(tx.txId).toBe(GOLDEN_PAYMENT.txId);
    expect(tx.txHex).toBe(GOLDEN_PAYMENT.txHex);
    expect(tx.witnessCount).toBe(3);
    expect(tx.invalidBefore).toBeNull();
    expect(tx.ttl).toBe(TIP_SLOT + 1_800);
  });

  it.each([
    ['a donation with no text lines', WINDOWED_KINDS.donationNoText, GOLDEN_DONATION_NO_TEXT, 4],
    ['a payment with a text line', WINDOWED_KINDS.paymentWithText, GOLDEN_PAYMENT_WITH_TEXT, 3],
    [
      'a donation and a payment with a text line',
      WINDOWED_KINDS.bothWithText,
      GOLDEN_BOTH_WITH_TEXT,
      4,
    ],
    [
      'a donation and a payment with no text lines',
      WINDOWED_KINDS.bothNoText,
      GOLDEN_BOTH_NO_TEXT,
      4,
    ],
  ])('builds %s, in a window, to the same bytes every time', (_name, kind, golden, witnesses) => {
    const tx = built({ ...kind, ...WINDOW });
    expect(tx.txId).toBe(golden.txId);
    expect(tx.txHex).toBe(golden.txHex);
    expect(tx.witnessCount).toBe(witnesses);
    expect(tx.invalidBefore).toBe(WINDOW.invalidBefore);
    expect(tx.ttl).toBe(WINDOW.invalidHereafter);
  });
});

describe('buildDepositTx window', () => {
  const ib = 141_300_000;
  const ih = 141_400_000;

  function inWindow(tipSlot: number, window: Partial<BuildDepositTxParams>): DepositTxRecord {
    const tx = built({ tipSlot, ...window });
    const [body] = decode(tx.txHex) as [Map<number, unknown>];
    expect(body.get(3)).toBe(tx.ttl);
    expect(body.get(8)).toBe(tx.invalidBefore ?? undefined);
    expect(
      assertDepositTxShape(tx.txHex, {
        requirement: requirement(),
        inputs: tx.inputs,
        ttl: tx.ttl,
        invalidBefore: tx.invalidBefore,
        protocolParams: PARAMS,
      }),
    ).toMatchObject({ ok: true });
    return tx;
  }

  it('builds with the tip at the window start', () => {
    const tx = inWindow(ib, { invalidBefore: ib, invalidHereafter: ih });
    expect(tx.invalidBefore).toBe(ib);
    expect(tx.ttl).toBe(ib + 1_800);
  });

  it('refuses with the tip one slot before the window start', () => {
    expectRefusal({ tipSlot: ib - 1, invalidBefore: ib, invalidHereafter: ih }, 'OUTSIDE_WINDOW');
  });

  it('builds with the tip one slot before the window end, valid until the end', () => {
    const tx = inWindow(ih - 1, { invalidBefore: ib, invalidHereafter: ih });
    expect(tx.invalidBefore).toBe(ib);
    expect(tx.ttl).toBe(ih);
    // The window survives signing: the final transaction carries the same body.
    const [body] = decode(signAndAssemble(tx, requirement())) as [Map<number, unknown>];
    expect([body.get(8), body.get(3)]).toEqual([ib, ih]);
  });

  it('refuses with the tip at the window end', () => {
    expectRefusal({ tipSlot: ih, invalidBefore: ib, invalidHereafter: ih }, 'OUTSIDE_WINDOW');
  });

  it('takes each bound on its own', () => {
    const startOnly = inWindow(ib + 10, { invalidBefore: ib });
    expect(startOnly.invalidBefore).toBe(ib);
    expect(startOnly.ttl).toBe(ib + 10 + 1_800);
    const endOnly = inWindow(ih - 10, { invalidHereafter: ih });
    expect(endOnly.invalidBefore).toBeNull();
    expect(endOnly.ttl).toBe(ih);
    expectRefusal({ tipSlot: ib - 1, invalidBefore: ib }, 'OUTSIDE_WINDOW');
    expectRefusal({ tipSlot: ih, invalidHereafter: ih }, 'OUTSIDE_WINDOW');
  });

  it('refuses an empty window wherever the tip is', () => {
    for (const tipSlot of [ib - 1, ib, ib + 1]) {
      expectRefusal({ tipSlot, invalidBefore: ib, invalidHereafter: ib }, 'OUTSIDE_WINDOW');
    }
  });

  it('builds the same bytes with null bounds as with none', () => {
    const none = built();
    const nulls = built({ invalidBefore: null, invalidHereafter: null });
    expect(nulls.txHex).toBe(none.txHex);
    expect(nulls.invalidBefore).toBeNull();
  });
});

describe('buildDepositTx bytes, read by an independent decoder', () => {
  const cases = [
    {
      name: 'donation with a text line, in a window',
      req: requirement(),
      candidates: DONATION_CANDIDATES,
      window: WINDOW,
      keys: [0, 1, 2, 3, 7, 8, 14, 22],
      lines: ['Intersect Budget 2027 deposit'],
      ttl: WINDOW.invalidHereafter,
      start: WINDOW.invalidBefore,
    },
    {
      name: 'payment with no text lines and no window',
      req: PAYMENT_REQUIREMENT,
      candidates: PAYMENT_CANDIDATES,
      window: {},
      keys: [0, 1, 2, 3, 7, 14],
      lines: [],
      ttl: TIP_SLOT + 1_800,
      start: undefined,
    },
    {
      name: 'donation and payment with a text line, in a window',
      req: WINDOWED_KINDS.bothWithText.requirement,
      candidates: WINDOWED_KINDS.bothWithText.candidates,
      window: WINDOW,
      keys: [0, 1, 2, 3, 7, 8, 14, 22],
      lines: [TEXT_LINE],
      ttl: WINDOW.invalidHereafter,
      start: WINDOW.invalidBefore,
    },
    {
      name: 'donation and payment with no text lines, in a window',
      req: WINDOWED_KINDS.bothNoText.requirement,
      candidates: WINDOWED_KINDS.bothNoText.candidates,
      window: WINDOW,
      keys: [0, 1, 2, 3, 7, 8, 14, 22],
      lines: [],
      ttl: WINDOW.invalidHereafter,
      start: WINDOW.invalidBefore,
    },
  ];

  it.each(cases)('$name', ({ req, candidates, window, keys, lines, ttl, start }) => {
    const tx = built({ requirement: req, candidates, ...window });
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

    expect(body.get(3)).toBe(ttl);
    expect(body.get(8)).toBe(start);

    // Required signers: exactly the co-signer and the stake key.
    const signers = (body.get(14) as Buffer[]).map((b) => b.toString('hex')).sort();
    expect(signers).toEqual([req.cosignerKeyHash, req.stakeKeyHash].sort());

    if (req.treasuryDonation > 0n)
      expect(BigInt(body.get(22) as number)).toBe(req.treasuryDonation);

    // The message: label 674, any text lines, then the code; key 7 is its hash.
    const auxHex = tx.auxiliaryDataHex;
    expect(tx.txHex.endsWith(auxHex)).toBe(true);
    expect((body.get(7) as Buffer).equals(blake256(Buffer.from(auxHex, 'hex')))).toBe(true);
    const metadata = aux as Map<number, Map<string, string[]>>;
    expect([...metadata.keys()]).toEqual([674]);
    const msg = metadata.get(674) as Map<string, string[]>;
    expect([...msg.keys()]).toEqual(['msg']);
    expect(msg.get('msg')).toEqual([...lines, CODE]);

    // The body hash is the transaction id CSL computes from the same bytes.
    expect(FixedTransaction.from_hex(tx.txHex).transaction_hash().to_hex()).toBe(tx.txId);
    expect(
      assertDepositTxShape(tx.txHex, {
        requirement: req,
        inputs: tx.inputs,
        ttl: tx.ttl,
        invalidBefore: tx.invalidBefore,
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
      message: { lines: ['é'.repeat(32)], code: CODE },
    });
    expect(build({ requirement: ok }).ok).toBe(true);
    const long = requirement({
      message: { lines: ['a'.repeat(65)], code: CODE },
    });
    expectRefusal({ requirement: long }, 'MESSAGE_LINE_TOO_LONG');
  });

  it.each([
    ['0, payment key and stake key', `00${HASH}${HASH}`],
    ['1, script and stake key', `10${HASH}${HASH}`],
    ['2, payment key and script', `20${HASH}${HASH}`],
    ['3, script and script', `30${HASH}${HASH}`],
    ['4, payment key and pointer', `40${HASH}010203`],
    ['5, script and a multi-byte pointer', `50${HASH}8101ff7f03`],
    ['6, payment key only', `60${HASH}`],
    ['7, script only', `70${HASH}`],
  ])('pays to a type %s address whose length fits', (_name, hex) => {
    const tx = built(payingTo(hex));
    const [body] = decode(tx.txHex) as [Map<number, unknown>];
    const [payment] = body.get(1) as [Buffer, unknown][];
    expect(payment[0].toString('hex')).toBe(hex);
  });

  it('refuses with SHAPE_INVALID a transaction whose bytes fail its own shape check', () => {
    // CIP-19 allows a pointer natural with a leading zero group; the encoder writes it shorter,
    // so the payment output would not carry the address bytes asked for.
    const result = build(payingTo(`40${HASH}80010203`));
    expect(result).toMatchObject({ ok: false, code: 'SHAPE_INVALID' });
    if (!result.ok) expect(result.message).toContain('PAYMENT_OUTPUT_MISMATCH');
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
          message: { lines: [1 as unknown as string], code: CODE },
        }),
      },
    ],
    ['no code', { requirement: requirement({ message: { lines: [] } as never }) }],
    [
      'an uppercase code',
      { requirement: requirement({ message: { lines: [], code: CODE.toUpperCase() } }) },
    ],
    ['a short code', { requirement: requirement({ message: { lines: [], code: CODE.slice(2) } }) }],
    ['a bad fee parameter', { protocolParams: { ...PARAMS, minFeeA: 0n } }],
    ['a bad size parameter', { protocolParams: { ...PARAMS, maxTxSize: 1.5 } }],
    ['a negative tip', { tipSlot: -1 }],
    ['a fractional window start', { invalidBefore: 1.5 }],
    ['a negative window end', { invalidHereafter: -1 }],
    ['candidates that are not a list', { candidates: null as never }],
    ['a 40-byte type 0 payment address', payingTo(`00${'ab'.repeat(39)}`)],
    ['a 58-byte type 0 payment address', payingTo(`00${HASH}${HASH}ab`)],
    ['a 29-byte type 0 payment address', payingTo(`00${HASH}`)],
    ['a 30-byte type 6 payment address', payingTo(`60${HASH}ab`)],
    ['a 57-byte type 7 payment address', payingTo(`70${HASH}${HASH}`)],
    ['a pointer address with two naturals', payingTo(`40${HASH}0102`)],
    ['a pointer address with four naturals', payingTo(`40${HASH}01020304`)],
    ['a pointer address ending inside a natural', payingTo(`40${HASH}010283`)],
    ['a pointer address with no pointer', payingTo(`40${HASH}`)],
    [
      'a pointer address whose slot exceeds 64 bits',
      payingTo(`40${HASH}${'82' + 'ff'.repeat(8) + '7f'}0203`),
    ],
    [
      'a payment above 64 bits',
      {
        requirement: requirement({ payment: { address: depositAddress, amount: 2n ** 64n } }),
      },
    ],
    ['a donation above 64 bits', { requirement: requirement({ treasuryDonation: 2n ** 64n }) }],
  ])('refuses %s as an invalid request', (_name, overrides) => {
    const result =
      overrides === null
        ? buildDepositTx(null as never)
        : build(overrides as Partial<BuildDepositTxParams>);
    expect(result).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
  });
});
