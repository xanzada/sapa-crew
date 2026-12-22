# Security playbook

Sources: OWASP Top 10:2025, OWASP API Security Top 10:2023, OWASP ASVS 5.0.0, OWASP Top 10 for Agentic Applications 2026. Name the category in `basis` with a CWE when you know it.

## First, the map
1. List every entry point: route, method, who may call it, which parameters, which headers, which file or queue feeds it.
2. List what is worth stealing or breaking: accounts, money, personal data, files, admin functions, keys.
3. For each entry point write who the caller is **according to what check**, and where the object comes from. Gaps in this table are your first candidates.

## Then attack, in this order of yield
| Area | Try |
|---|---|
| Object access (A01, API1) | Two users. Every id in a path, query, body or file name: swap it. Reads, writes, exports, attachments, nested objects |
| Function access (A01, API5) | Every admin or staff route as an ordinary user, and without a token. Other methods on the same path |
| Property access (API3) | Send `role`, `price`, `userId`, `balance`, `status`, `isAdmin` where they do not belong. Read responses for fields the caller should not see (hashes, tokens, other people's data) |
| Injection (A05) | Follow user text into SQL, shell, path, template, regex, header, log, CSV cell, HTML. Check the *odd* inputs: sort order, column names, filters, file names, headers |
| Authentication (A07, API2) | Is the signature checked before the content is used? Is the algorithm fixed? Expiry, revocation on logout and on password change, reuse of an old session, guessable or logged tokens, rate limit on login and codes, different answers for known and unknown emails |
| Payments and webhooks (A08) | Missing or partial signature, signature over parsed instead of raw body, replay, amount or currency not compared, order of events, same event twice |
| Server-side requests (A01) | Any URL supplied by a user: other schemes, loopback, private ranges, redirects, DNS that changes between check and use, decimal and IPv6 forms |
| Files | `..`, absolute paths, encoded separators, symlinks, Windows drive and stream names, prefix checks such as `startsWith("/data")` that accept `/data2`, content type, size |
| Business flow (API6) | Steps skipped, repeated, reversed, or run in parallel. Free or negative totals. Self-referral. Coupon stacking |
| Resource use (API4) | Body size, page size, regex, nested JSON, decompression, unlimited creation of rows |
| Errors and secrets (A02, A04, A10) | Stack traces, debug routes, default passwords, secrets in the repository, weak or unsalted password hashing, predictable random numbers, code that continues after an error |
| Supply chain (A03) | Lockfile present, install scripts, abandoned or look-alike packages, unpinned CI actions, `pull_request_target` with checkout of foreign code |
| Browser side | Stored and DOM scripting, open redirect, CORS that reflects the origin with credentials, cookies without flags, state-changing GET |

## If the product contains an AI agent
Text from users, documents and tool results reaches the model (ASI01). Ask what the model can do with its tools once it is misled (ASI02), with whose rights (ASI03), whether its output is executed (ASI05), and whether a poisoned message stays in memory for the next user (ASI06). The test is not whether the model refuses. It is whether the code around it stops the action.

## Not findings
A missing header with no attack, a version number, "no rate limit" on a harmless route, a theoretical attack behind admin rights that already allow it. Put them in one line under `not_covered` as hardening ideas if they matter.
