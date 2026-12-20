# @lerna-labs/ekklesia-helpers

[![CI](https://github.com/lerna-labs/ekklesia-helpers/actions/workflows/ci.yml/badge.svg)](https://github.com/lerna-labs/ekklesia-helpers/actions/workflows/ci.yml)

Shared helper functions for the Ekklesia platform — deduplicated from the
proposals and voting modules into a single, typed TypeScript library.

## Installation

```bash
npm install @lerna-labs/ekklesia-helpers mongoose
```

`mongoose` is an optional peer dependency, supported range `^9.12.2`, and is needed only by the `./server` entry point and the package root, which re-exports the server helpers. A project that imports from `./json`, `./validation`, `./crypto`, `./auth` or `./cardano` does not need it and gets no copy of `mongoose` from this package. The database helpers in the server export (`connectToDatabase`, `disconnectFromDatabase`, `checkDatabaseConnection`, `isDatabaseConnected` and `checkDatabaseConnectionMW`) drive the global mongoose instance, so a project that uses them installs it itself and lets it resolve to the single copy its own models use. npm fails the install with `ERESOLVE` if that project's mongoose range does not overlap that range.

## Usage

Import from the root or from a specific subpath:

```ts
// Root import
import { validateAddress, verifySignature } from '@lerna-labs/ekklesia-helpers';

// Subpath imports (better tree shaking)
import { validateAddress } from '@lerna-labs/ekklesia-helpers/validation';
import { verifySignature } from '@lerna-labs/ekklesia-helpers/crypto';
import { verifyToken } from '@lerna-labs/ekklesia-helpers/auth';
import { fetchName, fetchIdentity, verifyDeposit } from '@lerna-labs/ekklesia-helpers/cardano';
import { connectToDatabase, loadRoutes } from '@lerna-labs/ekklesia-helpers/server';
import { canonicalize, canonicalBytes } from '@lerna-labs/ekklesia-helpers/json';
```

### Example: Validate a Cardano address

```ts
import { validateAddress } from '@lerna-labs/ekklesia-helpers/validation';

const result = validateAddress('stake1uxmeqz...', 'stake');
if (typeof result === 'string') {
  console.log('Valid stake address:', result);
}
```

### Example: Verify a COSE signature

```ts
import { verifySignature } from '@lerna-labs/ekklesia-helpers/crypto';

const isValid = await verifySignature(payload, address, signatureObject);
```

### Example: Resolve a Cardano identity

```ts
import { fetchName, fetchIdentity } from '@lerna-labs/ekklesia-helpers/cardano';

// Simple name lookup
await fetchName('pool1qqqqqdk4zh...'); // "ATADA"
await fetchName('drep1y2200we9c9...'); // "YUTA"
await fetchName('stake1uxekfkqgs4...'); // "426"

// Rich identity with metadata
await fetchIdentity('pool1qqqqqdk4zh...');
// { displayName: "ATADA", fullName: "ATADA Stakepool in Austria", description: "...", homepage: "https://stakepool.at", type: "pool" }
```

## API

### Validation (`@lerna-labs/ekklesia-helpers/validation`)

| Export            | Description                                                              |
| ----------------- | ------------------------------------------------------------------------ |
| `validateAddress` | Validates Cardano addresses (bech32, hex, DRep CIP-105/CIP-129, calidus) |
| `getAddressType`  | Returns type, key hash, hash type, and network of a bech32 address       |
| `pubKeyToBech32`  | Converts a hex public key to a bech32 address (DRep or calidus)          |
| `extractParts`    | Extracts header byte and body from a hex-encoded address                 |
| `sanitizeInput`   | Sanitizes user input (strips HTML tags/entities, preserves URLs)         |

### Crypto (`@lerna-labs/ekklesia-helpers/crypto`)

| Export                          | Description                                                                       |
| ------------------------------- | --------------------------------------------------------------------------------- |
| `verifySignature`               | Verifies Ed25519 and COSE Sign1 signatures against a Cardano address              |
| `isPartyToScript`               | Checks if an address is a signatory of a native script                            |
| `getScriptCriteria`             | Deprecated: flattens a native script; use `evaluateNativeScript`                  |
| `evaluateNativeScript`          | Evaluates a native script (`cip88` or `strict` time locks)                        |
| `nativeScriptRequiresSignature` | Tells whether a native script needs at least one signature                        |
| `nativeScriptKeyHashes`         | Lists the key hashes in a native script                                           |
| `decodeNativeScript`            | Decodes a CBOR native script into the portable JSON shape                         |
| `nativeScriptHash`              | Computes a native script's policy ID from its CBOR                                |
| `validateScriptSignatures`      | Validates signatures against a native script; requires a `cip88` or `strict` mode |

#### Pool sign-in

For a pool ID, `verifySignature` accepts a signature from the pool cold key,
whose hash is the pool ID, or from the pool's active calidus key (CIP-151). The
active calidus key is the registration with the highest nonce, and an all-zero
key revokes it, so after a revocation only the cold key signs for the pool. A
COSE signature's protected `address` header must name the pool ID, and when the
calidus key signed it may name the calidus ID instead.

The pool must also be registered. `verifySignature` returns
`{ error: 'Pool is not registered' }` for a pool that is retired or was never
registered, whichever key signed. A pool with a pending retirement stays
registered until the epoch its retirement certificate names begins.
`validatePool` runs the same check on its own, so a server can refuse a pool
before asking it to sign.

Both lookups throw `ProviderError` when the provider cannot be reached, so an
outage never reads as an unregistered pool or a missing key.

### Auth (`@lerna-labs/ekklesia-helpers/auth`)

| Export        | Description                                              |
| ------------- | -------------------------------------------------------- |
| `verifyToken` | Verifies JWT tokens from cookies or Authorization header |

### Cardano (`@lerna-labs/ekklesia-helpers/cardano`)

| Export                 | Description                                                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `getScript`            | Fetches a native script by script hash                                                                                        |
| `fetchCalidusKey`      | Fetches the latest calidus key registration for a stake pool                                                                  |
| `fetchDrepName`        | Fetches the on-chain registered name for a DRep                                                                               |
| `validateDrep`         | Returns true only when the DRep ID is currently registered                                                                    |
| `validatePool`         | Returns true only when the stake pool is currently registered                                                                 |
| `fetchHandle`          | Resolves the most representative ADA Handle for an address                                                                    |
| `fetchHandles`         | Resolves every ADA Handle held by an address, in a stable order                                                               |
| `fetchTxInfo`          | Fetches detailed transaction info                                                                                             |
| `fetchPoolTicker`      | Fetches a stake pool's ticker symbol                                                                                          |
| `fetchPoolMetadata`    | Fetches full pool metadata (ticker, name, description, homepage)                                                              |
| `fetchName`            | Resolves a human-readable name for any bech32 identifier                                                                      |
| `fetchIdentity`        | Returns rich identity metadata (displayName, type, description...)                                                            |
| `verifyDeposit`        | Verifies transaction deposits and treasury donations on-chain; can also check a slot window, a message identifier and a depth |
| `fetchUtxosByRef`      | Fetches outputs by `txhash#index`, with tokens, datums, reference scripts and spent state                                     |
| `fetchChainTip`        | Fetches the tip's slot, block height, epoch and time                                                                          |
| `fetchProtocolParams`  | Fetches the current epoch's fee, minimum ada and size parameters                                                              |
| `fetchTxStatus`        | Reports a transaction's confirmations, or `null` when the provider has not seen it                                            |
| `fetchTxMetadata`      | Fetches a transaction's metadata by label, or `null` when the provider has not seen it                                        |
| `submitTransaction`    | Submits a signed transaction and reports `accepted`, `inputs_spent`, `rejected` or `unknown`                                  |
| `buildDepositTx`       | Builds a deposit transaction (treasury donation, payment or both) from resolved outputs                                       |
| `assertDepositTxShape` | Checks transaction bytes against the deposit shape and an expected requirement                                                |
| `assembleDepositTx`    | Checks a wallet's witnesses and assembles the final deposit transaction                                                       |
| `depositCode`          | Computes a vote's message identifier, the last line of every deposit's message                                                |
| `depositFeeCap`        | Computes the highest fee a deposit may pay: the fee of a maximum-size transaction                                             |
| `timeToSlot`           | Converts a UTC time to its slot on `mainnet`, `preprod` or `preview`                                                          |

#### Errors vs. absence

These helpers distinguish "the chain says no" from "we could not ask". A
`null` / `false` / `[]` result always means the provider answered and the thing
genuinely does not exist. If the provider is unreachable, misconfigured, or
rejects the request — an expired `API_TOKEN`, for instance — the call throws a
`ProviderError` naming the provider that failed, after the configured fallback
provider has also been tried.

This matters most for `verifyDeposit`: an outage must never read as a rejected
deposit.

```ts
import { fetchTxInfo, ProviderError } from '@lerna-labs/ekklesia-helpers/cardano';

try {
  const tx = await fetchTxInfo(txHash);
  if (tx === null) {
    // No such transaction on chain.
  }
} catch (error) {
  if (error instanceof ProviderError) {
    // Could not reach the chain — retry, alert, or degrade. Do not treat
    // this as "transaction does not exist".
  }
  throw error;
}
```

#### Telling failures apart

Not every failure wants the same response, so `ProviderError` has two subclasses.
Both extend it, so the block above keeps catching everything; narrow further only
where it changes what you do.

| error                    | meaning                                  | what to do                                                  |
| ------------------------ | ---------------------------------------- | ----------------------------------------------------------- |
| `ProviderAuthError`      | credentials rejected (401, 403, 418)     | retrying will not help — surface it and get the key renewed |
| `ProviderRateLimitError` | throttled or quota exhausted (402, 429)  | wait, then retry; honour `retryAfterSeconds` when set       |
| `ProviderError`          | transient: network failure, timeout, 5xx | retry                                                       |

```ts
import {
  fetchTxInfo,
  ProviderError,
  ProviderAuthError,
  ProviderRateLimitError,
} from '@lerna-labs/ekklesia-helpers/cardano';

try {
  const tx = await fetchTxInfo(txHash);
} catch (error) {
  if (error instanceof ProviderAuthError) {
    // e.g. "[Koios] POST /tx_info failed: HTTP 403 Subscription expired,
    // Please renew your token from https://koios.rest/Profile.html"
    alertOnCall(error.message);
  } else if (error instanceof ProviderRateLimitError) {
    await sleep((error.retryAfterSeconds ?? 60) * 1000);
  } else if (error instanceof ProviderError) {
    scheduleRetry();
  }
  throw error;
}
```

Every `ProviderError` carries `provider`, `status` (when the failure came from a
response), and the upstream explanation in its message. Providers frequently
return the same status for different causes — Koios answers `403` for an expired
subscription, an unrecognised token, and a malformed one alike — so the message
body is what tells them apart.

The fallback provider is always tried before any of these is raised.

Provider HTTP calls to Koios, Blockfrost, and Handle.me are each bounded by a
10 second `AbortController` timeout and retried once before the failure
propagates (and the fallback provider runs, when configured).

Off-chain metadata is deliberately exempt. `fetchDrepName` and
`fetchPoolMetadata` fetch operator-controlled URLs that are expected to be
flaky, so an unreachable or malformed metadata document yields `undefined` /
partial metadata rather than throwing.

#### Deposit transactions

`buildDepositTx`, `assertDepositTxShape` and `assembleDepositTx` take and return
plain values (hex strings, bigints and plain objects), so a caller that loads a
different version of cardano-serialization-lib can use them. Amounts are
lovelace as `bigint`.

1. Resolve the wallet's outputs with `fetchUtxosByRef`, and read
   `fetchChainTip` and `fetchProtocolParams`.
2. `buildDepositTx` keeps only unspent outputs at payment key addresses under
   the proposer's stake key (CIP-19 type 0) that carry no inline datum, datum
   hash or reference script, selects inputs, and returns the unsigned
   transaction with the values to store. Every deposit carries a CIP-20 message
   (label 674) whose last line is the vote's message identifier,
   `depositCode(instanceId, voteId)`. Given a window as `invalidBefore` and
   `invalidHereafter` slots, it refuses with `OUTSIDE_WINDOW` unless
   `invalidBefore <= tip < invalidHereafter`, and the transaction is valid from
   `invalidBefore` until `invalidHereafter` (the ledger accepts it only in a
   slot below that one) or 1800 slots after the tip, whichever is sooner.
3. `buildDepositTx` runs `assertDepositTxShape` on the transaction it built and
   refuses with `SHAPE_INVALID` if the check fails. Run `assertDepositTxShape`
   again on the stored bytes before signing. The check refuses a fee above
   `depositFeeCap`, the fee of a transaction of the maximum size under the same
   protocol parameters.
4. Pass the wallet's `signTx` answer to `assembleDepositTx`. It keeps only valid
   witnesses from the inputs' payment keys and the stake key, and refuses with
   `STAKE_KEY_NOT_SIGNED` when only the stake key's witness is missing. Called
   again with the co-signer's witness, it returns the stored body, the merged
   witness set and the stored auxiliary data as one transaction.
5. Submit it with `submitTransaction`.

| outcome        | meaning                                                                                                        |
| -------------- | -------------------------------------------------------------------------------------------------------------- |
| `accepted`     | the provider took the transaction; `txId` is the hash of its body                                              |
| `inputs_spent` | the ledger refused it because an input is already spent, which is also the answer once this transaction landed |
| `rejected`     | the ledger refused it for another reason, given in `detail`                                                    |
| `unknown`      | no provider gave an answer, so the transaction may or may not have reached the chain                           |

`inputs_spent` and `unknown` are neither success nor failure: ask
`fetchTxStatus` before treating the deposit as lost or sending another
transaction. When no provider answers, the read helpers above throw
`ProviderError` and never return an empty or null result in its place.

The message identifier is the lowercase hex of blake2b-256 over the UTF-8 bytes of
the instance's UUID, in its canonical lowercase 8-4-4-4-12 form, followed by the
UTF-8 bytes of the vote's id. A transaction built with other tools carries it
as the last string of its label 674 `msg` array. In a shell:

```sh
printf '%s' "$INSTANCE_ID$VOTE_ID" | b2sum -l 256
```

`timeToSlot` converts a UTC time to the slot holding it, so a window can be
published in slots. It assumes one-second slots from the network's Shelley
start onward.

`verifyDeposit` can also check a window, a message identifier and a depth:

- `invalidBefore` and `invalidHereafter` are checked against the slot of the
  block holding the transaction. The transaction passes when
  `invalidBefore <= slot <= invalidHereafter`. A transaction below the window is
  refused with `TOO_EARLY`, and one above it with `TOO_LATE`. Each bound is
  optional. Equal bounds are a window of one slot, and the options are refused
  when `invalidBefore` is above `invalidHereafter`.
- With `depositCode`, the transaction's label 674 metadata must hold a `msg`
  array of strings whose last element is exactly that code (CIP-20). Anything
  else is refused with `DEPOSIT_CODE_MISMATCH`.
- With `minConfirmations`, a shallower transaction is refused with
  `TOO_FEW_CONFIRMATIONS`.

When a window bound is set and the transaction data carries no slot, or
`depositCode` is set and the provider cannot say what metadata the transaction
carries, `verifyDeposit` throws `ProviderError` rather than pass or refuse it.

### Server (`@lerna-labs/ekklesia-helpers/server`)

| Export                      | Description                                               |
| --------------------------- | --------------------------------------------------------- |
| `initializeConsole`         | Overrides console methods with colored log-level prefixes |
| `resetConsole`              | Restores original console behavior                        |
| `connectToDatabase`         | Connects to MongoDB with auto-reconnect                   |
| `disconnectFromDatabase`    | Gracefully disconnects from MongoDB                       |
| `checkDatabaseConnection`   | Returns current database connection status                |
| `isDatabaseConnected`       | Boolean check for active database connection              |
| `checkDatabaseConnectionMW` | Express middleware that returns 503 if database is down   |
| `loadEnvironmentVariables`  | Loads `.env.{NODE_ENV}` files with fallback to `.env`     |
| `loadRoutes`                | Recursively loads Express route files from a directory    |

### Canonical JSON (`@lerna-labs/ekklesia-helpers/json`)

| Export           | Description                                                        |
| ---------------- | ------------------------------------------------------------------ |
| `canonicalize`   | Serializes a value to canonical JSON (RFC 8785 / JCS), sorted keys |
| `canonicalBytes` | Returns the UTF-8 bytes of `canonicalize(value)` (a `Uint8Array`)  |

`canonicalize` produces a deterministic, whitespace-free string that is
**byte-for-byte stable regardless of key insertion order** — it is the canonical
byte target for signing and hashing (e.g. blake2b `voteHash` / `merkleRoot`).
The output follows [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) so that
implementations in other languages interoperate. Object keys are sorted by
UTF-16 code unit, array order is preserved, and non-finite numbers
(`NaN`/`Infinity`) are rejected with a `TypeError`.

```ts
import { canonicalize, canonicalBytes } from '@lerna-labs/ekklesia-helpers/json';

canonicalize({ b: 1, a: 2 }); // '{"a":2,"b":1}'
canonicalBytes({ b: 1, a: 2 }); // Uint8Array of the UTF-8 bytes, ready to hash
```

## Environment Variables

The Cardano helpers require at least one provider configured:

| Variable                | Description                                                    |
| ----------------------- | -------------------------------------------------------------- |
| `API_URL`               | Koios API base URL                                             |
| `API_TOKEN`             | Koios API bearer token                                         |
| `BLOCKFROST_URL`        | Blockfrost API base URL (no trailing slash)                    |
| `BLOCKFROST_PROJECT_ID` | Blockfrost project ID                                          |
| `NETWORK_NAME`          | Network name (`mainnet` or `preprod`)                          |
| `PRIMARY_PROVIDER`      | Preferred provider (`koios` or `blockfrost`, default: `koios`) |

If both providers are configured, the secondary is used as automatic fallback.

The auth helper (`verifyToken`) requires:

| Variable     | Description            |
| ------------ | ---------------------- |
| `JWT_SECRET` | Secret for JWT signing |

## Development

```bash
npm install            # Install dependencies
npm run build          # Compile TypeScript
npm run lint           # ESLint + Prettier check
npm run lint:fix       # Auto-fix lint issues
npm run test           # Run tests
npm run test:coverage  # Run tests with coverage
npm run docs           # Generate API documentation
```

## Live Tests

Live integration tests run against real mainnet APIs. Copy `.local.env.example` to `.local.env` and fill in your credentials (at least one provider required):

```bash
cp .local.env.example .local.env
# Edit .local.env with your API credentials

source .local.env && LIVE_TEST=true npx vitest run --reporter=verbose src/cardano/cardanoApi.live.test.ts
```

## Contributing

1. Create a feature branch from `development` (the integration branch)
2. Ensure `npm run lint && npm run test:coverage && npm run build` all pass
3. Add a changeset (`npx changeset`) describing your change
4. Open a pull request into `development`

## Releasing

Merging a change to `main` opens or updates the `chore: release` pull request (branch `changeset-release/main`). Merging that pull request publishes nothing and creates no tag. A maintainer creates a signed annotated tag at the version commit on `main` and pushes it:

```bash
git fetch origin main
git tag -s vX.Y.Z -m "vX.Y.Z" <version-commit-sha>
git push origin vX.Y.Z
```

The tag push runs `publish.yml`. Its first job runs `.github/scripts/verify-release-tag.sh`, and nothing publishes unless the tag is an annotated tag object, GitHub reports its signature as verified, the signed tag points directly at the pushed commit, that commit is an ancestor of `origin/main`, and the tag is `v` followed by the `package.json` version at that commit. The publish job then builds, publishes to npm with provenance, and creates the GitHub Release with the `CHANGELOG.md` section as notes. Release candidates still publish from `staging` under the `rc` dist-tag.
