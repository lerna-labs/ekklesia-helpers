import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { bech32 } from 'bech32';
import cbor from 'cbor';
import { PrivateKey } from '@emurgo/cardano-serialization-lib-nodejs';

import {
  verifySignature,
  isPartyToScript,
  getScriptCriteria,
  validateScriptSignatures as validateScriptSignaturesRaw,
} from './verifySignature.js';
import { NativeScriptError, type NativeScriptOptions } from './nativeScript.js';

// Most tests exercise the cip88 rule, so this passes it unless a test names another.
const validateScriptSignatures = (
  payload: string,
  address: string,
  signatures: Parameters<typeof validateScriptSignaturesRaw>[2],
  script_body?: Record<string, unknown>,
  options: NativeScriptOptions = { mode: 'cip88' },
): ReturnType<typeof validateScriptSignaturesRaw> =>
  validateScriptSignaturesRaw(payload, address, signatures, script_body, options);

import {
  generic_payload,
  mainnet_stake_address,
  testnet_stake_address,
  mainnet_cip129_drep_id,
  mainnet_cip105_drep_id,
  mainnet_pool_id,
  basic_signing_stake_key,
  cip8_signing_stake_key,
  cip30_signing_stake_key,
  browser_payload,
  browser_basic_signing_stake_key,
  browser_stake_address,
  basic_signing_drep_key,
  cip8_signing_drep_key,
  basic_signing_pool_key,
  cip8_signing_pool_key,
  valid_calidus_payload,
} from '../__fixtures__/signatures.js';

import {
  network_payload,
  network_tampered_payload,
  mainnet_vector,
  testnet_vector,
} from '../__fixtures__/networkSignatures.js';

import { ms, std_signatures, cose_signatures } from '../__fixtures__/scripts.js';
import { ProviderError } from '../cardano/provider.js';

vi.mock('../cardano/cardanoApi.js', () => ({
  getScript: vi.fn(),
  fetchCalidusKey: vi.fn(),
  validatePool: vi.fn(),
}));

const { getScript, fetchCalidusKey, validatePool } = (await import('../cardano/cardanoApi.js')) as {
  getScript: ReturnType<typeof vi.fn>;
  fetchCalidusKey: ReturnType<typeof vi.fn>;
  validatePool: ReturnType<typeof vi.fn>;
};

const key_mismatch = { error: 'The key used for signing does not match the address provided!' };
const calidus_id = 'calidus158zrg2ctr0apt3d6gw3lh20ddtx0yt9qqcu0npnpmapntjgwyf5uy';
const calidus_key = {
  calidus_pub_key: '8afb6bfa5d87d5a798a4d794a2f7921c8857e6c386704ef6bea6ad84ef153aa6',
};

// Re-encodes an address with 12 zero bytes appended to its body.
function withTrailingBytes(address: string): string {
  const { prefix, words } = bech32.decode(address, 256);
  const body = Buffer.concat([Buffer.from(bech32.fromWords(words)), Buffer.alloc(12)]);
  return bech32.encode(prefix, bech32.toWords(body), 256);
}

function toBech32(prefix: string, hex: string): string {
  return bech32.encode(prefix, bech32.toWords(Buffer.from(hex, 'hex')), 256);
}

// Signs the payload as a COSE_Sign1 whose protected address header is `address_hex`.
function coseSign(
  key: PrivateKey,
  address_hex: string,
  payload_hex = generic_payload,
): { COSE_Sign1_hex: string; COSE_Key_hex: string } {
  const header = new Map<number | string, unknown>([
    [1, -8],
    ['address', Buffer.from(address_hex, 'hex')],
  ]);
  const protected_header = cbor.encode(header);
  const payload = Buffer.from(payload_hex, 'hex');
  const sig_structure = cbor.encode(['Signature1', protected_header, Buffer.alloc(0), payload]);
  const signature = Buffer.from(key.sign(sig_structure).to_bytes());
  const cose_key = new Map<number, unknown>([
    [1, 1],
    [3, -8],
    [-1, 6],
    [-2, Buffer.from(key.to_public().as_bytes())],
  ]);
  return {
    COSE_Sign1_hex: cbor
      .encode([protected_header, new Map([['hashed', false]]), payload, signature])
      .toString('hex'),
    COSE_Key_hex: cbor.encode(cose_key).toString('hex'),
  };
}

describe('verifySignature', () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    validatePool.mockResolvedValue(true);
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    vi.restoreAllMocks();
    getScript.mockReset();
    fetchCalidusKey.mockReset();
    validatePool.mockReset();
  });

  describe('input validation', () => {
    it('returns error for missing payload', async () => {
      expect(await verifySignature('', mainnet_stake_address, basic_signing_stake_key)).toEqual({
        error: 'Payload is missing',
      });
    });

    it('returns error for missing address', async () => {
      expect(await verifySignature(generic_payload, '', basic_signing_stake_key)).toEqual({
        error: 'Signer address is not provided',
      });
    });

    it('returns error for missing signature', async () => {
      expect(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await verifySignature(generic_payload, mainnet_stake_address, undefined as any),
      ).toEqual({
        error: 'Signature is not a valid JSON object',
      });
    });

    it('returns error when signature is null', async () => {
      expect(
        await verifySignature(generic_payload, mainnet_stake_address, null as unknown as string),
      ).toEqual({
        error: 'Signature is not a valid JSON object',
      });
    });
  });

  describe('stake key signatures', () => {
    it('validates basic Ed25519 mainnet stake key', async () => {
      expect(
        await verifySignature(generic_payload, mainnet_stake_address, basic_signing_stake_key),
      ).toBe(true);
    });

    it('validates basic Ed25519 testnet stake key', async () => {
      expect(
        await verifySignature(generic_payload, testnet_stake_address, basic_signing_stake_key),
      ).toBe(true);
    });

    it('validates CIP-8 COSE stake key', async () => {
      expect(
        await verifySignature(generic_payload, mainnet_stake_address, cip8_signing_stake_key),
      ).toBe(true);
    });

    it('validates CIP-30 COSE stake key', async () => {
      expect(
        await verifySignature(generic_payload, mainnet_stake_address, cip30_signing_stake_key),
      ).toBe(true);
    });

    it('validates browser COSE signature', async () => {
      expect(
        await verifySignature(
          browser_payload,
          browser_stake_address,
          browser_basic_signing_stake_key,
        ),
      ).toBe(true);
    });

    it('returns error for key mismatch', async () => {
      expect(
        await verifySignature(generic_payload, mainnet_cip129_drep_id, basic_signing_stake_key),
      ).toEqual({
        error: 'The key used for signing does not match the address provided!',
      });
    });
  });

  describe('DRep signatures', () => {
    it('validates basic DRep with CIP-105 ID', async () => {
      expect(
        await verifySignature(generic_payload, mainnet_cip105_drep_id, basic_signing_drep_key),
      ).toBe(true);
    });

    it('validates basic DRep with CIP-129 ID', async () => {
      expect(
        await verifySignature(generic_payload, mainnet_cip129_drep_id, basic_signing_drep_key),
      ).toBe(true);
    });

    it('validates CIP-8 DRep with CIP-105 ID', async () => {
      expect(
        await verifySignature(generic_payload, mainnet_cip105_drep_id, cip8_signing_drep_key),
      ).toBe(true);
    });

    it('validates CIP-8 DRep with CIP-129 ID', async () => {
      expect(
        await verifySignature(generic_payload, mainnet_cip129_drep_id, cip8_signing_drep_key),
      ).toBe(true);
    });
  });

  describe('pool signatures', () => {
    const not_registered = { error: 'Pool is not registered' };
    const revoked_key = { calidus_pub_key: '00'.repeat(32) };
    const record = (key: PrivateKey): { calidus_pub_key: string } => ({
      calidus_pub_key: key.to_public().to_hex(),
    });
    const sign = (key: PrivateKey): { signature: string; publicKey: string } => ({
      signature: key.sign(Buffer.from(generic_payload, 'hex')).to_hex(),
      publicKey: key.to_public().to_hex(),
    });
    // Throwaway keys: `cold` stands in for a pool cold key, so its hash is the pool ID.
    const cold = PrivateKey.generate_ed25519();
    const pool_id = toBech32('pool', cold.to_public().hash().to_hex());
    const active = PrivateKey.generate_ed25519();
    const superseded = PrivateKey.generate_ed25519();
    const other_cold = PrivateKey.generate_ed25519();

    it('accepts the cold key when the pool has no calidus key', async () => {
      fetchCalidusKey.mockResolvedValue(null);
      expect(await verifySignature(generic_payload, mainnet_pool_id, basic_signing_pool_key)).toBe(
        true,
      );
    });

    it('accepts a CIP-8 cold key signature', async () => {
      fetchCalidusKey.mockResolvedValue(null);
      expect(await verifySignature(generic_payload, mainnet_pool_id, cip8_signing_pool_key)).toBe(
        true,
      );
    });

    it('accepts the cold key when the pool has a calidus key', async () => {
      fetchCalidusKey.mockResolvedValue(calidus_key);
      expect(await verifySignature(generic_payload, mainnet_pool_id, basic_signing_pool_key)).toBe(
        true,
      );
    });

    it('accepts the cold key without looking up a calidus key', async () => {
      expect(await verifySignature(generic_payload, pool_id, sign(cold))).toBe(true);
      expect(fetchCalidusKey).not.toHaveBeenCalled();
    });

    it('accepts the active calidus key', async () => {
      fetchCalidusKey.mockResolvedValue(calidus_key);
      expect(
        await verifySignature(
          valid_calidus_payload.payload,
          valid_calidus_payload.pool_id,
          valid_calidus_payload,
        ),
      ).toBe(true);
    });

    it('rejects a calidus key superseded by a later registration', async () => {
      fetchCalidusKey.mockResolvedValue(record(active));
      expect(await verifySignature(generic_payload, pool_id, sign(superseded))).toEqual(
        key_mismatch,
      );
    });

    it('rejects every key once the calidus key is revoked, except the cold key', async () => {
      fetchCalidusKey.mockResolvedValue(revoked_key);
      expect(await verifySignature(generic_payload, pool_id, sign(active))).toEqual(key_mismatch);
      expect(
        await verifySignature(generic_payload, pool_id, {
          signature: '00'.repeat(64),
          publicKey: '00'.repeat(32),
        }),
      ).toEqual(key_mismatch);
      expect(await verifySignature(generic_payload, pool_id, sign(cold))).toBe(true);
    });

    it("rejects another pool's cold key", async () => {
      fetchCalidusKey.mockResolvedValue(record(active));
      expect(await verifySignature(generic_payload, pool_id, sign(other_cold))).toEqual(
        key_mismatch,
      );
    });

    it("rejects another pool's calidus key", async () => {
      fetchCalidusKey.mockResolvedValue(record(active));
      expect(
        await verifySignature(valid_calidus_payload.payload, pool_id, valid_calidus_payload),
      ).toEqual(key_mismatch);
    });

    it.each([
      ['cold key', cold],
      ['calidus key', active],
    ])('refuses a pool that is not registered, signed with its %s', async (_label, key) => {
      validatePool.mockResolvedValue(false);
      fetchCalidusKey.mockResolvedValue(record(active));
      expect(await verifySignature(generic_payload, pool_id, sign(key))).toEqual(not_registered);
      expect(validatePool).toHaveBeenCalledWith(pool_id);
    });

    it('throws ProviderError when the registration lookup fails', async () => {
      validatePool.mockRejectedValue(new ProviderError('Koios', 'POST /pool_info failed'));
      await expect(verifySignature(generic_payload, pool_id, sign(cold))).rejects.toThrow(
        ProviderError,
      );
    });

    it('throws ProviderError when the calidus key lookup fails', async () => {
      fetchCalidusKey.mockRejectedValue(
        new ProviderError('Koios', 'GET /pool_calidus_keys failed'),
      );
      await expect(verifySignature(generic_payload, pool_id, sign(active))).rejects.toThrow(
        ProviderError,
      );
    });
  });

  describe('calidus signatures', () => {
    it('validates calidus ID signed by its key', async () => {
      expect(
        await verifySignature(valid_calidus_payload.payload, calidus_id, valid_calidus_payload),
      ).toBe(true);
    });
  });

  describe('address binding', () => {
    it.each([
      ['mainnet stake', mainnet_stake_address, basic_signing_drep_key],
      ['testnet stake', testnet_stake_address, basic_signing_drep_key],
      ['CIP-105 DRep', mainnet_cip105_drep_id, basic_signing_stake_key],
      ['pool', mainnet_pool_id, basic_signing_drep_key],
      ['calidus', calidus_id, basic_signing_stake_key],
    ])('rejects a signature from another key for a %s address', async (_label, address, key) => {
      fetchCalidusKey.mockResolvedValueOnce(null);
      expect(await verifySignature(generic_payload, address, key)).toEqual(key_mismatch);
    });

    it("rejects a DRep ID whose credential contains the signer's key hash", async () => {
      const drep_id = withTrailingBytes(mainnet_cip129_drep_id);
      expect(await verifySignature(generic_payload, drep_id, basic_signing_drep_key)).toEqual({
        error: 'DRep credential must be 28 bytes',
      });
    });

    it("rejects a stake address whose payload contains the signer's key hash", async () => {
      const stake_address = withTrailingBytes(mainnet_stake_address);
      expect(
        await verifySignature(generic_payload, stake_address, basic_signing_stake_key),
      ).toEqual({ error: 'Stake address must be 29 bytes' });
    });
  });

  describe('network fixtures', () => {
    const vectors = [
      ['mainnet', mainnet_vector, testnet_vector],
      ['testnet', testnet_vector, mainnet_vector],
    ] as const;

    describe.each(vectors)('%s stake address', (_network, own, other) => {
      it('validates a basic Ed25519 signature', async () => {
        expect(await verifySignature(network_payload, own.address, own.basic)).toBe(true);
      });

      it('validates a COSE signature whose header names the address', async () => {
        expect(await verifySignature(network_payload, own.address, own.cose)).toBe(true);
      });

      it('rejects a basic signature over a tampered payload', async () => {
        expect(await verifySignature(network_tampered_payload, own.address, own.basic)).toBe(false);
      });

      it('rejects a COSE signature over a tampered payload', async () => {
        expect(await verifySignature(network_tampered_payload, own.address, own.cose)).toBe(false);
      });

      it("rejects the other network's basic signature", async () => {
        expect(await verifySignature(network_payload, own.address, other.basic)).toEqual(
          key_mismatch,
        );
      });

      it("rejects the other network's COSE signature", async () => {
        expect(await verifySignature(network_payload, own.address, other.cose)).toEqual(
          key_mismatch,
        );
      });
    });
  });

  describe('protected address header', () => {
    const address_mismatch = { error: 'The signed address does not match the address provided!' };
    const key = PrivateKey.generate_ed25519();
    const key_hash = key.to_public().hash().to_hex();
    const other_hash = PrivateKey.generate_ed25519().to_public().hash().to_hex();
    const stake_address = toBech32('stake', 'e1' + key_hash);
    const drep_id = toBech32('drep', '22' + key_hash);

    it('accepts a header naming the claimed stake address', async () => {
      expect(
        await verifySignature(generic_payload, stake_address, coseSign(key, 'e1' + key_hash)),
      ).toBe(true);
    });

    it('rejects a header naming another address with the same key', async () => {
      expect(
        await verifySignature(generic_payload, stake_address, coseSign(key, '61' + key_hash)),
      ).toEqual(address_mismatch);
    });

    it('rejects a header naming the claimed stake address on the other network', async () => {
      expect(
        await verifySignature(generic_payload, testnet_stake_address, cip30_signing_stake_key),
      ).toEqual(address_mismatch);
    });

    it.each([
      ['the bare key hash', key_hash],
      ['the CIP-129 ID', '22' + key_hash],
      ['a mainnet type 6 address', '61' + key_hash],
      ['a testnet type 6 address', '60' + key_hash],
    ])('accepts a DRep header naming %s', async (_label, header) => {
      expect(await verifySignature(generic_payload, drep_id, coseSign(key, header))).toBe(true);
    });

    it.each([
      ['the bare key hash of another key', other_hash],
      ['a type 6 address of another key', '61' + other_hash],
      ['a stake address of the same key', 'e1' + key_hash],
    ])('rejects a DRep header naming %s', async (_label, header) => {
      expect(await verifySignature(generic_payload, drep_id, coseSign(key, header))).toEqual(
        address_mismatch,
      );
    });

    it('accepts a header naming the pool ID when signed with its calidus key', async () => {
      fetchCalidusKey.mockResolvedValueOnce({ calidus_pub_key: key.to_public().to_hex() });
      const pool_hex = Buffer.from(bech32.fromWords(bech32.decode(mainnet_pool_id).words));
      expect(
        await verifySignature(
          generic_payload,
          mainnet_pool_id,
          coseSign(key, pool_hex.toString('hex')),
        ),
      ).toBe(true);
    });

    it('accepts a header naming the calidus ID when signed with its calidus key', async () => {
      fetchCalidusKey.mockResolvedValueOnce({ calidus_pub_key: key.to_public().to_hex() });
      expect(
        await verifySignature(generic_payload, mainnet_pool_id, coseSign(key, 'a1' + key_hash)),
      ).toBe(true);
    });

    it('accepts a header naming the pool ID when signed with the cold key', async () => {
      expect(
        await verifySignature(generic_payload, toBech32('pool', key_hash), coseSign(key, key_hash)),
      ).toBe(true);
    });

    it('rejects a cold key header naming a calidus ID', async () => {
      fetchCalidusKey.mockResolvedValueOnce({ calidus_pub_key: key.to_public().to_hex() });
      expect(
        await verifySignature(
          generic_payload,
          toBech32('pool', key_hash),
          coseSign(key, 'a1' + key_hash),
        ),
      ).toEqual(address_mismatch);
    });

    it('rejects a header naming another pool', async () => {
      fetchCalidusKey.mockResolvedValueOnce(null);
      expect(
        await verifySignature(
          generic_payload,
          toBech32('pool', key_hash),
          coseSign(key, other_hash),
        ),
      ).toEqual(address_mismatch);
    });
  });
});

describe('getScriptCriteria', () => {
  it('extracts criteria from all-of with 1 signer + timelock', () => {
    const criteria = getScriptCriteria(ms.one.script.value as never);
    expect(criteria.keys).toHaveLength(1);
    expect(criteria.keys[0]).toBe('40f07fe0321a211d8fddd174371586f18442ab5efe529b6252f53a83');
    expect(criteria.required).toBe(1);
    expect(criteria.count).toBe(1);
  });

  it('extracts criteria from all-of with 2 signers', () => {
    const criteria = getScriptCriteria(ms.two.script.value as never);
    expect(criteria.keys).toHaveLength(2);
    expect(criteria.required).toBe(2);
  });

  it('extracts criteria from any-of with 3 signers', () => {
    const criteria = getScriptCriteria(ms.seven.script.value as never);
    expect(criteria.keys).toHaveLength(3);
    expect(criteria.required).toBe(1);
  });

  it('extracts criteria from atLeast with required=2', () => {
    const criteria = getScriptCriteria(ms.five.script.value as never);
    expect(criteria.keys).toHaveLength(3);
    expect(criteria.required).toBe(2);
  });

  it('extracts criteria from atLeast with required=1', () => {
    const criteria = getScriptCriteria(ms.four.script.value as never);
    expect(criteria.keys).toHaveLength(3);
    expect(criteria.required).toBe(1);
  });

  it('extracts criteria from atLeast with required=3 (all)', () => {
    const criteria = getScriptCriteria(ms.six.script.value as never);
    expect(criteria.keys).toHaveLength(3);
    expect(criteria.required).toBe(3);
  });

  it('ignores timelock clauses', () => {
    const criteria = getScriptCriteria(ms.one.script.value as never);
    // Should only have 1 key, not include the "after" clause
    expect(criteria.keys).toHaveLength(1);
  });

  it('handles any-of with 2 signers', () => {
    const criteria = getScriptCriteria(ms.eight.script.value as never);
    expect(criteria.keys).toHaveLength(2);
    expect(criteria.required).toBe(1);
  });
});

describe('isPartyToScript', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    getScript.mockReset();
  });

  it('returns error for non-script address', async () => {
    const result = await isPartyToScript(
      generic_payload,
      'stake1uyvx67glm2hdjcfp9pg0d59x0595n372k8sh437vk3hda0gmuz8dq',
      std_signatures.one,
    );
    expect(result).toEqual({ error: 'Address is not script-based' });
  });

  it('returns error when script not found', async () => {
    getScript.mockResolvedValueOnce(false);
    const result = await isPartyToScript(generic_payload, ms.one.cip105, std_signatures.one);
    expect(result).toEqual({ error: 'Script not found' });
  });

  it('validates signer is party to script (CIP-105)', async () => {
    const result = await isPartyToScript(
      generic_payload,
      ms.one.cip105,
      std_signatures.one,
      ms.one.script as never,
    );
    expect(result).toBe(true);
  });

  it('validates signer is party to script (CIP-129)', async () => {
    const result = await isPartyToScript(
      generic_payload,
      ms.one.cip129,
      std_signatures.one,
      ms.one.script as never,
    );
    expect(result).toBe(true);
  });

  it('validates COSE signer is party to script', async () => {
    const result = await isPartyToScript(
      generic_payload,
      ms.one.cip105,
      cose_signatures.one,
      ms.one.script as never,
    );
    expect(result).toBe(true);
  });

  it('returns error when key not in script', async () => {
    const result = await isPartyToScript(
      generic_payload,
      ms.one.cip129,
      std_signatures.two,
      ms.one.script as never,
    );
    expect(result).toEqual({ error: 'The signature is not part of the script' });
  });

  it('returns error instead of throwing for a malformed COSE key', async () => {
    // 83010203 is the CBOR array [1, 2, 3], not a Map.
    await expect(
      isPartyToScript(
        generic_payload,
        ms.one.cip105,
        { COSE_Sign1_hex: '00', COSE_Key_hex: '83010203' },
        ms.one.script as never,
      ),
    ).resolves.toEqual({ error: 'COSE Key is invalid' });
  });

  it('skips getScript call when script_body is provided', async () => {
    await isPartyToScript(
      generic_payload,
      ms.one.cip105,
      std_signatures.one,
      ms.one.script as never,
    );
    expect(getScript).not.toHaveBeenCalled();
  });

  it('calls getScript when script_body is not provided', async () => {
    getScript.mockResolvedValueOnce(ms.one.script);
    await isPartyToScript(generic_payload, ms.one.cip105, std_signatures.one);
    expect(getScript).toHaveBeenCalled();
  });
});

describe('validateScriptSignatures', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    getScript.mockReset();
  });

  describe('input validation', () => {
    it('rejects missing payload', async () => {
      expect(await validateScriptSignatures('', ms.one.cip105, [std_signatures.one])).toEqual({
        error: 'Payload is missing',
      });
    });

    it('rejects missing address', async () => {
      expect(await validateScriptSignatures(generic_payload, '', [std_signatures.one])).toEqual({
        error: 'Signer address is not provided',
      });
    });

    it('rejects non-array signatures', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.one.cip105,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          std_signatures.one as any,
        ),
      ).toEqual({
        error: 'Signatures must be an array',
      });
    });

    it('returns error instead of throwing for a malformed signature', async () => {
      await expect(
        validateScriptSignatures(
          generic_payload,
          ms.one.cip105,
          [{ signature: 'not-a-valid-signature', publicKey: basic_signing_stake_key.publicKey }],
          ms.one.script as never,
        ),
      ).resolves.toEqual({ error: 'Signature is invalid' });
    });
  });

  describe('scenario 1: time-locked single signer', () => {
    it('validates with correct signer', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.one.cip105,
          [std_signatures.one],
          ms.one.script as never,
        ),
      ).toBe(true);
    });

    it('rejects with wrong signer', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.one.cip129,
          [std_signatures.three],
          ms.one.script as never,
        ),
      ).toBe(false);
    });

    it('rejects with wrong COSE signer', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.one.cip105,
          [cose_signatures.two],
          ms.one.script as never,
        ),
      ).toBe(false);
    });
  });

  describe('scenario 2: all of two signers', () => {
    it('validates with both signers (CIP-105)', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.two.cip105,
          [std_signatures.one, std_signatures.two],
          ms.two.script as never,
        ),
      ).toBe(true);
    });

    it('rejects with only one signer', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.two.cip105,
          [cose_signatures.one],
          ms.two.script as never,
        ),
      ).toBe(false);
    });

    it('rejects when one signer is wrong', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.two.cip105,
          [std_signatures.one, std_signatures.three],
          ms.two.script as never,
        ),
      ).toBe(false);
    });

    it('validates with mixed signature types', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.two.cip105,
          [std_signatures.one, cose_signatures.two],
          ms.two.script as never,
        ),
      ).toBe(true);
    });

    it('validates with all COSE signatures', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.two.cip105,
          [cose_signatures.one, cose_signatures.two],
          ms.two.script as never,
        ),
      ).toBe(true);
    });

    it('validates with CIP-129 address', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.two.cip129,
          [std_signatures.one, std_signatures.two],
          ms.two.script as never,
        ),
      ).toBe(true);
    });
  });

  describe('scenario 3: all of one signer', () => {
    it('validates with correct signer', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.three.cip129,
          [std_signatures.one],
          ms.three.script as never,
        ),
      ).toBe(true);
    });

    it('validates with COSE signer', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.three.cip129,
          [cose_signatures.one],
          ms.three.script as never,
        ),
      ).toBe(true);
    });

    it('rejects with wrong signer', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.three.cip129,
          [std_signatures.two],
          ms.three.script as never,
        ),
      ).toBe(false);
    });
  });

  describe('scenario 4: atLeast 1 of 3', () => {
    it('validates with signer #1 alone', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.four.cip129,
          [std_signatures.one],
          ms.four.script as never,
        ),
      ).toBe(true);
    });

    it('validates with mixed signer #1 and COSE #2', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.four.cip105,
          [std_signatures.one, cose_signatures.two],
          ms.four.script as never,
        ),
      ).toBe(true);
    });

    it('validates with all signers', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.four.cip129,
          [std_signatures.one, cose_signatures.two, cose_signatures.three],
          ms.four.script as never,
        ),
      ).toBe(true);
    });
  });

  describe('scenario 5: atLeast 2 of 3', () => {
    it('rejects with only 1 signer', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.five.cip129,
          [std_signatures.one],
          ms.five.script as never,
        ),
      ).toBe(false);
    });

    it('validates with 2 signers', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.five.cip105,
          [cose_signatures.two, std_signatures.three],
          ms.five.script as never,
        ),
      ).toBe(true);
    });

    it('validates with all 3 signers', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.four.cip129,
          [std_signatures.one, cose_signatures.two, cose_signatures.three],
          ms.four.script as never,
        ),
      ).toBe(true);
    });
  });

  describe('scenario 6: atLeast 3 of 3 (all must sign)', () => {
    it('rejects with 1 signer', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.six.cip129,
          [std_signatures.one],
          ms.six.script as never,
        ),
      ).toBe(false);
    });

    it('rejects with 2 signers', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.six.cip105,
          [cose_signatures.two, std_signatures.three],
          ms.six.script as never,
        ),
      ).toBe(false);
    });

    it('validates with all 3 signers', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.four.cip129,
          [std_signatures.one, cose_signatures.two, cose_signatures.three],
          ms.four.script as never,
        ),
      ).toBe(true);
    });
  });

  describe('scenario 7: any of 3 signers', () => {
    it('validates with signer #1 alone', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.seven.cip129,
          [std_signatures.one],
          ms.seven.script as never,
        ),
      ).toBe(true);
    });

    it('validates with 2 signers', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.seven.cip105,
          [std_signatures.one, cose_signatures.two],
          ms.seven.script as never,
        ),
      ).toBe(true);
    });

    it('validates with all 3 signers', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.seven.cip129,
          [std_signatures.one, cose_signatures.two, cose_signatures.three],
          ms.seven.script as never,
        ),
      ).toBe(true);
    });
  });

  describe('scenario 8: any of 2 signers', () => {
    it('validates with signer #1 alone', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.eight.cip129,
          [std_signatures.one],
          ms.eight.script as never,
        ),
      ).toBe(true);
    });

    it('validates with 2 signers', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.eight.cip105,
          [std_signatures.one, cose_signatures.two],
          ms.eight.script as never,
        ),
      ).toBe(true);
    });

    it('rejects signer #3 (not in script)', async () => {
      const result = await isPartyToScript(
        generic_payload,
        ms.eight.cip105,
        std_signatures.three,
        ms.eight.script as never,
      );
      expect(result).toEqual({ error: 'The signature is not part of the script' });
    });
  });

  describe('scenario 9: mesh single key', () => {
    it('mesh key can authenticate script', async () => {
      expect(
        await isPartyToScript(
          generic_payload,
          ms.mesh.cip129,
          std_signatures.mesh,
          ms.mesh.script as never,
        ),
      ).toBe(true);
    });

    it('mesh key can validate script', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.mesh.cip105,
          [std_signatures.mesh],
          ms.mesh.script as never,
        ),
      ).toBe(true);
    });

    it('mesh key can authenticate mesh2 script', async () => {
      expect(
        await isPartyToScript(
          generic_payload,
          ms.mesh2.cip129,
          std_signatures.mesh,
          ms.mesh2.script as never,
        ),
      ).toBe(true);
    });

    it('mesh key can validate mesh2 script', async () => {
      expect(
        await validateScriptSignatures(
          generic_payload,
          ms.mesh2.cip105,
          [std_signatures.mesh],
          ms.mesh2.script as never,
        ),
      ).toBe(true);
    });
  });
});

describe('native scripts with nested clauses and a bare sig root', () => {
  const keys = [0, 1, 2, 3].map(() => PrivateKey.generate_ed25519());
  const hashes = keys.map((key) => key.to_public().hash().to_hex());
  const sigOf = (key: PrivateKey): { signature: string; publicKey: string } => ({
    signature: key.sign(Buffer.from(generic_payload, 'hex')).to_hex(),
    publicKey: key.to_public().to_hex(),
  });
  const sigScript = (i: number): { type: 'sig'; keyHash: string } => ({
    type: 'sig',
    keyHash: hashes[i],
  });
  const body = (value: unknown): never => ({ type: 'timelock', value }) as never;
  const address = ms.one.cip105;

  it('accepts all [any, any] with one key from each branch', async () => {
    const script = body({
      type: 'all',
      scripts: [
        { type: 'any', scripts: [sigScript(0), sigScript(1)] },
        { type: 'any', scripts: [sigScript(2), sigScript(3)] },
      ],
    });
    expect(
      await validateScriptSignatures(
        generic_payload,
        address,
        [sigOf(keys[0]), sigOf(keys[2])],
        script,
      ),
    ).toBe(true);
    expect(
      await validateScriptSignatures(
        generic_payload,
        address,
        [sigOf(keys[0]), sigOf(keys[1])],
        script,
      ),
    ).toBe(false);
  });

  it('does not accept one key of any [all [k0, k1], k2]', async () => {
    const script = body({
      type: 'any',
      scripts: [{ type: 'all', scripts: [sigScript(0), sigScript(1)] }, sigScript(2)],
    });
    expect(await validateScriptSignatures(generic_payload, address, [sigOf(keys[0])], script)).toBe(
      false,
    );
    expect(
      await validateScriptSignatures(
        generic_payload,
        address,
        [sigOf(keys[0]), sigOf(keys[1])],
        script,
      ),
    ).toBe(true);
    expect(await validateScriptSignatures(generic_payload, address, [sigOf(keys[2])], script)).toBe(
      true,
    );
  });

  it('counts a repeated signature once', async () => {
    const script = body({ type: 'atLeast', required: 2, scripts: [sigScript(0), sigScript(1)] });
    expect(
      await validateScriptSignatures(
        generic_payload,
        address,
        [sigOf(keys[0]), sigOf(keys[0])],
        script,
      ),
    ).toBe(false);
  });

  it('counts the member signature when a non-member signature comes first', async () => {
    const script = body({ type: 'all', scripts: [sigScript(0)] });
    expect(
      await validateScriptSignatures(
        generic_payload,
        address,
        [sigOf(keys[1]), sigOf(keys[0])],
        script,
      ),
    ).toBe(true);
  });

  it('does not let a non-member signature fill an atLeast threshold', async () => {
    const script = body({ type: 'atLeast', required: 2, scripts: [sigScript(0), sigScript(1)] });
    expect(
      await validateScriptSignatures(
        generic_payload,
        address,
        [sigOf(keys[0]), sigOf(keys[2])],
        script,
      ),
    ).toBe(false);
  });

  it('accepts a bare sig root in validateScriptSignatures and isPartyToScript', async () => {
    const script = body(sigScript(0));
    expect(await validateScriptSignatures(generic_payload, address, [sigOf(keys[0])], script)).toBe(
      true,
    );
    expect(await validateScriptSignatures(generic_payload, address, [sigOf(keys[1])], script)).toBe(
      false,
    );
    expect(await isPartyToScript(generic_payload, address, sigOf(keys[0]), script)).toBe(true);
    expect(await isPartyToScript(generic_payload, address, sigOf(keys[1]), script)).toEqual({
      error: 'The signature is not part of the script',
    });
  });

  it('refuses a script that needs no signature', async () => {
    const refused = { error: 'Script can be satisfied without any signature' };
    for (const value of [
      { type: 'any', scripts: [sigScript(0), { type: 'before', slot: 5 }] },
      { type: 'atLeast', required: 0, scripts: [sigScript(0)] },
      { type: 'all', scripts: [{ type: 'before', slot: 5 }] },
    ]) {
      expect(
        await validateScriptSignatures(generic_payload, address, [sigOf(keys[0])], body(value)),
      ).toEqual(refused);
    }
  });

  it('returns an error for a malformed script', async () => {
    const result = await validateScriptSignatures(
      generic_payload,
      address,
      [sigOf(keys[0])],
      body({ type: 'all', scripts: 'x' }),
    );
    expect(result).toEqual({ error: 'all script requires a scripts array' });
    expect(
      await isPartyToScript(generic_payload, address, sigOf(keys[0]), body({ type: 'nope' })),
    ).toEqual({ error: 'Unknown native script type: nope' });
  });

  it('reads the script once, so a getter cannot change it between guard and verdict', async () => {
    let reads = 0;
    const flaky = {
      type: 'all',
      get scripts(): unknown[] {
        return ++reads === 1 ? [sigScript(0)] : [];
      },
    };
    // A second read would give an empty all, which holds with no signers. The signatures make the
    // per-signature path run, which must not read the script again.
    expect(
      await validateScriptSignatures(
        generic_payload,
        address,
        [sigOf(keys[1]), sigOf(keys[2])],
        body(flaky),
      ),
    ).toBe(false);
    expect(reads).toBe(1);
  });

  it('reads the options once, so a getter cannot change the mode between guard and verdict', async () => {
    let reads = 0;
    const flaky = {
      get mode(): 'strict' | 'cip88' {
        return ++reads <= 2 ? 'strict' : 'cip88';
      },
      slot: 0,
    };
    const script = { type: 'any', scripts: [sigScript(0), { type: 'after', slot: 100 }] };
    // Under cip88 the after lock holds with no signer, so the script has no owner. Strict at slot 0
    // fails it, so the script needs a signature and no signer means false.
    expect(
      await validateScriptSignatures(generic_payload, address, [], body(script), flaky as never),
    ).toBe(false);
    expect(reads).toBe(1);
  });

  it('refuses a script with no owner under the cip88 rule', async () => {
    const script = { type: 'any', scripts: [sigScript(0), { type: 'after', slot: 100 }] };
    expect(await validateScriptSignatures(generic_payload, address, [], body(script))).toEqual({
      error: 'Script can be satisfied without any signature',
    });
  });

  it('counts the key that was verified, not a key a getter returns on a later read', async () => {
    const script = body({ type: 'all', scripts: [sigScript(0), sigScript(1)] });
    const signatureA = sigOf(keys[0]).signature;
    let reads = 0;
    const flipping = {
      signature: signatureA,
      get publicKey(): string {
        reads++;
        return (reads % 2 === 1 ? keys[0] : keys[1]).to_public().to_hex();
      },
    };
    const before = { ...sigOf(keys[0]) };
    expect(await validateScriptSignatures(generic_payload, address, [before], script)).toBe(false);
    expect(
      await validateScriptSignatures(generic_payload, address, [before, flipping], script),
    ).toBe(false);
  });

  it('does not change the signature objects it is given', async () => {
    const script = body({ type: 'all', scripts: [sigScript(0)] });
    const given = sigOf(keys[0]);
    const copy = { ...given };
    expect(await validateScriptSignatures(generic_payload, address, [given], script)).toBe(true);
    expect(given).toEqual(copy);
  });

  it('accepts a signature whose fields are getters and reads each field once', async () => {
    const script = body({ type: 'all', scripts: [sigScript(0)] });
    const { signature, publicKey } = sigOf(keys[0]);
    const reads = { signature: 0, publicKey: 0 };
    class GetterSignature {
      get signature(): string {
        reads.signature += 1;
        return signature;
      }
      get publicKey(): string {
        reads.publicKey += 1;
        return publicKey;
      }
    }
    expect(
      await validateScriptSignatures(generic_payload, address, [new GetterSignature()], script),
    ).toBe(true);
    expect(reads).toEqual({ signature: 1, publicKey: 1 });
  });

  it('gives the same verdict for a script nested 100,000 levels deep', async () => {
    let node: unknown = sigScript(0);
    for (let i = 0; i < 100_000; i++) node = { type: 'all', scripts: [node] };
    const run = (): Promise<boolean | { error: string }> =>
      validateScriptSignatures(generic_payload, address, [sigOf(keys[0])], body(node));
    expect(await run()).toBe(true);
    expect(await run()).toBe(true);
  });

  it('keeps getScriptCriteria unchanged, including its throw on a bare sig root', () => {
    expect(() => getScriptCriteria(sigScript(0) as never)).toThrow(TypeError);
    const flat = getScriptCriteria({
      type: 'all',
      scripts: [
        { type: 'any', scripts: [sigScript(0), sigScript(1)] },
        { type: 'any', scripts: [sigScript(2), sigScript(3)] },
      ],
    } as never);
    expect(flat.required).toBe(4);
  });
});

describe('validateScriptSignatures time-lock modes', () => {
  const key = PrivateKey.generate_ed25519();
  const hash = key.to_public().hash().to_hex();
  const signature = {
    signature: key.sign(Buffer.from(generic_payload, 'hex')).to_hex(),
    publicKey: key.to_public().to_hex(),
  };
  const body = (value: unknown): never => ({ type: 'timelock', value }) as never;
  const address = ms.one.cip105;
  const run = (
    value: unknown,
    options?: Parameters<typeof validateScriptSignatures>[4],
    signatures = [signature],
  ): Promise<boolean | { error: string }> =>
    validateScriptSignatures(generic_payload, address, signatures, body(value), options);
  const refused = { error: 'Script can be satisfied without any signature' };
  const sigNode = { type: 'sig', keyHash: hash };

  it('counts every lock as satisfied in cip88 mode and refuses a script with no owner', async () => {
    const locked = { type: 'all', scripts: [sigNode, { type: 'before', slot: 10 }] };
    expect(await run(locked)).toBe(true);
    expect(await run(locked, { mode: 'cip88' })).toBe(true);
    expect(await run({ type: 'any', scripts: [sigNode, { type: 'before', slot: 10 }] })).toEqual(
      refused,
    );
  });

  it('evaluates a before lock against the slot in strict mode', async () => {
    const locked = { type: 'all', scripts: [sigNode, { type: 'before', slot: 10 }] };
    expect(await run(locked, { mode: 'strict', slot: 9 })).toBe(true);
    expect(await run(locked, { mode: 'strict', slot: 10 })).toBe(false);
  });

  it('evaluates an after lock against the slot in strict mode', async () => {
    const locked = { type: 'all', scripts: [sigNode, { type: 'after', slot: 10 }] };
    expect(await run(locked, { mode: 'strict', slot: 9 })).toBe(false);
    expect(await run(locked, { mode: 'strict', slot: 10 })).toBe(true);
  });

  it('applies the guard in strict mode', async () => {
    const open = { type: 'any', scripts: [sigNode, { type: 'before', slot: 10 }] };
    expect(await run(open, { mode: 'strict', slot: 9 })).toEqual(refused);
    expect(await run(open, { mode: 'strict', slot: 10 })).toBe(true);
    expect(await run(open, { mode: 'strict', slot: 10 }, [])).toBe(false);
  });

  it('throws a NativeScriptError for options before it checks the other arguments', async () => {
    await expect(
      validateScriptSignaturesRaw('', address, [], undefined, undefined as never),
    ).rejects.toBeInstanceOf(NativeScriptError);
    await expect(
      validateScriptSignaturesRaw('', address, [], undefined, {
        mode: Object.create(null),
      } as never),
    ).rejects.toBeInstanceOf(NativeScriptError);
    await expect(
      validateScriptSignaturesRaw(generic_payload, address, [], undefined, {
        get mode(): string {
          throw new RangeError('getter');
        },
      } as never),
    ).rejects.toBeInstanceOf(NativeScriptError);
  });

  it('throws for invalid options', async () => {
    await expect(run(sigNode, { mode: 'strict' } as never)).rejects.toThrow(
      'strict mode requires a slot or an interval',
    );
    await expect(run(sigNode, { mode: 'x' } as never)).rejects.toThrow('Unknown mode: x');
  });

  it('evaluates a strict interval', async () => {
    const locked = { type: 'all', scripts: [sigNode, { type: 'before', slot: 10 }] };
    const interval = (invalidHereafter: number): { mode: 'strict'; interval: object } => ({
      mode: 'strict',
      interval: { invalidHereafter },
    });
    expect(await run(locked, interval(10))).toBe(true);
    expect(await run(locked, interval(11))).toBe(false);
    expect(await run(locked, { mode: 'strict', interval: {} })).toBe(false);
  });
});

describe('validateScriptSignatures requires options', () => {
  const key = PrivateKey.generate_ed25519();
  const hash = key.to_public().hash().to_hex();
  const signature = {
    signature: key.sign(Buffer.from(generic_payload, 'hex')).to_hex(),
    publicKey: key.to_public().to_hex(),
  };
  const script = {
    type: 'timelock',
    value: { type: 'all', scripts: [{ type: 'sig', keyHash: hash }] },
  };
  const address = ms.one.cip105;
  const raw = validateScriptSignaturesRaw as (...args: unknown[]) => Promise<unknown>;
  const required = 'options with a mode of cip88 or strict are required';

  afterEach(() => {
    getScript.mockReset();
  });

  // script_body is undefined, so a provider lookup would be the next step if the check were missing.
  it.each([
    ['a three-argument call', [], required],
    ['a four-argument call', [undefined], required],
    ['null options', [undefined, null], required],
    ['a string', [undefined, 'cip88'], required],
    ['an empty object', [undefined, {}], 'Unknown mode: undefined'],
    ['an unknown mode', [undefined, { mode: 'lenient' }], 'Unknown mode: lenient'],
    [
      'strict without a slot or interval',
      [undefined, { mode: 'strict' }],
      'strict mode requires a slot or an interval',
    ],
    [
      'strict with both a slot and an interval',
      [undefined, { mode: 'strict', slot: 1, interval: {} }],
      'strict mode takes a slot or an interval, not both',
    ],
  ] as Array<[string, unknown[], string]>)(
    'rejects %s before any lookup',
    async (_name, rest, message) => {
      getScript.mockResolvedValue(script);
      await expect(raw(generic_payload, address, [signature], ...rest)).rejects.toThrow(message);
      await expect(raw(generic_payload, address, [signature], ...rest)).rejects.toBeInstanceOf(
        NativeScriptError,
      );
      expect(getScript).not.toHaveBeenCalled();
    },
  );

  it('works in both modes when options are given', async () => {
    expect(
      await validateScriptSignaturesRaw(generic_payload, address, [signature], script as never, {
        mode: 'cip88',
      }),
    ).toBe(true);
    expect(
      await validateScriptSignaturesRaw(generic_payload, address, [signature], script as never, {
        mode: 'strict',
        slot: 5,
      }),
    ).toBe(true);
    expect(
      await validateScriptSignaturesRaw(generic_payload, address, [signature], script as never, {
        mode: 'strict',
        interval: {},
      }),
    ).toBe(true);
  });
});
