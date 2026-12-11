/**
 * Deterministic keys, addresses and outputs for the deposit transaction tests.
 * Keys come from fixed seeds, so every signature and every built byte is
 * reproducible.
 */

import {
  Address,
  AssetName,
  Assets,
  AuxiliaryData,
  AuxiliaryDataHash,
  BaseAddress,
  BigNum,
  Credential,
  Ed25519KeyHash,
  Ed25519KeyHashes,
  EnterpriseAddress,
  MultiAsset,
  PrivateKey,
  ScriptHash,
  Transaction,
  TransactionBody,
  TransactionHash,
  TransactionOutput,
  TransactionOutputs,
  TransactionWitnessSet,
  Value,
  Vkeywitnesses,
  make_vkey_witness,
} from '@emurgo/cardano-serialization-lib-nodejs';

import type { ChainAsset, ChainUtxo } from '../cardano/provider.js';
import type {
  DepositProtocolParams,
  DepositRequirement,
  VkeyWitness,
} from '../cardano/depositTx.js';

/** An Ed25519 key from a one-byte seed pattern. */
export function testKey(seed: number): PrivateKey {
  return PrivateKey.from_normal_bytes(Buffer.alloc(32, seed));
}

export const paymentKey = testKey(1);
export const stakeKey = testKey(2);
export const cosignerKey = testKey(3);
export const secondPaymentKey = testKey(4);
export const strangerKey = testKey(5);
export const otherStakeKey = testKey(6);

export function keyHash(key: PrivateKey): string {
  return key.to_public().hash().to_hex();
}

/** A CIP-19 type 0 address (payment key hash, stake key hash). */
export function baseAddress(payment: PrivateKey, stake: PrivateKey, networkId = 0): string {
  return BaseAddress.new(
    networkId,
    Credential.from_keyhash(payment.to_public().hash()),
    Credential.from_keyhash(stake.to_public().hash()),
  )
    .to_address()
    .to_bech32();
}

/** A CIP-19 type 6 address (payment key hash only). */
export function enterpriseAddress(payment: PrivateKey, networkId = 0): string {
  return EnterpriseAddress.new(networkId, Credential.from_keyhash(payment.to_public().hash()))
    .to_address()
    .to_bech32();
}

export const proposerAddress = baseAddress(paymentKey, stakeKey);
export const secondProposerAddress = baseAddress(secondPaymentKey, stakeKey);
export const depositAddress = enterpriseAddress(strangerKey);

/** Preprod epoch 330 values, read from Koios on 2026-12-11. */
export const PARAMS: DepositProtocolParams = {
  minFeeA: 44n,
  minFeeB: 155_381n,
  coinsPerUtxoByte: 4_310n,
  maxTxSize: 16_384,
  maxValueSize: 5_000,
};

export const TIP_SLOT = 141_328_848;
export const INSTANCE_ID = '3f2b8c1e-7a4d-4e9b-9c2f-5d6e7a8b9c0d';
export const VOTE_ID = '6650f1c2a9e4b1d2c3e4f5a6';
/** `printf '%s' "$INSTANCE_ID$VOTE_ID" | b2sum -l 256`, computed outside this library. */
export const CODE = 'c4ae3be2b1ecaaa759a1faa36263b7479d473b3c615dd356894535c1995813f6';
export const POLICY = 'ab'.repeat(28);

/** A transaction id whose bytes are all `byte`. */
export function txHashOf(byte: number): string {
  return byte.toString(16).padStart(2, '0').repeat(32);
}

export function utxo(overrides: Partial<ChainUtxo> = {}): ChainUtxo {
  return {
    txHash: txHashOf(0xa1),
    index: 0,
    address: proposerAddress,
    lovelace: 1_200_000_000n,
    assets: [],
    datumHash: null,
    inlineDatum: null,
    referenceScriptHash: null,
    spent: false,
    ...overrides,
  };
}

export function asset(assetName: string, quantity: bigint): ChainAsset {
  return { policyId: POLICY, assetName, quantity };
}

export function requirement(overrides: Partial<DepositRequirement> = {}): DepositRequirement {
  return {
    networkId: 0,
    stakeKeyHash: keyHash(stakeKey),
    cosignerKeyHash: keyHash(cosignerKey),
    treasuryDonation: 1_000_000_000n,
    payment: null,
    message: { lines: ['Intersect Budget 2027 deposit'], code: CODE },
    ...overrides,
  };
}

/** A key's witness over a body hash, as plain hex. */
export function witness(key: PrivateKey, bodyHashHex: string): VkeyWitness {
  const w = make_vkey_witness(TransactionHash.from_hex(bodyHashHex), key);
  return { vkey: w.vkey().public_key().to_hex(), signature: w.signature().to_hex() };
}

/** What a CIP-30 wallet returns from `signTx`: a witness set, encoded by CSL. */
export function walletWitnessSet(keys: PrivateKey[], bodyHashHex: string): string {
  const vkeys = Vkeywitnesses.new();
  for (const key of keys) vkeys.add(make_vkey_witness(TransactionHash.from_hex(bodyHashHex), key));
  const set = TransactionWitnessSet.new();
  set.set_vkeys(vkeys);
  return set.to_hex();
}

/** Changes {@link rebuildTx} makes to a transaction. */
export interface TxEdit {
  fee?: bigint;
  outputs?: TransactionOutput[];
  ttl?: number | null;
  invalidBefore?: number | null;
  auxHash?: string | null;
  requiredSigners?: string[];
  donation?: bigint | null;
  /** Keep the auxiliary data (default), drop it, or replace it. */
  aux?: 'keep' | 'drop' | AuxiliaryData;
  witnessSet?: TransactionWitnessSet;
  /** Further edits on the rebuilt body. */
  extra?: (body: TransactionBody) => void;
}

/** Re-encodes a transaction through CSL with some fields changed. */
export function rebuildTx(txHex: string, edit: TxEdit): string {
  const tx = Transaction.from_hex(txHex);
  const old = tx.body();
  const outputs = TransactionOutputs.new();
  if (edit.outputs) for (const o of edit.outputs) outputs.add(o);
  const body = TransactionBody.new_tx_body(
    old.inputs(),
    edit.outputs ? outputs : old.outputs(),
    edit.fee !== undefined ? BigNum.from_str(edit.fee.toString()) : old.fee(),
  );
  const ttl = edit.ttl !== undefined ? edit.ttl : Number(old.ttl_bignum()?.to_str());
  if (ttl !== null) body.set_ttl(BigNum.from_str(String(ttl)));
  const start =
    edit.invalidBefore !== undefined
      ? edit.invalidBefore
      : old.validity_start_interval_bignum()?.to_str();
  if (start !== null && start !== undefined) {
    body.set_validity_start_interval_bignum(BigNum.from_str(String(start)));
  }
  const auxHash = edit.auxHash !== undefined ? edit.auxHash : old.auxiliary_data_hash()?.to_hex();
  if (auxHash) body.set_auxiliary_data_hash(AuxiliaryDataHash.from_hex(auxHash));
  const signers = Ed25519KeyHashes.new();
  const signerHexes =
    edit.requiredSigners ??
    Array.from({ length: old.required_signers()?.len() ?? 0 }, (_, i) =>
      (old.required_signers() as Ed25519KeyHashes).get(i).to_hex(),
    );
  for (const hex of signerHexes) signers.add(Ed25519KeyHash.from_hex(hex));
  if (signerHexes.length > 0) body.set_required_signers(signers);
  const donation = edit.donation !== undefined ? edit.donation : old.donation()?.to_str();
  if (donation !== null && donation !== undefined)
    body.set_donation(BigNum.from_str(String(donation)));
  edit.extra?.(body);
  const aux =
    edit.aux === 'drop'
      ? undefined
      : edit.aux && edit.aux !== 'keep'
        ? edit.aux
        : tx.auxiliary_data();
  return Transaction.new(body, edit.witnessSet ?? tx.witness_set(), aux).to_hex();
}

/** An output to an address with lovelace and optional tokens of {@link POLICY}. */
export function output(
  address: string,
  lovelace: bigint,
  tokens: [string, bigint][] = [],
): TransactionOutput {
  const value = Value.new(BigNum.from_str(lovelace.toString()));
  if (tokens.length > 0) {
    const assets = Assets.new();
    for (const [name, quantity] of tokens) {
      assets.insert(AssetName.new(Buffer.from(name, 'hex')), BigNum.from_str(quantity.toString()));
    }
    const multiAsset = MultiAsset.new();
    multiAsset.insert(ScriptHash.from_hex(POLICY), assets);
    value.set_multiasset(multiAsset);
  }
  return TransactionOutput.new(Address.from_bech32(address), value);
}
