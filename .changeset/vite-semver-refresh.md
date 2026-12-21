---
"@lerna-labs/ekklesia-helpers": patch
---

Refresh the lockfile entries for `vite` (to 8.3.7, GHSA-p4f5-76q4-ffq7) and `semver` (to 7.8.6, GHSA-rfgr-cjwv-66j6). `vite` is a development-only dependency of the test toolchain. `semver` is a dependency of `jsonwebtoken`, and its declared range already admits the patched version, so consumers receive it on install.
