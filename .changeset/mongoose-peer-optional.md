---
'@lerna-labs/ekklesia-helpers': patch
---

The `mongoose` peer dependency is now optional. A project that imports only from `./json`, `./validation`, `./crypto`, `./auth` or `./cardano` no longer gets `mongoose` installed with this package. A project that imports from `./server` or from the package root, which re-exports the server helpers, still declares `mongoose` itself, and the `^9.12.2` range still applies to that copy, so the helpers and the project's models share one instance.
