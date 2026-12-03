---
'@lerna-labs/ekklesia-helpers': major
---

`mongoose` moves from `dependencies` to `peerDependencies`, with the range `^9.11.4`. The package no longer installs a copy of its own, so `connectToDatabase`, `disconnectFromDatabase`, `checkDatabaseConnection`, `isDatabaseConnected` and `checkDatabaseConnectionMW` act on the same mongoose instance as the consumer's models. Before, a consumer whose range did not overlap this package's got a second copy, and its models then queried a connection that was never opened and failed with `buffering timed out`.

**Breaking:** a consumer whose own `mongoose` range does not overlap `^9.11.4` now fails to install with `ERESOLVE unable to resolve dependency tree`, where it used to get a second, nested copy. Consumers should declare `mongoose` themselves, so that their own models and these helpers share one instance.
