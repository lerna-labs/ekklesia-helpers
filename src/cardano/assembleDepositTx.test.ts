import { FixedTransaction, Transaction } from '@emurgo/cardano-serialization-lib-nodejs';
import cbor from 'cbor';
import { describe, expect, it } from 'vitest';

import {
  PARAMS,
  TIP_SLOT,
  cosignerKey,
  keyHash,
  paymentKey,
  rebuildTx,
  requirement,
  secondPaymentKey,
  secondProposerAddress,
  stakeKey,
  strangerKey,
  txHashOf,
  utxo,
  walletWitnessSet,
  witness,
} from '../__fixtures__/depositTx.js';
import { assembleDepositTx } from './assembleDepositTx.js';
import { assertDepositTxShape } from './assertDepositTxShape.js';
import { buildDepositTx } from './buildDepositTx.js';
import type { AssembleDepositTxParams, DepositTxRecord } from './depositTx.js';
import { blake2b256Hex, ledgerMinFee } from './txBytes.js';

function setup(): { tx: DepositTxRecord; base: Omit<AssembleDepositTxParams, 'walletWitness'> } {
  const req = requirement();
  const result = buildDepositTx({
    requirement: req,
    candidates: [
      utxo({ txHash: txHashOf(0xa1), lovelace: 600_000_000n }),
      utxo({ txHash: txHashOf(0xb2), lovelace: 700_000_000n, address: secondProposerAddress }),
    ],
    tipSlot: TIP_SLOT,
    protocolParams: PARAMS,
  });
  if (!result.ok) throw new Error(result.code);
  const tx = result.tx;
  return {
    tx,
    base: {
      expected: { requirement: req, inputs: tx.inputs, ttl: tx.ttl, protocolParams: PARAMS },
      bodyHex: tx.bodyHex,
      auxiliaryDataHex: tx.auxiliaryDataHex,
    },
  };
}

const WALLET_KEYS = [paymentKey, secondPaymentKey, stakeKey];

describe('assembleDepositTx', () => {
  it('checks the wallet witnesses, then assembles the stored body with every witness', () => {
    const { tx, base } = setup();
    const checked = assembleDepositTx({
      ...base,
      walletWitness: walletWitnessSet(WALLET_KEYS, tx.txId),
    });
    expect(checked).toMatchObject({ ok: true, stage: 'checked', txId: tx.txId });
    if (!checked.ok) return;
    expect(checked.witnesses).toHaveLength(3);

    const final = assembleDepositTx({
      ...base,
      walletWitness: checked.witnessSetHex,
      cosignerWitness: witness(cosignerKey, tx.txId),
    });
    expect(final).toMatchObject({ ok: true, stage: 'assembled', txId: tx.txId });
    if (!final.ok || final.stage !== 'assembled') return;

    // The final transaction carries the stored body and auxiliary data bytes unchanged.
    expect(final.txHex.startsWith(`84${tx.bodyHex}`)).toBe(true);
    expect(final.txHex.endsWith(`f5${tx.auxiliaryDataHex}`)).toBe(true);
    expect(final.txHex).toBe(`84${tx.bodyHex}${final.witnessSetHex}f5${tx.auxiliaryDataHex}`);
    expect(FixedTransaction.from_hex(final.txHex).transaction_hash().to_hex()).toBe(tx.txId);
    expect(blake2b256Hex(Buffer.from(tx.bodyHex, 'hex'))).toBe(tx.txId);

    // Every witness verifies, as CSL reads them.
    const vkeys = Transaction.from_hex(final.txHex).witness_set().vkeys();
    expect(vkeys?.len()).toBe(4);
    for (let i = 0; i < (vkeys?.len() ?? 0); i++) {
      const w = vkeys!.get(i);
      expect(w.vkey().public_key().verify(Buffer.from(tx.txId, 'hex'), w.signature())).toBe(true);
    }

    expect(assertDepositTxShape(final.txHex, base.expected)).toMatchObject({ ok: true });
    const fee = ledgerMinFee(final.txHex.length / 2, PARAMS.minFeeA, PARAMS.minFeeB);
    expect(fee).toBeLessThanOrEqual(tx.fee);
  });

  it('accepts a whole signed transaction and ignores its body', () => {
    const { tx, base } = setup();
    // A wallet that returns the transaction re-encoded, with the witnesses inside.
    const signed = rebuildTx(tx.txHex, {
      witnessSet: Transaction.from_hex(
        `84${tx.bodyHex}${walletWitnessSet(WALLET_KEYS, tx.txId)}f5${tx.auxiliaryDataHex}`,
      ).witness_set(),
      ttl: tx.ttl + 5,
    });
    const result = assembleDepositTx({
      ...base,
      walletWitness: signed,
      cosignerWitness: witness(cosignerKey, tx.txId),
    });
    expect(result).toMatchObject({ ok: true, stage: 'assembled', txId: tx.txId });
    if (result.ok && result.stage === 'assembled') {
      expect(result.txHex.startsWith(`84${tx.bodyHex}`)).toBe(true);
    }
  });

  it('refuses witnesses made over a body the wallet re-encoded', () => {
    const { tx, base } = setup();
    // The same body with its sets tagged 258, as a wallet on a newer library may write it.
    const body = cbor.decodeFirstSync(Buffer.from(tx.bodyHex, 'hex'), { preferMap: true }) as Map<
      number,
      unknown
    >;
    body.set(0, new cbor.Tagged(258, body.get(0)));
    body.set(14, new cbor.Tagged(258, body.get(14)));
    const otherHash = blake2b256Hex(cbor.encode(body));
    expect(otherHash).not.toBe(tx.txId);
    const result = assembleDepositTx({
      ...base,
      walletWitness: walletWitnessSet(WALLET_KEYS, otherHash),
    });
    expect(result).toMatchObject({ ok: false, code: 'WITNESS_MISSING' });
    if (!result.ok) {
      expect(result.missingKeyHashes.sort()).toEqual(
        [keyHash(paymentKey), keyHash(secondPaymentKey), keyHash(stakeKey)].sort(),
      );
    }
  });

  it('drops an extra unrelated witness', () => {
    const { tx, base } = setup();
    const result = assembleDepositTx({
      ...base,
      walletWitness: walletWitnessSet([...WALLET_KEYS, strangerKey], tx.txId),
      cosignerWitness: witness(cosignerKey, tx.txId),
    });
    expect(result).toMatchObject({ ok: true, stage: 'assembled' });
    if (result.ok) {
      const stranger = witness(strangerKey, tx.txId).vkey;
      expect(result.witnesses.map((w) => w.vkey)).not.toContain(stranger);
      expect(result.witnesses).toHaveLength(4);
    }
  });

  it('refuses when an input payment key did not sign', () => {
    const { tx, base } = setup();
    const result = assembleDepositTx({
      ...base,
      walletWitness: walletWitnessSet([paymentKey, stakeKey], tx.txId),
    });
    expect(result).toMatchObject({
      ok: false,
      code: 'WITNESS_MISSING',
      missingKeyHashes: [keyHash(secondPaymentKey)],
    });
  });

  it('refuses with STAKE_KEY_NOT_SIGNED when only the stake key did not sign', () => {
    const { tx, base } = setup();
    const result = assembleDepositTx({
      ...base,
      walletWitness: walletWitnessSet([paymentKey, secondPaymentKey], tx.txId),
    });
    expect(result).toMatchObject({
      ok: false,
      code: 'STAKE_KEY_NOT_SIGNED',
      missingKeyHashes: [keyHash(stakeKey)],
    });
  });

  it('refuses a stake key witness whose signature does not verify', () => {
    const { tx, base } = setup();
    const set = cbor.decodeFirstSync(Buffer.from(walletWitnessSet(WALLET_KEYS, tx.txId), 'hex'), {
      preferMap: true,
    }) as Map<number, [Buffer, Buffer][]>;
    const stakeVkey = Buffer.from(witness(stakeKey, tx.txId).vkey, 'hex');
    for (const [vkey, signature] of set.get(0) as [Buffer, Buffer][]) {
      if (vkey.equals(stakeVkey)) signature[0] ^= 0xff;
    }
    const result = assembleDepositTx({ ...base, walletWitness: cbor.encode(set).toString('hex') });
    expect(result).toMatchObject({ ok: false, code: 'STAKE_KEY_NOT_SIGNED' });
  });

  it('keeps one witness when a key signed twice', () => {
    const { tx, base } = setup();
    const result = assembleDepositTx({
      ...base,
      walletWitness: walletWitnessSet([...WALLET_KEYS, paymentKey], tx.txId),
    });
    expect(result).toMatchObject({ ok: true, stage: 'checked' });
    if (result.ok) expect(result.witnesses).toHaveLength(3);
  });

  it.each([
    ['not hex', 'zz'],
    ['empty', ''],
    ['an integer', '01'],
    ['a two-element array', '820102'],
    ['a witness set with a non-list vkey field', 'a10001'],
  ])('refuses a wallet answer that is %s', (_name, walletWitness) => {
    const { base } = setup();
    expect(assembleDepositTx({ ...base, walletWitness })).toMatchObject({
      ok: false,
      code: 'WITNESS_UNDECODABLE',
    });
  });

  it('refuses a witness set with no vkey witnesses', () => {
    const { base } = setup();
    expect(assembleDepositTx({ ...base, walletWitness: 'a0' })).toMatchObject({
      ok: false,
      code: 'WITNESS_MISSING',
    });
  });

  it('refuses a co-signer witness from another key, with a bad signature, or malformed', () => {
    const { tx, base } = setup();
    const walletWitness = walletWitnessSet(WALLET_KEYS, tx.txId);
    const good = witness(cosignerKey, tx.txId);
    for (const cosignerWitness of [
      witness(strangerKey, tx.txId),
      { ...good, signature: `00${good.signature.slice(2)}` },
      { vkey: 'ab', signature: good.signature },
    ]) {
      expect(assembleDepositTx({ ...base, walletWitness, cosignerWitness })).toMatchObject({
        ok: false,
        code: 'COSIGNER_WITNESS_INVALID',
        missingKeyHashes: [keyHash(cosignerKey)],
      });
    }
  });

  it('refuses when the stored transaction fails the required shape', () => {
    const { tx, base } = setup();
    const result = assembleDepositTx({
      ...base,
      expected: { ...base.expected, ttl: base.expected.ttl + 1 },
      walletWitness: walletWitnessSet(WALLET_KEYS, tx.txId),
    });
    expect(result).toMatchObject({ ok: false, code: 'SHAPE_INVALID' });
    if (!result.ok) expect(result.violations.map((v) => v.code)).toEqual(['TTL_MISMATCH']);
  });

  it('refuses parameters that are not hex', () => {
    const { tx, base } = setup();
    const walletWitness = walletWitnessSet(WALLET_KEYS, tx.txId);
    for (const params of [
      null,
      { ...base, walletWitness, bodyHex: 'zz' },
      { ...base, walletWitness, auxiliaryDataHex: 'zz' },
      { ...base, walletWitness: 7 },
    ]) {
      expect(assembleDepositTx(params as AssembleDepositTxParams)).toMatchObject({
        ok: false,
        code: 'INVALID_REQUEST',
      });
    }
  });
});
