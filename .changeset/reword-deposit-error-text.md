---
'@lerna-labs/ekklesia-helpers': patch
---

The error text that `verifyDeposit` and the deposit transaction helpers return now says "payment" or "donation" where it said "deposit", and calls the code a message must end in the "message identifier". For example, `Deposit of N lovelace to ADDRESS is less than the required N` is now `Payment of N lovelace to ADDRESS is less than the required N`, and `Transaction message does not end in the deposit code CODE` is now `Transaction message does not end in the message identifier CODE`. Callers that match on these texts need the new wording. Error codes, result shapes and parameter names are unchanged.
