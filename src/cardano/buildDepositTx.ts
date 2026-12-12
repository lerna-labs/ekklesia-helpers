/**
 * Builds the deposit transaction from outputs already resolved on chain.
 *
 * @module cardano/buildDepositTx
 */

import {
  Address,
  AssetName,
  Assets,
  AuxiliaryData,
  AuxiliaryDataHash,
  BigNum,
  Ed25519KeyHash,
  Ed25519KeyHashes,
  GeneralTransactionMetadata,
  MetadataList,
  MetadataMap,
  MultiAsset,
  ScriptHash,
  TransactionBody,
  TransactionHash,
  TransactionInput,
  TransactionInputs,
  TransactionMetadatum,
  TransactionOutput,
  TransactionOutputs,
  Value,
} from '@emurgo/cardano-serialization-lib-nodejs';

import { assertDepositTxShape } from './assertDepositTxShape.js';
import type { ChainAsset, ChainUtxo } from './provider.js';
import { parseUtxoRef } from './provider.js';
import {
  DEPOSIT_MAX_INPUTS,
  DEPOSIT_MESSAGE_LABEL,
  DEPOSIT_VALIDITY_SLOTS,
  compareRefs,
  inputProblem,
  messageLines,
  minUtxoLovelace,
  paramsProblem,
  paymentAddressBytes,
  paymentKeyHashesOf,
  refOf,
  requiredWitnessHashes,
  requirementProblem,
  sumAssets,
  type BuildDepositTxErrorCode,
  type BuildDepositTxParams,
  type BuildDepositTxResult,
  type DepositRequirement,
} from './depositTx.js';
import { blake2b256Hex, dummyWitnessSet, joinTransaction, ledgerMinFee } from './txBytes.js';

function big(value: bigint | number): BigNum {
  return BigNum.from_str(value.toString());
}

function encodeAuxiliaryData(lines: string[]): Buffer {
  const list = MetadataList.new();
  for (const line of lines) list.add(TransactionMetadatum.new_text(line));
  const msg = MetadataMap.new();
  msg.insert(TransactionMetadatum.new_text('msg'), TransactionMetadatum.new_list(list));
  const metadata = GeneralTransactionMetadata.new();
  metadata.insert(big(DEPOSIT_MESSAGE_LABEL), TransactionMetadatum.new_map(msg));
  const aux = AuxiliaryData.new();
  aux.set_metadata(metadata);
  return Buffer.from(aux.to_bytes());
}

function assetList(totals: Map<string, bigint>): ChainAsset[] {
  return [...totals.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, quantity]) => {
      const [policyId, assetName] = key.split('.');
      return { policyId, assetName, quantity };
    });
}

interface EncodedOutput {
  output: TransactionOutput;
  /** Serialized size of the whole output. */
  size: number;
  /** Serialized size of its value. */
  valueSize: number;
}

function encodeOutput(address: Buffer, lovelace: bigint, assets: ChainAsset[]): EncodedOutput {
  const value = Value.new(big(lovelace));
  if (assets.length > 0) {
    const multiAsset = MultiAsset.new();
    const byPolicy = new Map<string, Assets>();
    for (const { policyId, assetName, quantity } of assets) {
      const policyAssets = byPolicy.get(policyId) ?? Assets.new();
      policyAssets.insert(AssetName.new(Buffer.from(assetName, 'hex')), big(quantity));
      byPolicy.set(policyId, policyAssets);
    }
    for (const [policyId, policyAssets] of byPolicy) {
      multiAsset.insert(ScriptHash.from_hex(policyId), policyAssets);
    }
    value.set_multiasset(multiAsset);
  }
  const output = TransactionOutput.new(Address.from_bytes(address), value);
  return { output, size: output.to_bytes().length, valueSize: value.to_bytes().length };
}

interface BodyParts {
  inputs: ChainUtxo[];
  outputs: TransactionOutput[];
  fee: bigint;
  invalidBefore: number | null;
  ttl: number;
  auxHash: string;
  requirement: DepositRequirement;
}

function encodeBody(parts: BodyParts): Buffer {
  const inputs = TransactionInputs.new();
  // Inputs are a set; writing them in ledger order makes the bytes reproducible.
  for (const utxo of [...parts.inputs].sort(compareRefs)) {
    inputs.add(TransactionInput.new(TransactionHash.from_hex(utxo.txHash), utxo.index));
  }
  const outputs = TransactionOutputs.new();
  for (const output of parts.outputs) outputs.add(output);

  const body = TransactionBody.new_tx_body(inputs, outputs, big(parts.fee));
  body.set_ttl(big(parts.ttl));
  if (parts.invalidBefore !== null)
    body.set_validity_start_interval_bignum(big(parts.invalidBefore));
  body.set_auxiliary_data_hash(AuxiliaryDataHash.from_hex(parts.auxHash));
  const signers = Ed25519KeyHashes.new();
  const { cosignerKeyHash, stakeKeyHash } = parts.requirement;
  for (const hash of [cosignerKeyHash.toLowerCase(), stakeKeyHash.toLowerCase()].sort()) {
    signers.add(Ed25519KeyHash.from_hex(hash));
  }
  body.set_required_signers(signers);
  if (parts.requirement.treasuryDonation > 0n) {
    body.set_donation(big(parts.requirement.treasuryDonation));
  }
  return Buffer.from(body.to_bytes());
}

type Attempt =
  | { kind: 'built'; result: BuildDepositTxResult }
  | { kind: 'refused'; result: BuildDepositTxResult }
  | { kind: 'short' }
  | { kind: 'value_too_large' };

interface Fixed {
  payment: EncodedOutput | null;
  auxBytes: Buffer;
  auxHash: string;
  invalidBefore: number | null;
  ttl: number;
}

function refuse(code: BuildDepositTxErrorCode, message: string): BuildDepositTxResult {
  return { ok: false, code, message };
}

/** Runs the shape check on a built transaction, so a builder defect refuses instead of returning. */
function checked(result: BuildDepositTxResult, params: BuildDepositTxParams): BuildDepositTxResult {
  if (!result.ok) return result;
  const { tx } = result;
  const shape = assertDepositTxShape(tx.txHex, {
    requirement: params.requirement,
    inputs: tx.inputs,
    ttl: tx.ttl,
    invalidBefore: tx.invalidBefore,
    protocolParams: params.protocolParams,
  });
  if (shape.ok) return result;
  return refuse(
    'SHAPE_INVALID',
    `The built transaction fails the shape check: ${shape.violations.map((v) => v.code).join(', ')}`,
  );
}

function attempt(selected: ChainUtxo[], params: BuildDepositTxParams, fixed: Fixed): Attempt {
  const { requirement, protocolParams: pp } = params;
  const total = selected.reduce((sum, utxo) => sum + utxo.lovelace, 0n);
  const needed = requirement.treasuryDonation + (requirement.payment?.amount ?? 0n);
  if (total <= needed) return { kind: 'short' };

  const changeAddress = paymentAddressBytes(selected[0].address, requirement.networkId) as Buffer;
  const assets = assetList(sumAssets(selected));
  const paymentKeyHashes = paymentKeyHashesOf(selected, requirement.networkId);
  const witnessCount = requiredWitnessHashes(paymentKeyHashes, requirement).length;
  const witnessSetSize = dummyWitnessSet(witnessCount).length;
  const auxSize = fixed.auxBytes.length;

  // The fee is part of the size it pays for, so iterate to the fee that pays
  // exactly for the signed size with every required witness present.
  interface Trial {
    body: Buffer;
    change: EncodedOutput;
    changeLovelace: bigint;
    size: number;
    minFee: bigint;
  }
  const trials = new Map<bigint, Trial>();
  let fee = 0n;
  for (let round = 0; round < 10 && !trials.has(fee); round++) {
    const changeLovelace = total - needed - fee;
    if (changeLovelace < 0n) break;
    const change = encodeOutput(changeAddress, changeLovelace, assets);
    const body = encodeBody({
      inputs: selected,
      outputs: fixed.payment ? [fixed.payment.output, change.output] : [change.output],
      fee,
      invalidBefore: fixed.invalidBefore,
      ttl: fixed.ttl,
      auxHash: fixed.auxHash,
      requirement,
    });
    const size = 1 + body.length + witnessSetSize + 1 + auxSize;
    const minFee = ledgerMinFee(size, pp.minFeeA, pp.minFeeB);
    trials.set(fee, { body, change, changeLovelace, size, minFee });
    if (minFee === fee) break;
    fee = minFee;
  }
  // The lowest fee tried that covers its own size; a fee is never raised to absorb change.
  const chosen = [...trials.entries()]
    .filter(([f, t]) => t.minFee <= f)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))[0];
  if (!chosen) return { kind: 'short' };
  const [chosenFee, trial] = chosen;

  // Within the maximum size the fee is below depositFeeCap, so this also caps the fee.
  if (trial.size > pp.maxTxSize) {
    return {
      kind: 'refused',
      result: refuse('TX_TOO_LARGE', `The signed transaction would be ${trial.size} bytes`),
    };
  }
  if (trial.change.valueSize > pp.maxValueSize) return { kind: 'value_too_large' };
  if (trial.changeLovelace < minUtxoLovelace(trial.change.size, pp.coinsPerUtxoByte)) {
    return { kind: 'short' };
  }

  return {
    kind: 'built',
    result: {
      ok: true,
      tx: {
        txId: blake2b256Hex(trial.body),
        txHex: joinTransaction(trial.body, Buffer.from([0xa0]), fixed.auxBytes).toString('hex'),
        bodyHex: trial.body.toString('hex'),
        auxiliaryDataHex: fixed.auxBytes.toString('hex'),
        inputs: selected.map((utxo) => ({ ...utxo, assets: utxo.assets.map((a) => ({ ...a })) })),
        paymentKeyHashes,
        fee: chosenFee,
        invalidBefore: fixed.invalidBefore,
        ttl: fixed.ttl,
        change: { address: selected[0].address, lovelace: trial.changeLovelace, assets },
        witnessCount,
      },
    },
  };
}

/** Ada-only outputs first, then larger first, then ledger order for a stable result. */
function selectionOrder(a: ChainUtxo, b: ChainUtxo): number {
  const aTokens = a.assets.length > 0 ? 1 : 0;
  const bTokens = b.assets.length > 0 ? 1 : 0;
  if (aTokens !== bTokens) return aTokens - bTokens;
  if (a.lovelace !== b.lovelace) return a.lovelace > b.lovelace ? -1 : 1;
  return compareRefs(a, b);
}

/**
 * Builds a deposit transaction: a treasury donation, a payment to an address,
 * or both, paid from the proposer's own outputs.
 *
 * The transaction has exactly this shape:
 * - Inputs (1 to 20): unspent outputs at CIP-19 type 0 addresses (payment key
 *   hash, stake key hash) whose stake key hash is the proposer's, carrying no
 *   datum, datum hash or reference script. Other candidates are dropped.
 *   Selection takes the required input first, then ada-only outputs, largest
 *   first, then outputs carrying tokens, largest first.
 * - Outputs: the payment, when one is required (exact lovelace, no tokens, no
 *   datum), then one change output to the first selected input's address,
 *   byte for byte, holding all remaining lovelace and every token the inputs
 *   held. Change is at least its minimum ada; a shortfall adds an input and is
 *   never folded into the fee.
 * - Fee: the ledger minimum for the signed size, priced with one vkey witness
 *   per distinct input payment key plus the co-signer and the stake key. A
 *   transaction within the maximum size never pays more than
 *   {@link depositFeeCap}, the fee of a maximum-size transaction.
 * - Validity ends at `tipSlot + 1800`, or at `invalidHereafter` if that is
 *   sooner. It starts at `invalidBefore` when that is given (body key 8);
 *   otherwise there is no validity start. With either bound, the tip must be
 *   inside the window: at or after `invalidBefore` and before
 *   `invalidHereafter`.
 * - Required signers: exactly the co-signer key hash and the stake key hash.
 * - Donation: present only when above zero.
 * - Auxiliary data: always a CIP-20 message (label 674, `{"msg": [lines]}`,
 *   CIP-20 Specification): the text lines, if any, then the code from
 *   {@link depositCode} as the last line, with the auxiliary data hash in the
 *   body.
 * - No other body field, and a witness set of vkey witnesses only.
 *
 * Before returning, it runs {@link assertDepositTxShape} on the transaction it
 * built and refuses with `SHAPE_INVALID` if the check fails.
 *
 * @param params - The requirement, the resolved candidates, an optional
 *   required input, the tip slot, the vote's window in slots if it has one,
 *   and the protocol parameters.
 * @returns The transaction as plain values, or a refusal with a stable code.
 *
 * @example
 * ```ts
 * const utxos = await fetchUtxosByRef(refsFromWallet);
 * const { slot } = await fetchChainTip();
 * const built = buildDepositTx({
 *   requirement: {
 *     networkId: 1,
 *     stakeKeyHash,
 *     cosignerKeyHash,
 *     treasuryDonation: 1_000_000_000n,
 *     payment: null,
 *     message: { lines: ['Intersect Budget 2027 deposit'], code: depositCode(instanceId, voteId) },
 *   },
 *   candidates: utxos,
 *   tipSlot: slot,
 *   invalidBefore: timeToSlot(vote.opensAt, 'mainnet'),
 *   invalidHereafter: timeToSlot(vote.closesAt, 'mainnet'),
 *   protocolParams: await fetchProtocolParams(),
 * });
 * if (!built.ok) throw new Error(built.code);
 * ```
 */
export function buildDepositTx(params: BuildDepositTxParams): BuildDepositTxResult {
  if (!params || typeof params !== 'object') return refuse('INVALID_REQUEST', 'params are missing');
  const problem = requirementProblem(params.requirement);
  if (problem) return refuse(problem.code, problem.message);
  const paramIssue = paramsProblem(params.protocolParams);
  if (paramIssue) return refuse('INVALID_REQUEST', paramIssue);
  if (!Number.isSafeInteger(params.tipSlot) || params.tipSlot < 0) {
    return refuse('INVALID_REQUEST', 'tipSlot must be a non-negative integer');
  }
  if (!Array.isArray(params.candidates)) {
    return refuse('INVALID_REQUEST', 'candidates must be a list');
  }
  const invalidBefore = params.invalidBefore ?? null;
  const invalidHereafter = params.invalidHereafter ?? null;
  for (const [name, slot] of [
    ['invalidBefore', invalidBefore],
    ['invalidHereafter', invalidHereafter],
  ] as const) {
    if (slot !== null && (!Number.isSafeInteger(slot) || slot < 0)) {
      return refuse('INVALID_REQUEST', `${name} must be a non-negative integer`);
    }
  }
  const { requirement, protocolParams: pp, tipSlot } = params;
  // A tip inside the window also keeps [invalidBefore, ttl) from being empty.
  if (
    (invalidBefore !== null && tipSlot < invalidBefore) ||
    (invalidHereafter !== null && tipSlot >= invalidHereafter)
  ) {
    return refuse(
      'OUTSIDE_WINDOW',
      `The tip slot ${tipSlot} is outside the window [${invalidBefore ?? 'none'}, ${invalidHereafter ?? 'none'})`,
    );
  }

  // Every co-signed transaction carries the code that ties it to one vote.
  const auxBytes = encodeAuxiliaryData(messageLines(requirement.message));
  const fixed: Fixed = {
    payment: null,
    auxBytes,
    auxHash: blake2b256Hex(auxBytes),
    invalidBefore,
    ttl: Math.min(tipSlot + DEPOSIT_VALIDITY_SLOTS, invalidHereafter ?? Infinity),
  };
  if (requirement.payment) {
    const address = paymentAddressBytes(requirement.payment.address, requirement.networkId);
    try {
      fixed.payment = encodeOutput(address as Buffer, requirement.payment.amount, []);
    } catch {
      // A pointer whose naturals exceed 64 bits fits CIP-19 but not cardano-serialization-lib.
      return refuse('INVALID_REQUEST', 'payment.address cannot be encoded');
    }
    const min = minUtxoLovelace(fixed.payment.size, pp.coinsPerUtxoByte);
    if (requirement.payment.amount < min) {
      return refuse(
        'PAYMENT_BELOW_MIN_UTXO',
        `The payment of ${requirement.payment.amount} is below its output's minimum of ${min}`,
      );
    }
  }

  const eligible: ChainUtxo[] = [];
  const seen = new Set<string>();
  for (const candidate of params.candidates) {
    if (inputProblem(candidate, requirement) !== null) continue;
    const ref = refOf(candidate);
    if (seen.has(ref)) continue;
    seen.add(ref);
    eligible.push(candidate);
  }
  if (eligible.length === 0) {
    return refuse('NO_ELIGIBLE_INPUTS', 'No candidate can cover this payment or donation');
  }

  let ordered: ChainUtxo[];
  if (params.requiredInput != null) {
    const wanted = parseUtxoRef(params.requiredInput);
    const required = wanted ? eligible.find((u) => refOf(u) === refOf(wanted)) : undefined;
    if (!required) {
      return refuse(
        'REQUIRED_INPUT_UNAVAILABLE',
        `The required input ${String(params.requiredInput)} is not an eligible candidate`,
      );
    }
    ordered = [required, ...eligible.filter((u) => u !== required).sort(selectionOrder)];
  } else {
    ordered = [...eligible].sort(selectionOrder);
  }

  const selected: ChainUtxo[] = [];
  for (const candidate of ordered) {
    if (selected.length === DEPOSIT_MAX_INPUTS) {
      return refuse(
        'TOO_MANY_INPUTS',
        `Covering this payment or donation would take more than ${DEPOSIT_MAX_INPUTS} inputs`,
      );
    }
    selected.push(candidate);
    const outcome = attempt(selected, params, fixed);
    if (outcome.kind === 'built') return checked(outcome.result, params);
    if (outcome.kind === 'refused') return outcome.result;
    if (outcome.kind === 'value_too_large') {
      // Skip a token output that overfilled the change; if the tokens already
      // selected overfill it, or the required input does, no selection can work.
      const last = selected.pop() as ChainUtxo;
      if (last.assets.length === 0 || (params.requiredInput != null && selected.length === 0)) {
        return refuse('CHANGE_VALUE_TOO_LARGE', 'The change output would hold too many tokens');
      }
    }
  }
  return refuse('INSUFFICIENT_FUNDS', 'The eligible outputs do not cover this payment or donation');
}
