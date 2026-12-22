# @lerna-labs/ekklesia-helpers

## 4.1.1

### Patch Changes

- fdbf6f1: The error text that `verifyDeposit` and the deposit transaction helpers return now describes the transaction instead of calling it a deposit, and calls the code a message must end in the "message identifier". For example, `Deposit of N lovelace to ADDRESS is less than the required N` is now `The transaction sends N lovelace to ADDRESS, less than the required N`, `Treasury donation of N lovelace is less than the required N` is now `The transaction's treasury donation is N lovelace, less than the required N`, and `Transaction message does not end in the deposit code CODE` is now `Transaction message does not end in the message identifier CODE`. Callers that match on these texts need the new wording. Error codes, result shapes and parameter names are unchanged.

## 4.1.0

### Minor Changes

- 8fd0304: Add helpers that build, check, assemble, submit and follow a deposit transaction. `buildDepositTx` builds a treasury donation, a payment, or both from outputs already resolved on chain, with a CIP-20 message whose last line is always the vote's deposit code from `depositCode(instanceId, voteId)`: the lowercase hex of blake2b-256 over the UTF-8 bytes of the canonical lowercase instance UUID followed by the UTF-8 bytes of the vote id. It takes an optional `invalidBefore` slot, written as the start of the validity interval, and an optional `invalidHereafter` slot that caps the validity end, and refuses with `OUTSIDE_WINDOW` when the tip is before `invalidBefore` or at or after `invalidHereafter`. It runs `assertDepositTxShape` on the transaction it built and refuses with `SHAPE_INVALID` if the check fails. `assertDepositTxShape` checks transaction bytes against the deposit shape and an expected requirement, including the validity start and end, a message ending in exactly the code, and a fee no higher than `depositFeeCap`, the fee of a maximum-size transaction under the given protocol parameters. `assembleDepositTx` keeps only valid wallet witnesses over the stored body, refuses with `STAKE_KEY_NOT_SIGNED` when only the stake key's witness is missing, and joins the stored body, the merged witness set and the stored auxiliary data. All three take and return plain values. `fetchUtxosByRef`, `fetchChainTip`, `fetchProtocolParams`, `fetchTxStatus` and `fetchTxMetadata` read chain state through Koios with the existing Blockfrost fallback and throw `ProviderError` when no provider answers. `submitTransaction` reports `accepted`, `inputs_spent`, `rejected` or `unknown`. `timeToSlot` converts a UTC time to its slot on `mainnet`, `preprod` or `preview`. `verifyDeposit` takes optional `invalidBefore` and `invalidHereafter` slots, a `depositCode` that the transaction's label 674 `msg` array must end in, and `minConfirmations`. A transaction passes when the slot of the block holding it satisfies `invalidBefore <= slot <= invalidHereafter`. `verifyDeposit` refuses with `TOO_EARLY`, `TOO_LATE`, `DEPOSIT_CODE_MISMATCH` or `TOO_FEW_CONFIRMATIONS`. `TxInfo` gains an optional `absolute_slot`. The new `CardanoChainProvider` interface extends `CardanoProvider` with `fetchUtxos`, `fetchTip`, `fetchProtocolParams`, `fetchTxStatus`, `fetchTxMetadata` and `submitTx`; `CardanoProvider` itself is unchanged.

## 4.0.1

### Patch Changes

- 646cb44: The `mongoose` peer dependency is now optional. A project that imports only from `./json`, `./validation`, `./crypto`, `./auth` or `./cardano` no longer gets `mongoose` installed with this package. A project that imports from `./server` or from the package root, which re-exports the server helpers, still declares `mongoose` itself, and the `^9.12.2` range still applies to that copy, so the helpers and the project's models share one instance.

## 4.0.0

### Major Changes

- 82c54db: **Breaking:** `validateScriptSignatures(payload, address, signatures, script_body, options)` now requires `options`, which names how time locks are treated. Pass `{ mode: 'cip88' }` to count every `before` and `after` lock as satisfied. That is the Cardano Token Registry's rule. CIP-88 and CIP-151 define no time-lock rule of their own, and this mode applies the registry's rule to their registrations, where the question is who may sign for a policy. Pass `{ mode: 'strict', slot }` to evaluate the locks as the ledger would for a transaction whose validity interval is `[slot, slot + 1)`. Pass `{ mode: 'strict', interval: { invalidBefore, invalidHereafter } }` to evaluate them against an explicit validity interval. An absent bound fails the locks that need it. A call without valid options, including the old three- and four-argument forms, now throws `NativeScriptError` and the promise rejects. This happens before any provider lookup or signature check, so every caller fails closed until it passes a mode. The options are read first, so even a call with an empty payload throws, and every options failure is a `NativeScriptError`. Options carry only the keys for their mode (`mode` and exactly one of `slot` or `interval` for `strict`, only `mode` for `cip88`). `interval` must be a plain object with only `invalidBefore` and `invalidHereafter`, so a misspelled key throws instead of reading as an absent bound. The parameter order is unchanged, so `script_body` is still the fourth argument; pass `undefined` there to fetch the script.

  Other behavior changes for existing callers: `validateScriptSignatures` now evaluates nested scripts as the ledger does. Previously a nested script was flattened into one key list with one threshold, so `any [all [k1, k2], k3]` accepted k1 alone and `all [any [k1, k2], any [k3, k4]]` demanded four signatures. A script that is satisfied without any signature, such as `atLeast 0` or `any [sig, before X]` under `cip88`, now returns a `SignatureError` (`{ error }`) instead of validating, because it has no owner, and so does a malformed script. `isPartyToScript` checks only that the signing key is in the script and takes no mode; it now accepts a script whose root is a bare `sig`, which previously threw. `getScriptCriteria` is deprecated and unchanged: it still flattens nested scripts and throws on a bare `sig` root.

  New exports: `evaluateNativeScript(script, signerKeyHashes, options)` evaluates `sig`, `all`, `any` and `atLeast` at any nesting depth with the same required `options`. `nativeScriptRequiresSignature` takes the same options and reports whether a script needs at least one signature. `nativeScriptKeyHashes` lists the key hashes at any depth. `decodeNativeScript` decodes a CBOR native script into the portable JSON shape. It accepts the encodings the ledger's decoder accepts for Conway and rejects the rest, including bignums, floats, trailing bytes and key hashes that are not 28 bytes. Slots and `required` beyond `Number.MAX_SAFE_INTEGER` are returned as `bigint`. `nativeScriptHash` computes the policy ID from the exact script bytes. Parsing, evaluation and decoding use explicit stacks, so deep nesting cannot exhaust the JavaScript stack and the same script always gets the same verdict. A script object is parsed once, so shared subtrees cost nothing extra, and a cycle, meaning the same object reached again while it is still being parsed, throws. These functions throw the new `NativeScriptError` on malformed input and on a missing or invalid mode. `validateScriptSignatures` instead returns a `SignatureError` for a malformed script, and throws only for missing or invalid options.

### Patch Changes

- 84838f9: The `mongoose` peer range now starts at 9.12.2, the release that fixes GHSA-xfcm-rmv3-crmq and GHSA-25v4-hrwm-qj9f. The development-only `minimatch` lockfile entry also moves to 11.0.10 (GHSA-3924-r96c-gp9w).

## 3.0.0

### Major Changes

- 6c27bb2: `mongoose` moves from `dependencies` to `peerDependencies`, with the range `^9.11.4`. The package no longer installs a copy of its own, so `connectToDatabase`, `disconnectFromDatabase`, `checkDatabaseConnection`, `isDatabaseConnected` and `checkDatabaseConnectionMW` act on the same mongoose instance as the consumer's models. Before, a consumer whose range did not overlap this package's got a second copy, and its models then queried a connection that was never opened and failed with `buffering timed out`.

  **Breaking:** a consumer whose own `mongoose` range does not overlap `^9.11.4` now fails to install with `ERESOLVE unable to resolve dependency tree`, where it used to get a second, nested copy. Consumers should declare `mongoose` themselves, so that their own models and these helpers share one instance.

- e3c42e9: `verifySignature` now accepts a signature from a pool's cold key, whose hash is the pool ID, whether or not the pool has a calidus key. It previously accepted the cold key only from a pool with no calidus key, and required the calidus key once one was registered. A signature from the pool's active calidus key is still accepted, except when that key is all zeros, which CIP-151 defines as a revocation: an all-zero key now matches no signature. A COSE signature made with the cold key must name the pool ID in its protected `address` header, and one made with the calidus key may name the pool ID or the calidus ID. `verifySignature` now also requires the pool to be registered, and returns `{ error: 'Pool is not registered' }` for a pool that is retired or was never registered, whichever key signed. A pool whose retirement certificate names an epoch that has not yet begun is still registered. The new `validatePool` makes the same check on its own, returning `true` for a registered pool and `false` for a retired or unknown one, and throws `ProviderError` when no provider can answer, as `verifySignature` does. `validatePool` and the new `PoolStatus` type are exported from the package root and from `@lerna-labs/ekklesia-helpers/cardano`. The Koios calidus key lookup now asks for the highest-nonce registration only.

  **Breaking:** the `CardanoProvider` interface adds `fetchPoolStatus(poolBech32): Promise<PoolStatus | null>`, which resolves to `null` for a pool that was never registered. A class that implements `CardanoProvider` must now add `fetchPoolStatus`.

### Patch Changes

- 1f3ddb8: Refresh the development-only `cross-spawn` lockfile entry to 7.1.2 (GHSA-ghv9-86vm-4v8m). It is a dependency of the lint and release toolchain, so this has no effect on consumers of the published package.
- 480f24b: Lint with ESLint 10 and `@eslint/js` 10. The `Not a valid script hash` error thrown by `getScript` now carries the underlying decoder error as `cause`; its message is unchanged.

## 2.1.0

### Minor Changes

- 7c969c7: `getAddressType` now returns `networkId`, typed `number | null` on `AddressTypeInfo`. For a `stake` or `stake_test` address it is the low four bits of the header byte (0 for a testnet, 1 for mainnet, per CIP-0019 "Network Tag"). For `drep`, `drep_script`, `pool` and `calidus` IDs, which carry no network, it is `null`.

### Patch Changes

- 40de028: Refresh `brace-expansion` in `package-lock.json` to 1.1.21 and 5.0.12, closing the denial-of-service advisories in earlier releases. All three copies are development-only dependencies of the lint and documentation toolchain, so this has no effect on consumers of the published package.
- 1f501b0: `getAddressType` now rejects a `calidus`, `stake` or `stake_test` ID whose payload is not exactly 29 bytes (one header byte and a 28-byte hash), returning `{ error: 'Calidus ID must be 29 bytes' }` or `{ error: 'Stake address must be 29 bytes' }`. It previously accepted a longer payload and returned every byte after the header as the key hash, so the key hash could be longer than 28 bytes. A 28-byte payload was already rejected, now with these messages in place of `{ error: 'Not a valid bech32 address' }`.
- b83b965: Remove references to unpublished documents from code comments

  Two comments in the compiled `cardanoApi` output pointed readers at documents that are not published with the package. The comments now stand on their own. Behavior is unchanged.

- 5827928: Refresh the development-only `markdown-it`, `vite` and `vitest` lockfile entries to 14.3.3, 8.3.5 and 4.1.12, closing the advisories in earlier releases. All three are dependencies of the documentation and test toolchain, so this has no effect on consumers of the published package.
- e553435: `getAddressType` now rejects a `pool` or `drep_script` ID whose payload is not exactly 28 bytes, returning `{ error: 'Pool ID must be 28 bytes' }` or `{ error: 'DRep credential must be 28 bytes' }`. It previously accepted a 29-byte payload whatever its first byte and returned the last 28 bytes as the key hash, so it accepted 256 other IDs for every pool and every script DRep. It also accepted a `pool` payload of any other length. `validateAddress` with `drep` rejects the same `drep_script` IDs through it. `validateAddress` with `pool` now returns `{ error: 'Invalid pool ID' }` for a payload that is not 28 bytes, where it previously threw.
- b90e2d7: Raise the declared `mongoose` dependency to `^9.11.4`, the first release that fixes GHSA-gg4r-jv3p-qx3c, GHSA-8332-j7wj-wjw4, GHSA-6972-9mcm-vhwj and GHSA-wr5m-5jph-8m96 in mongoose 9.0.0 up to 9.11.3.
- 85ebc41: Refresh the development-only `source-map-js` lockfile entry to 1.2.2 (GHSA-68fv-2mgg-jv7q).
- a52587b: `validateDrep` now returns `true` only when the provider returns a row whose `drep_status` is `registered`. It previously returned `true` for any returned row, so a deregistered DRep, or a DRep ID that had only ever received a delegation, passed. `active` does not affect the result. The `DrepInfo` type replaces the `registered` boolean with `drep_status` (`registered`, `deregistered` or `not_registered`), which is what Koios `/drep_info` returns since v1.4.0. The Blockfrost provider reports a row with a null `last_active_epoch` as `not_registered`, except `drep_always_abstain` and `drep_always_no_confidence`, which stay `registered`.
- d65c012: `verifySignature` now rejects a COSE signature whose protected `address` header does not name the claimed address, returning `{ error: 'The signed address does not match the address provided!' }`. It previously checked only that the signing key's hash matched the address's credential, so it accepted a signature made for one address as valid for another address carrying the same key hash, such as the same stake address on the other network. For a DRep, the header may instead name the DRep key hash, its CIP-129 ID, or a type 6 address carrying the key hash on either network. For a pool signed with its calidus key, it may name the pool ID or the calidus ID. Plain Ed25519 signatures carry no header and are unaffected.
- 276f119: `verifySignature` now requires the signing key's hash to equal the address's credential, or, for a pool with a registered calidus key, that key's hash. It previously checked only that the credential contained that hash, so it accepted a signature for a crafted DRep ID whose credential was longer than 28 bytes and held the signer's key hash. `getAddressType` and `validateAddress` now reject a DRep ID whose key or script credential is not exactly 28 bytes, returning `{ error: 'DRep credential must be 28 bytes' }`.

## 2.0.4

### Patch Changes

- 8695397: `loadRoutes` now rejects when a route file fails to import. Previously a route file that threw on import was logged and skipped, and the call resolved normally, so a server could start with part of its API missing. The walk now continues past a failing file so every other route is still registered, then the call rejects with an error naming each file that failed and its message. A directory that cannot be read also rejects instead of being logged. Callers should let the rejection stop startup before `app.listen()`.
- 17f196b: `sanitizeInput` now strips HTML tags and entities repeatedly until the text stops changing, instead of in a single pass. A single pass could leave two fragments that reassemble into markup once the text between them is removed, for example `<scr<script>ipt>` collapsing to `<script>`. Consumers importing `sanitizeInput` from `@lerna-labs/ekklesia-helpers/validation` get the fix automatically.

## 2.0.3

### Patch Changes

- db912f9: Regenerate `package-lock.json`, which had not been rebuilt since the 2.0.0 release. `brace-expansion` now resolves to 1.1.18 and 5.0.9 everywhere it appears in the tree, and `vitest`, `@vitest/mocker`, and `@vitest/coverage-v8` now resolve to 4.1.11, closing a denial-of-service advisory in `brace-expansion` and a path-traversal advisory in the `vitest` mocker. All three are development-only dependencies, so this has no effect on consumers of the published package. The lockfile's root version had also stayed at 2.0.0 through the 2.0.1 and 2.0.2 releases while `package.json` moved ahead of it; regenerating brings the two back in sync.

## 2.0.2

### Patch Changes

- d152cb1: Bound Blockfrost requests with a timeout and a retry

  `BlockfrostProvider` called `fetch()` with no timeout, so a slow upstream could hold a request open indefinitely. Each attempt is now bounded by a 10 second `AbortController` timeout and retried once before the error propagates — matching the Koios and Handle.me behavior from 2.0.1.

## 2.0.1

### Patch Changes

- 7a61091: Bound Koios and Handle.me requests with a timeout and a retry

  `KoiosProvider` and `fetchHandleMe` called `fetch()` with no timeout, so a slow upstream could hold a request open indefinitely. Each attempt is now bounded by a 10 second `AbortController` timeout and retried once before the error propagates.

- 70a005f: `isPartyToScript` and `validateScriptSignatures` now return `{ error }` for a
  malformed signature or COSE key instead of throwing, matching `verifySignature`.
  A malformed COSE key previously propagated as an uncaught rejection from these
  two functions even though their return type promises `SignatureError`.
- 7b57677: Raise the mongoose dependency floor to ^9.7.2, fixing a moderate-severity prototype pollution issue in update casting present in versions 9.0.0 through 9.7.1. Consumers of this package now resolve a patched mongoose on install.

## 2.0.0

### Major Changes

- 8488e58: Resolve every handle an address holds, in a stable order (#8)

  `fetchHandles(address)` is new and returns all of an address's handles rather
  than one arbitrary pick, letting callers decide which one is "primary". The
  order is deterministic: the holder's own default handle first where they have
  set one, then shortest-first with a lexicographic tiebreak.

  `fetchHandle(address)` keeps its signature and now returns the first entry of
  that list. Previously it returned `data[0]` from an unsorted Koios response, so
  an address holding several handles could resolve to a different name run to
  run.

  The Koios fallback also now looks up every handle asset it finds instead of only
  the first, and non-error conditions ("No handle found", the Handle.me-to-Koios
  fallback) no longer write to the console.

  **Breaking:** the `CardanoProvider` interface replaces `fetchHandle(address):
Promise<string | null>` with `fetchHandles(address): Promise<string[]>`. Custom
  provider implementations must be updated; callers of the exported helper
  functions are unaffected.

- 8081282: Surface provider outages instead of reporting "not found" (#9)

  The Cardano helpers caught every error and returned `null`/`false`, so an
  unreachable or misconfigured provider — an expired `API_TOKEN`, say — was
  indistinguishable from a transaction, DRep, or pool that genuinely does not
  exist. Callers had no way to tell the two apart.

  `getScript`, `fetchCalidusKey`, `fetchDrepName`, `validateDrep`, `fetchHandle`,
  `fetchHandles`, `fetchTxInfo`, `fetchPoolTicker`, `fetchPoolMetadata` and
  `verifyDeposit` now let `ProviderError` propagate. `fetchName` and
  `fetchIdentity` propagate too, by way of the lookups they delegate to. A falsy result means the
  provider answered and the thing does not exist; a throw means we could not ask.
  The secondary-provider fallback is unchanged and still runs first.

  This matters most for `verifyDeposit`, which previously turned an outage into
  `{ error: 'Transaction not found' }` — rejecting a legitimate deposit.

  The `/crypto` signature helpers (`verifySignature`, `isPartyToScript`,
  `validateScriptSignatures`) propagate too, since they resolve scripts and
  Calidus keys through these lookups. Their `SignatureError` returns are
  correspondingly more trustworthy: `'Script not found'` now means the script is
  genuinely unpublished rather than "we could not check". Note that a
  `SignatureError` is truthy, so callers gating on completeness with `if (!result)`
  were already falling through on that error and should be tightened to
  `if (result !== true)`.

  Off-chain metadata is exempt: `fetchDrepName` and `fetchPoolMetadata` fetch
  operator-controlled URLs that are expected to be flaky, so an unreachable or
  malformed metadata document still yields `undefined` / partial metadata.

  **Breaking:** these functions previously never threw. Call sites in the
  backend, proposal and voting modules need `try`/`catch` around them — see the
  "Errors vs. absence" section in the README for the migration pattern.

### Minor Changes

- 92dca31: Distinguish credential and throttling failures from transient ones

  `ProviderError` reported only `[Koios] POST /tx_info failed`, so callers could
  neither see why a request failed nor tell a dead API key from a blip. Both are
  now addressed.

  **Messages carry the upstream explanation.** The status and a bounded slice of
  the response body are folded in:

  ```
  [Koios] POST /tx_info failed: HTTP 403 Subscription expired, Please renew your
  token from https://koios.rest/Profile.html
  ```

  This matters because a status alone is often ambiguous. Probing the live API
  with a genuinely expired token showed Koios answers `403` for an expired
  subscription, an unrecognised token, and a malformed one alike, and only the
  body distinguishes them.

  **Two subclasses carve out the failures retrying will not fix.** Both extend
  `ProviderError`, so existing `instanceof ProviderError` handling keeps working
  unchanged.

  | error                    | statuses        | meaning                                      |
  | ------------------------ | --------------- | -------------------------------------------- |
  | `ProviderAuthError`      | 401, 403, 418   | credentials rejected; needs an operator      |
  | `ProviderRateLimitError` | 402, 429        | throttled or quota exhausted; wait and retry |
  | `ProviderError`          | everything else | transient; retry                             |

  `ProviderRateLimitError` exposes `retryAfterSeconds` from the `Retry-After`
  header when the provider sends one. Every `ProviderError` now also carries
  `status` when the failure came from a response.

  Applies to both the Koios and Blockfrost providers. The fallback provider is
  still tried before any of these is raised.

## 1.1.1

### Patch Changes

- 0d72439: Update the cbor dependency to version 10.
