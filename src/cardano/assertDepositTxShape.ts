/**
 * Checks deposit transaction bytes against the fixed deposit shape.
 *
 * @module cardano/assertDepositTxShape
 */

import { CborError, setItems, uintKeyedMap, type CborNode } from './cborReader.js';
import {
  DEPOSIT_MAX_INPUTS,
  DEPOSIT_MESSAGE_LABEL,
  DEPOSIT_MESSAGE_LINE_MAX_BYTES,
  depositFeeCap,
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
  type DepositShapeResult,
  type DepositShapeViolation,
  type DepositTxExpectation,
} from './depositTx.js';
import {
  blake2b256Hex,
  dummyWitnessSet,
  hexToBytes,
  ledgerMinFee,
  splitTransaction,
  type TxParts,
} from './txBytes.js';

type Code = DepositShapeViolation['code'];

interface ParsedOutput {
  address: Buffer;
  lovelace: bigint;
  assets: Map<string, bigint>;
  hasDatumOrScript: boolean;
  size: number;
  valueSize: number;
}

/** Reads a transaction output in either the array or the map form, or `null`. */
function parseOutput(node: CborNode): ParsedOutput | null {
  let addressNode: CborNode | undefined;
  let valueNode: CborNode | undefined;
  let hasDatumOrScript: boolean;
  if (node.kind === 'array') {
    if (node.items.length < 2 || node.items.length > 3) return null;
    [addressNode, valueNode] = node.items;
    hasDatumOrScript = node.items.length === 3;
  } else {
    const map = uintKeyedMap(node);
    if (!map) return null;
    addressNode = map.get(0);
    valueNode = map.get(1);
    hasDatumOrScript = [...map.keys()].some((k) => k !== 0 && k !== 1);
  }
  if (addressNode?.kind !== 'bytes' || !valueNode) return null;

  const assets = new Map<string, bigint>();
  let lovelace: bigint;
  if (valueNode.kind === 'uint') {
    lovelace = valueNode.value;
  } else if (valueNode.kind === 'array' && valueNode.items.length === 2) {
    const [coin, multiAsset] = valueNode.items;
    if (coin.kind !== 'uint' || multiAsset.kind !== 'map') return null;
    lovelace = coin.value;
    for (const [policy, names] of multiAsset.entries) {
      if (policy.kind !== 'bytes' || policy.value.length !== 28 || names.kind !== 'map') {
        return null;
      }
      for (const [name, quantity] of names.entries) {
        if (name.kind !== 'bytes' || name.value.length > 32 || quantity.kind !== 'uint') {
          return null;
        }
        const key = `${policy.value.toString('hex')}.${name.value.toString('hex')}`;
        if (assets.has(key)) return null;
        assets.set(key, quantity.value);
      }
    }
  } else {
    return null;
  }
  return {
    address: addressNode.value,
    lovelace,
    assets,
    hasDatumOrScript,
    size: node.end - node.start,
    valueSize: valueNode.end - valueNode.start,
  };
}

function sameAssets(a: Map<string, bigint>, b: Map<string, bigint>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, quantity] of a) if (b.get(key) !== quantity) return false;
  return true;
}

/** Reads `{674: {"msg": [lines]}}` from auxiliary data in any of its three forms. */
function messageOf(node: CborNode): string[] | null {
  let metadata: CborNode = node;
  if (node.kind === 'tag') {
    const map = node.tag === 259n ? uintKeyedMap(node.item) : null;
    if (!map || map.size !== 1 || !map.has(0)) return null;
    metadata = map.get(0) as CborNode;
  } else if (node.kind === 'array') {
    // [metadata, native scripts]: allowed only with no scripts.
    const [inner, scripts] = node.items;
    if (node.items.length !== 2 || scripts.kind !== 'array' || scripts.items.length !== 0) {
      return null;
    }
    metadata = inner;
  }
  const labels = uintKeyedMap(metadata);
  if (!labels || labels.size !== 1) return null;
  const body = labels.get(DEPOSIT_MESSAGE_LABEL);
  if (body?.kind !== 'map' || body.entries.length !== 1) return null;
  const [[key, lines]] = body.entries;
  if (key.kind !== 'text' || key.value !== 'msg' || lines.kind !== 'array') return null;
  const out: string[] = [];
  for (const line of lines.items) {
    if (line.kind !== 'text') return null;
    out.push(line.value);
  }
  return out;
}

/**
 * Checks transaction bytes against the fixed deposit shape and an expected
 * requirement. Run it before storing a built transaction and again before
 * signing it.
 *
 * It checks the bytes, not any builder's report: the body keys present and
 * absent, the inputs, both outputs (address bytes, exact amounts, tokens,
 * minimum ada, value size), value conservation, the fee against the minimum
 * for the signed size and against {@link depositFeeCap}, the validity end and
 * start, the message (label 674 per CIP-20 Specification, its last line exactly
 * the message identifier) and its hash in the body, the two required signers, the
 * donation, a witness set of vkey witnesses only, and the maximum transaction
 * size.
 *
 * @param txHex - The transaction as hex, unsigned or signed.
 * @param expected - The requirement plus what was stored at build time: the
 *   inputs in selection order, the validity end, the validity start if the
 *   body sets one, and the protocol parameters.
 * @returns `ok` with the transaction id and fee, or every rule broken, each
 *   with a stable code.
 *
 * @example
 * ```ts
 * const shape = assertDepositTxShape(built.tx.txHex, {
 *   requirement,
 *   inputs: built.tx.inputs,
 *   ttl: built.tx.ttl,
 *   invalidBefore: built.tx.invalidBefore,
 *   protocolParams,
 * });
 * if (!shape.ok) throw new Error(shape.violations.map((v) => v.code).join(', '));
 * ```
 */
export function assertDepositTxShape(
  txHex: string,
  expected: DepositTxExpectation,
): DepositShapeResult {
  const violations: DepositShapeViolation[] = [];
  const fail = (code: Code, message: string): DepositShapeResult => ({
    ok: false,
    violations: [...violations, { code, message }],
  });
  const add = (code: Code, message: string): void => {
    violations.push({ code, message });
  };

  if (!expected || typeof expected !== 'object')
    return fail('INVALID_EXPECTATION', 'expected is missing');
  const req = expected.requirement;
  const problem = requirementProblem(req);
  if (problem) return fail('INVALID_EXPECTATION', problem.message);
  const paramIssue = paramsProblem(expected.protocolParams);
  if (paramIssue) return fail('INVALID_EXPECTATION', paramIssue);
  if (!Array.isArray(expected.inputs) || expected.inputs.length === 0) {
    return fail('INVALID_EXPECTATION', 'expected.inputs must be a non-empty list');
  }
  if (!Number.isSafeInteger(expected.ttl) || expected.ttl < 0) {
    return fail('INVALID_EXPECTATION', 'expected.ttl must be a non-negative integer');
  }
  const invalidBefore = expected.invalidBefore ?? null;
  if (
    invalidBefore !== null &&
    (!Number.isSafeInteger(invalidBefore) || invalidBefore < 0 || invalidBefore >= expected.ttl)
  ) {
    return fail(
      'INVALID_EXPECTATION',
      'expected.invalidBefore must be a non-negative integer below expected.ttl',
    );
  }
  const pp = expected.protocolParams;

  const bytes = hexToBytes(txHex);
  if (!bytes) return fail('TX_UNDECODABLE', 'The transaction is not hex');
  let parts: TxParts;
  try {
    parts = splitTransaction(bytes);
  } catch (error) {
    return fail('TX_UNDECODABLE', error instanceof CborError ? error.message : String(error));
  }
  const body = uintKeyedMap(parts.root.items[0]);
  if (!body) return fail('TX_UNDECODABLE', 'The body has a duplicate or non-integer key');
  if (!parts.isValid) add('TX_FLAG_INVALID', 'The validity flag is false');

  // Body keys present and absent.
  const required = [0, 1, 2, 3, 7, 14];
  if (invalidBefore !== null) required.push(8);
  if (req.treasuryDonation > 0n) required.push(22);
  for (const key of body.keys()) {
    if (!required.includes(key)) add('BODY_KEY_UNEXPECTED', `Body key ${key} must be absent`);
  }
  for (const key of required) {
    if (!body.has(key)) add('BODY_KEY_MISSING', `Body key ${key} is missing`);
  }

  // Inputs: the stored selection, and each one still eligible.
  for (const input of expected.inputs) {
    const reason = inputProblem(input, req);
    if (reason) add('INPUT_NOT_ELIGIBLE', `Input ${refOf(input)}: ${reason}`);
  }
  const expectedRefs = new Set(expected.inputs.map(refOf));
  const inputNodes = body.has(0) ? setItems(body.get(0) as CborNode) : [];
  const bodyRefs = new Set<string>();
  for (const node of inputNodes ?? []) {
    const [id, index] = node.kind === 'array' ? node.items : [];
    if (node.kind !== 'array' || node.items.length !== 2 || id?.kind !== 'bytes') continue;
    if (id.value.length !== 32 || index?.kind !== 'uint' || index.value > 0xffffn) continue;
    bodyRefs.add(`${id.value.toString('hex')}#${index.value}`);
  }
  const inputCount = inputNodes?.length ?? 0;
  if (
    !inputNodes ||
    inputCount < 1 ||
    inputCount > DEPOSIT_MAX_INPUTS ||
    bodyRefs.size !== inputCount ||
    bodyRefs.size !== expectedRefs.size ||
    [...bodyRefs].some((ref) => !expectedRefs.has(ref))
  ) {
    add('INPUTS_MISMATCH', 'The inputs are not exactly the stored selection of 1 to 20 outputs');
  }

  // Outputs: the payment when required, then the change.
  const outputNodes =
    body.get(1)?.kind === 'array' ? (body.get(1) as { items: CborNode[] }).items : null;
  const outputs = (outputNodes ?? []).map(parseOutput);
  const wantOutputs = req.payment ? 2 : 1;
  if (!outputNodes || outputs.length !== wantOutputs || outputs.some((o) => o === null)) {
    add('OUTPUTS_MISMATCH', `Expected exactly ${wantOutputs} well-formed output(s)`);
  }
  const parsed =
    outputs.length === wantOutputs && outputs.every((o) => o) ? (outputs as ParsedOutput[]) : null;
  if (parsed) {
    for (const output of parsed) {
      if (output.lovelace < minUtxoLovelace(output.size, pp.coinsPerUtxoByte)) {
        add('OUTPUT_BELOW_MIN_UTXO', 'An output holds less than its minimum ada');
      }
      if (output.valueSize > pp.maxValueSize) {
        add('OUTPUT_VALUE_TOO_LARGE', 'An output value exceeds the maximum value size');
      }
    }
    if (req.payment) {
      const payment = parsed[0];
      const address = paymentAddressBytes(req.payment.address, req.networkId) as Buffer;
      if (
        !payment.address.equals(address) ||
        payment.lovelace !== req.payment.amount ||
        payment.assets.size !== 0 ||
        payment.hasDatumOrScript
      ) {
        add(
          'PAYMENT_OUTPUT_MISMATCH',
          'The output to the address is not exactly the required output',
        );
      }
    }
    const change = parsed[parsed.length - 1];
    const changeAddress = paymentAddressBytes(expected.inputs[0].address, req.networkId);
    if (!changeAddress || !change.address.equals(changeAddress)) {
      add('CHANGE_OUTPUT_MISMATCH', "Change does not go to the first input's address");
    }
    if (change.hasDatumOrScript || !sameAssets(change.assets, sumAssets(expected.inputs))) {
      add('CHANGE_OUTPUT_MISMATCH', 'Change does not carry exactly the tokens the inputs held');
    }
  }

  // Fee, priced for the signed size with every required witness.
  const feeNode = body.get(2);
  const fee = feeNode?.kind === 'uint' ? feeNode.value : null;
  const paymentKeyHashes = paymentKeyHashesOf(expected.inputs, req.networkId);
  const witnessCount = requiredWitnessHashes(paymentKeyHashes, req).length;
  const pricedSize =
    1 +
    parts.body.length +
    dummyWitnessSet(witnessCount).length +
    1 +
    (parts.auxiliaryData?.length ?? 1);
  if (fee === null) {
    add('FEE_BELOW_MINIMUM', 'The fee is not an unsigned integer');
  } else {
    const minFee = ledgerMinFee(pricedSize, pp.minFeeA, pp.minFeeB);
    if (fee < minFee) add('FEE_BELOW_MINIMUM', `The fee ${fee} is below the minimum ${minFee}`);
    if (parts.witnessSet.length > 1 && fee < ledgerMinFee(bytes.length, pp.minFeeA, pp.minFeeB)) {
      add('FEE_BELOW_MINIMUM', `The fee ${fee} does not cover the transaction as signed`);
    }
    const cap = depositFeeCap(pp);
    if (fee > cap) add('FEE_ABOVE_CAP', `The fee ${fee} exceeds the cap of ${cap}`);
    if (parsed) {
      const inputTotal = expected.inputs.reduce((sum, u) => sum + u.lovelace, 0n);
      const outputTotal = parsed.reduce((sum, o) => sum + o.lovelace, 0n);
      if (inputTotal !== outputTotal + fee + req.treasuryDonation) {
        add('VALUE_NOT_CONSERVED', 'Inputs do not equal outputs plus fee plus treasury donation');
      }
    }
  }
  if (Math.max(pricedSize, bytes.length) > pp.maxTxSize) {
    add('TX_TOO_LARGE', `The signed transaction exceeds ${pp.maxTxSize} bytes`);
  }

  const ttlNode = body.get(3);
  if (ttlNode?.kind !== 'uint' || ttlNode.value !== BigInt(expected.ttl)) {
    add('TTL_MISMATCH', `The validity end is not ${expected.ttl}`);
  }
  // A missing start is already BODY_KEY_MISSING, and an unexpected one BODY_KEY_UNEXPECTED.
  const startNode = body.get(8);
  if (
    invalidBefore !== null &&
    startNode &&
    (startNode.kind !== 'uint' || startNode.value !== BigInt(invalidBefore))
  ) {
    add('VALIDITY_START_MISMATCH', `The validity start is not ${invalidBefore}`);
  }

  // The message, always present, its last line exactly the message identifier.
  const auxHashNode = body.get(7);
  const aux = parts.auxiliaryData;
  const lines = aux ? messageOf(parts.root.items[3]) : null;
  const want = messageLines(req.message);
  if (!aux || !lines) {
    add('AUXILIARY_DATA_MISMATCH', 'The label 674 message is missing or malformed');
  } else if (
    lines.length === 0 ||
    lines[lines.length - 1] !== req.message.code ||
    lines.length !== want.length ||
    lines.some((line, i) => line !== want[i]) ||
    lines.some((line) => Buffer.byteLength(line, 'utf8') > DEPOSIT_MESSAGE_LINE_MAX_BYTES)
  ) {
    add('AUXILIARY_DATA_MISMATCH', 'The message is not the required lines and message identifier');
  }
  if (
    aux &&
    (auxHashNode?.kind !== 'bytes' || auxHashNode.value.toString('hex') !== blake2b256Hex(aux))
  ) {
    add('AUXILIARY_DATA_MISMATCH', 'The auxiliary data hash does not match the auxiliary data');
  }

  const signerNodes = body.has(14) ? setItems(body.get(14) as CborNode) : null;
  const signers = (signerNodes ?? []).map((n) =>
    n.kind === 'bytes' && n.value.length === 28 ? n.value.toString('hex') : '',
  );
  const wantSigners = [req.cosignerKeyHash.toLowerCase(), req.stakeKeyHash.toLowerCase()];
  if (
    signers.length !== 2 ||
    !wantSigners.every((h) => signers.includes(h)) ||
    signers[0] === signers[1]
  ) {
    add(
      'REQUIRED_SIGNERS_MISMATCH',
      'Required signers are not exactly the co-signer and the stake key',
    );
  }

  if (req.treasuryDonation > 0n) {
    const donation = body.get(22);
    if (donation?.kind !== 'uint' || donation.value !== req.treasuryDonation) {
      add(
        'DONATION_MISMATCH',
        `The transaction's treasury donation is not exactly ${req.treasuryDonation}`,
      );
    }
  }

  const witnesses = uintKeyedMap(parts.root.items[1]);
  const vkeys = witnesses?.get(0);
  const vkeyItems = vkeys ? setItems(vkeys) : [];
  if (
    !witnesses ||
    [...witnesses.keys()].some((k) => k !== 0) ||
    !vkeyItems ||
    (vkeys !== undefined && vkeyItems.length === 0) ||
    vkeyItems.some(
      (w) =>
        w.kind !== 'array' ||
        w.items.length !== 2 ||
        w.items[0].kind !== 'bytes' ||
        w.items[0].value.length !== 32 ||
        w.items[1].kind !== 'bytes' ||
        w.items[1].value.length !== 64,
    )
  ) {
    add('WITNESS_SET_NOT_VKEY_ONLY', 'The witness set holds something other than vkey witnesses');
  }

  if (violations.length > 0 || fee === null) return { ok: false, violations };
  return { ok: true, txId: blake2b256Hex(parts.body), fee };
}
