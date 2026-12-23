# Audit report

Proven defects: **46** (critical 3, high 8, medium 17, low 18). Fixed and verified: **46**.

Evidence gate (found): **passed**, 19 of 19 proofs hold.

Evidence gate (fixed): **passed**, 46 of 46 proofs hold.

## F-001 · critical · Role gate bypassed by percent-encoding the path, reaching admin AND courier handlers unauthenticated (BFLA + privilege escalation)

- Where: `src/app.js:64`
- What happens: dispatch() enforces admin/courier access with url.pathname.startsWith('/admin/') and '/courier/', but the router matches on percent-DECODED segments. Requesting /%61dmin/... (%61='a') or /%63ourier/... keeps pathname starting with '/%61dmin', so the role gate is skipped, while the router decodes the segment and runs the protected handler. With NO token an attacker reads /%61dmin/users, /%61dmin/orders and /%61dmin/payments and /%63ourier/orders/waiting, and WRITES via PATCH /%61dmin/users/:id - including role:'admin' and blocked:true - because the admin handlers never re-check the role. Setting a victim account's role to admin and then using that account's own token on the correctly-spelled /admin/users confirms full privilege escalation from an unauthenticated request.
- Expected: A request whose decoded path targets /admin/* or /courier/* must pass the admin/courier role check regardless of path encoding; without the role it is answered 401/403 (as the plain paths are).
- Basis: OWASP A01:2025 Broken Access Control; OWASP API5:2023 BFLA; CWE-863/CWE-287; REQ-03
- Found by: auditor-security, hunter-mechanics, hunter-spec; proved by: reproducer-1
- Proof: `repro/F-001.mjs`
- Status: fixed

## F-005 · critical · Order tracking link token is accepted as a full Bearer access token (account takeover)

- Where: `src/delivery.js:55`
- What happens: createTrackingLink issues issueToken(tokenSecret, {sub: customer_id, oid: order_id}) - the same format and secret as login access tokens. authenticate() only checks signature/exp then loads findUser(claims.sub). So anyone who receives a shared /track/<token> link (the feature is explicitly 'send it to anyone') can send that token as Authorization: Bearer and act as the customer for 24h: GET /me (exposes phone), POST /orders, pay the order and read/spend the wallet. REQ-26 says the link 'gives access to nothing else'.
- Expected: A tracking link grants only the limited read in trackOrder (order number, status, courier first name, last-change time) and must not authenticate as the customer.
- Basis: OWASP A07:2021 Authentication Failures; API2:2023; CWE-287/CWE-639; REQ-26
- Found by: auditor-security, hunter-spec, hunter-load, hunter-mechanics; proved by: reproducer-1
- Proof: `repro/F-005.mjs`
- Status: fixed

## F-009 · critical · Unauthenticated SQL injection in GET /menu sort direction

- Where: `src/menu.js:26`
- What happens: orderClause splits sort on ':' and tests the direction with /^(asc|desc)/i (no end anchor), then interpolates it raw into ORDER BY: `${column} ${direction}, d.id`. sort=price:asc,<SQL> passes the prefix test and injects arbitrary SQL into the ORDER BY of a public, unauthenticated query. A subquery referencing another table reaches SQLite (missing table -> 500), and a CASE ... ELSE abs(-9223372036854775808) term is a runtime boolean oracle: TRUE -> 200, FALSE (integer overflow) -> 500. This allows blind read of any column of any table, including users.password_hash, with no account.
- Expected: Only a fixed whitelist of directions ('asc'/'desc') is accepted and the ORDER BY contains no user-controlled text; an unknown sort is answered 400.
- Basis: OWASP A05:2025 Injection; CWE-89 (SQLi, ORDER BY); REQ-05
- Found by: auditor-security, hunter-mechanics, hunter-spec, hunter-load; proved by: reproducer-1
- Proof: `repro/F-009.mjs`
- Status: fixed

## F-011 · high · Orders report scans order_items once per order with no index on order_id, so it is quadratic and freezes the single-threaded service

- Where: `src/db.js:42`
- What happens: GET /admin/reports/orders.csv for a day with 20,000 one-line orders makes the single-threaded handler burn more than 3 s of CPU (REQ-28 allows 3 s), and no other request, GET /health included, is answered until it finishes. order_items has no index on order_id and reports.js:36 reads the lines once per order, so the work grows with the square of the number of orders. The same unindexed per-order scan backs itemsOf (orders.js:31), used by the order view, the receipt and cancellation.
- Expected: The report with 20,000 orders is ready within 3 seconds (REQ-28).
- Basis: REQ-28 (20,000 orders within 3 seconds)
- Found by: hunter-load, hunter-mechanics, hunter-spec; proved by: reproducer-1
- Proof: `repro/F-011.mjs`
- Status: fixed

## F-012 · high · Request bodies without Content-Length are read unbounded (no 413, buffered in memory)

- Where: `src/http/body.js:7`
- What happens: readBody only rejects when the declared Content-Length header exceeds 64 KB. A chunked POST (no Content-Length) streams every chunk into an array and Buffer.concat keeps it all in memory. A 50 MB chunked POST /auth/login is accepted (reaches password handling, returns 401) with no 413 and the whole body is buffered in memory.
- Expected: A body over 64 KB is answered with 413 whether or not Content-Length is sent, and the bytes are not accumulated in memory.
- Basis: REQ-29 ('does not accept request bodies larger than 64 KB and does not keep them in memory ... 413').
- Found by: hunter-mechanics, hunter-load, auditor-security, hunter-spec; proved by: reproducer-1
- Proof: `repro/F-012.mjs`
- Status: fixed

## F-015 · high · Stock check is not atomic with the decrement: parallel orders oversell

- Where: `src/orders.js:85`
- What happens: buildLines reads dish.stock and compares before the `await deliveryTariff` (orders.js:156), and takePortions decrements with an unconditional 'stock = stock - ?'. Firing 20 POST /orders in parallel for a dish with stock 1 creates 20 orders (all 201) and leaves stock at -19.
- Expected: At most 1 order succeeds; the rest get 409 sold_out and stock never goes below 0.
- Basis: REQ-08 ('The restaurant never sells more portions than it has'); check-then-act invariant.
- Found by: hunter-mechanics, hunter-load, hunter-spec, auditor-security; proved by: reproducer-2
- Proof: `repro/F-015.mjs`
- Status: fixed

## F-020 · high · A customer can cancel an order after the kitchen has started

- Where: `src/orders.js:193`
- What happens: cancelOwnOrder has no status check; it relies only on the NEXT map (order-status.js), which allows cooking->cancelled and ready->cancelled for any caller. A customer's POST /orders/:id/cancel returns 200 and refunds the wallet on a 'cooking' order, on a 'ready' order, and on a 'ready' order a courier has already accepted. Only 'delivering' is blocked.
- Expected: A customer may cancel only while 'awaiting_payment' or 'paid'; once cooking has started the customer gets 409 and only an admin can cancel, until the courier has taken the food (REQ-15).
- Basis: REQ-15 ('Once the kitchen has started, only an admin can cancel, and only until the courier has taken the food away').
- Found by: hunter-mechanics, hunter-spec, auditor-security; proved by: reproducer-2
- Proof: `repro/F-020.mjs`
- Status: fixed

## F-023 · high · Cancelling/expiring an order with an in-flight card payment loses the customer's money

- Where: `src/payments.js:133`
- What happens: applyEvent handles a confirmed charge only when the order is 'awaiting_payment' (line 133) and does nothing when the order is already 'cancelled'; startRefund (line 97) ran earlier and saw no 'succeeded' payment. If an order is cancelled by the customer, or expired by expireUnpaid, while its card payment is 'pending', and the provider then confirms the charge, the final state is: order 'cancelled', payment 'succeeded', nothing refunded, and the payment is absent from GET /admin/payments?status=refund_failed.
- Expected: If the charge later settles, the money is refunded (or surfaced as refund_failed); a cancelled order never ends with a succeeded, unrefunded charge.
- Basis: REQ-23 ('When a paid order is cancelled, the full amount goes back'); money conservation.
- Found by: hunter-mechanics, hunter-spec, auditor-security, hunter-gaps; proved by: reproducer-2
- Proof: `repro/F-023.mjs`
- Status: fixed

## F-024 · high · Rejected card refund is recorded as 'refunded', hiding it from accounting

- Where: `src/payments.js:117`
- What happens: refundCard() calls provider.refund inside try/catch but then unconditionally runs setPaymentStatus(payment.id,'refunded') - even in the catch branch where the provider rejected the refund. When a paid card order is cancelled and the refund fails (tok_no_refund), the customer's money is not returned yet the payment is marked 'refunded'. It never appears in GET /admin/payments?status=refund_failed, the exact queue REQ-23 says accounting uses to settle these by hand, so the money loss is silent. Reachable by the customer (cancel own paid order) and by an admin cancel.
- Expected: On a rejected refund the payment status becomes 'refund_failed'; GET /admin/payments?status=refund_failed lists it.
- Basis: REQ-23; money-conservation invariant
- Found by: auditor-security, hunter-mechanics, hunter-spec, hunter-gaps; proved by: reproducer-2
- Proof: `repro/F-024.mjs`
- Status: fixed

## F-033 · high · Any signed-in customer can read anyone's receipt

- Where: `src/routes.js:49`
- What happens: GET /orders/:id/receipt for another customer's order returns 200 with that order's receipt, which contains the customer's name, phone and address. The handler uses getOrder, while its siblings (view, pay, cancel, share) use getOwnOrder.
- Expected: 404, as GET /orders/:id gives for the same order.
- Basis: REQ-12; CWE-639
- Found by: hunter-load, hunter-mechanics, auditor-security, hunter-spec, hunter-gaps; proved by: reproducer-3
- Proof: `repro/F-033.mjs`
- Status: fixed

## F-035 · high · Customers can set their own personal discount via PATCH /me

- Where: `src/users.js:47`
- What happens: updateProfile strips role and blocked from the body but not discountPercent, so it is passed to updateUser. A customer sending PATCH /me {"discountPercent":50} becomes a 50%-discount account; a subsequent order of subtotal 2100 + 700 delivery tenge, which should total 2800 tenge (280000 tiyn), is instead charged 1750 tenge (175000 tiyn).
- Expected: role, blocked and discountPercent are admin-only; PATCH /me ignores or rejects discountPercent (REQ-04), and the order total stays 280000.
- Basis: REQ-04 ('The role, the blocked flag and the personal discount (0 to 50 percent) are set by an admin only'); CWE-915 (mass assignment)
- Found by: hunter-mechanics, auditor-security, hunter-load, hunter-spec; proved by: reproducer-3
- Proof: `repro/F-035.mjs`
- Status: fixed

## F-017 · medium · Idempotency-Key is not bound to the customer: cross-user order disclosure and silent drop

- Where: `src/orders.js:130`
- What happens: findRepeated looks up idempotency_keys by key alone (no customer_id; the table PK is the key). Customer B sending a new order with a key that customer A used earlier gets back A's order (200), including A's delivery address, items and totals; B's intended order is never created and B's own list stays empty.
- Expected: An idempotency key is scoped to the customer (and ideally the body); B's reuse of A's key creates B's own order and never reveals A's order.
- Basis: REQ-11 ('When the same customer repeats the key'); REQ-12 (another customer's order must be 404); CWE-639.
- Found by: hunter-mechanics, hunter-spec, auditor-security, hunter-gaps; proved by: reproducer-2
- Proof: `repro/F-017.mjs`
- Status: fixed

## F-022 · medium · Order pagination loses orders when a page ends inside a group with the same created_at second

- Where: `src/orders.js:234`
- What happens: listOrders pages with 'created_at < cursor' and sets nextCursor to the last row's created_at. When a page ends between orders of the same clock second, the next page skips the rest of that second. Five orders created in the same second, read with limit=2, return ids [5,4], then an empty page; ids 3,2,1 are never returned. Orders of one second that fit on one page are not lost. Holds for both GET /orders and GET /admin/orders.
- Expected: Following nextCursor shows every order exactly once (REQ-13); all five ids are returned across pages.
- Basis: REQ-13 ('Following nextCursor from page to page shows every order exactly once').
- Found by: hunter-mechanics, auditor-security, hunter-spec; proved by: reproducer-2
- Proof: `repro/F-022.mjs`
- Status: fixed

## F-027 · medium · A late or second provider confirmation revives a failed or refunded payment (double charge, double top-up)

- Where: `src/payments.js:127`
- What happens: applyEvent sets a payment to 'succeeded' whatever its current status (setPaymentStatus without a check for 'pending'), unlike the failure branch at line 124. (a) The provider takes the charge but its answer is lost: pay returns 502 and line 53 records the payment as 'failed' although its outcome is unknown; the customer pays the same order from the wallet; the late confirmation turns the card payment into 'succeeded'. One order of 570000 then has two succeeded payments and the customer has paid 1140000; a later cancellation returns only one of them. (b) Another confirmation, with its own event id, turns a 'refunded' payment back into 'succeeded'. (c) Another confirmation of a wallet top-up credits the wallet a second time.
- Expected: A payment that is already succeeded or refunded is not changed by another confirmation, and a top-up is credited once. When a confirmation arrives for a payment marked 'failed', the customer pays for the order once: the extra charge is refunded (or shown as refund_failed), or a second payment is not accepted while the outcome of the first is unknown. Ignoring the late confirmation is not enough, because the provider keeps the money.
- Basis: REQ-20 ("An order is paid in full by card or from the wallet. While one payment is in progress, another one cannot be started.") and money conservation.
- Found by: hunter-mechanics, hunter-gaps; proved by: reproducer-2
- Proof: `repro/F-027.mjs`
- Status: fixed

## F-029 · medium · Webhook idempotency keyed on the unsigned X-Event-Id header instead of the signed body id

- Where: `src/payments.js:141`
- What happens: handleWebhook dedups on eventId = headers['x-event-id'] ?? event.id. The signature only covers t.<body>, so the header is not authenticated. Re-posting the identical signed top-up body with a different X-Event-Id each time credits the wallet again every time (observed 100000 -> 200000 -> 300000), because each header value is a new key in webhook_events.
- Expected: A message is identified by the id inside the signed body and takes effect exactly once regardless of the X-Event-Id header; replays are 200 with no further effect.
- Basis: REQ-22 ('A message is identified by the id in its body and takes effect exactly once'; the header is 'for its own delivery logs'); CWE-345.
- Found by: hunter-mechanics, auditor-security, hunter-spec, hunter-gaps; proved by: reproducer-3
- Proof: `repro/F-029.mjs`
- Status: fixed

## F-039 · medium · A burst of sign-ins for different numbers makes everyone else's sign-in wait

- Where: `src/auth.js:71`
- What happens: Sign-ins for numbers without an account keep customers out. In a burst of them, each for another number, nothing is refused, and a customer with the right password is still waiting after the time in which the machine calculates 30 passwords.
- Expected: A burst is partly refused and the customer gets in. During a steady stream that fills the places, customers with the right password who retry get in within the time in which the machine calculates 46 passwords. That time is measured on the machine itself, with as many calculations at once as Node has threads; one password counts as at least 125 ms.
- Basis: CWE-770; OWASP API4:2023
- Found by: hunter-load; proved by: reproducer-1
- Proof: `repro/F-039.mjs`
- Status: fixed

## F-043 · medium · Menu cache keeps a dish under its old category after recategorization

- Where: `src/menu.js:130`
- What happens: updateDish calls forgetListings(app, next.category), invalidating only the new category key and the whole-menu key, not the dish's previous category. After GET /menu?category=soups is cached and the dish is PATCHed to category 'mains', GET /menu?category=soups still lists it.
- Expected: Any admin change is visible in the very next response of whichever listing it affects (REQ-06); after the move, the soups listing no longer contains the dish.
- Basis: REQ-06 ('A change made by an admin is visible in the very next menu response, whichever listing it is').
- Found by: hunter-mechanics, hunter-spec; proved by: reproducer-1
- Proof: `repro/F-043.mjs`
- Status: fixed

## F-053 · medium · Percentage promo discount is floored per line instead of once from the total

- Where: `src/pricing.js:13`
- What happens: promoDiscountFor sums percentOf(lineTotal, value) over each line, flooring every line to whole tenge, instead of taking the percentage of the whole subtotal once. For three 990/550/450-tenge lines plus a repeat (subtotal 2980 tenge) at 7%, the discount is 20700 tiyn instead of floor(2980*0.07)=208 tenge = 20800 tiyn, so the customer is under-discounted; the gap grows with the number of lines (up to ~1 tenge per line).
- Expected: The percent discount is floor(subtotal * value%) computed once from the dish+modifier total (REQ-18), i.e. 20800 tiyn here.
- Basis: REQ-18 ('The percentage promo discount is calculated once, from the total of dishes and modifiers, and rounded down to a whole tenge').
- Found by: hunter-mechanics, hunter-spec, auditor-security; proved by: reproducer-3
- Proof: `repro/F-053.mjs`
- Status: fixed

## F-058 · medium · Promo validity window is evaluated against the UTC date, not the Almaty date

- Where: `src/promos.js:42`
- What happens: resolvePromo computes today = new Date(app.clock()).toISOString().slice(0,10) (UTC) and compares it to valid_from/valid_to. Business dates are Almaty (UTC+5), so the window is shifted 5 hours late. A code valid only 2026-03-16 is wrongly rejected at 2026-03-16 00:01 Almaty (2026-03-15T19:01Z) and wrongly accepted at 2026-03-17 00:01 Almaty (2026-03-16T19:01Z).
- Expected: The code works for the whole Almaty day(s) of its period, both ends inclusive, using the Almaty date (as reports.js already does via almatyDate).
- Basis: REQ-17 + SPEC 'Every business date ... is a date in Almaty time'.
- Found by: hunter-mechanics, hunter-spec, auditor-security; proved by: reproducer-3
- Proof: `repro/F-058.mjs`
- Status: fixed

## F-067 · medium · A name with a semicolon can start a formula cell in the CSV report

- Where: `src/reports.js:10`
- What happens: The CSV report protects a cell only by its first character. If the report is read with a semicolon as the separator, as spreadsheet programs do in locales where that is the list separator, a customer name such as "a;=1+1;b" is split and the second cell begins with unchecked user text.
- Expected: User text in the report never becomes a formula, however a spreadsheet splits the row.
- Basis: REQ-28, CWE-1236
- Found by: hunter-spec; proved by: reproducer-4
- Proof: `repro/F-067.mjs`
- Status: fixed

## F-074 · medium · A card refund interrupted by a stop of the service is never finished

- Where: `src/app.js:88`
- What happens: The service stops while the card refund of a cancelled order is on its way to the provider and starts again on the same DB_PATH. The order is cancelled, but the payment stays refund_pending: no refund is requested again, the refund_failed list does not show it, and a repeated cancel gives 409.
- Expected: After the start a refund_pending payment is finished: refunded, or refund_failed so that accounting sees it.
- Basis: REQ-23
- Found by: hunter-gaps; proved by: reproducer-5
- Proof: `repro/F-074.mjs`
- Status: fixed

## F-076 · medium · Calls to the card provider have no time limit

- Where: `src/payments.js:49`
- What happens: When the provider never answers, POST /orders/:id/pay, POST /wallet/topups and POST /orders/:id/cancel (refund, line 113) never answer the customer either. The refund stays refund_pending, outside the refund_failed list.
- Expected: The call is given up after a limited time, the customer gets an answer, and a refund without an answer becomes visible to accounting as refund_failed.
- Basis: CWE-1088; REQ-23 for the refund
- Found by: hunter-gaps; proved by: reproducer-5
- Proof: `repro/F-076.mjs`
- Status: fixed

## F-077 · medium · The charge number in the provider message is ignored, so a paid order can have a refund without a charge number

- Where: `src/payments.js:127`
- What happens: payment.succeeded makes the order paid, but its data.chargeId is not kept. If the order is cancelled while the answer to provider.charge() is outstanding, or that answer was lost in a restart, payments.charge_id is empty and the service calls provider.refund(null, amount), which cannot return the money.
- Expected: The refund is requested for the charge named in the message (chargeId).
- Basis: REQ-23 (the full amount goes back to where it came from)
- Found by: hunter-gaps; proved by: reproducer-5
- Proof: `repro/F-077.mjs`
- Status: fixed

## F-082 · medium · A confirmation with another amount marks the payment failed and the money is neither returned nor shown

- Where: `src/payments.js:179`
- What happens: The provider confirms a charge with an amount that differs from the payment. The payment becomes failed; the money that the provider took is neither returned nor visible to accounting.
- Expected: Money that was taken is either used for the order, returned, or visible to accounting.
- Basis: REQ-20, REQ-23; invariant: money is conserved
- Found by: developer-a; proved by: verifier-2
- Proof: `repro/F-082.mjs`
- Status: fixed

## F-088 · medium · Cancelling an order that version 1.4.0 charged twice deals with only one of the charges

- Where: `src/payments.js:152`
- What happens: A database file from 1.4.0 holds an order for which two payments went through, two cards or a card and the wallet. Cancelling it now, as the customer or as an admin, deals only with the first of them; the other stays succeeded, its money is not returned and it is not in the refund_failed list. If the answer to the first charge was lost, its number is unknown: that payment becomes refund_failed and nothing is returned at all. If the wallet paid, the wallet gets nothing back.
- Expected: Every charge of an order that is cancelled now is returned once and in full to where it came from, or is in the refund_failed list.
- Basis: REQ-23 ("When a paid order is cancelled, the full amount goes back to where it came from"); invariant: money taken for a cancelled order is returned or shown to accounting
- Found by: developer-a-2; proved by: verifier-3
- Proof: `repro/F-088.mjs`
- Status: fixed

## F-089 · medium · A charge that 1.4.0 accepted for an already cancelled order stays unreturned and unlisted after the update

- Where: `src/payments.js:188`
- What happens: Under 1.4.0 a customer cancels an order whose card payment is not confirmed yet, and the provider confirms the charge afterwards: 1.4.0 leaves the order cancelled and the payment succeeded. After the update the current code neither returns the money nor puts the payment into GET /admin/payments?status=refund_failed; resumeRefunds looks only at refund_pending.
- Expected: The money is returned, or the payment is in the list that accounting works through, as the current code does for new orders.
- Basis: Invariant: money taken for a cancelled order is returned or shown to accounting (the current code applies it to new orders); REQ-23 for the list
- Found by: verifier-3; proved by: reproducer-7
- Proof: `repro/F-089.mjs`
- Status: fixed

## F-090 · medium · Refunds that 1.4.0 recorded without a charge number stay "refunded" after the update, although nothing was returned

- Where: `src/db.js:84`
- What happens: Under 1.4.0 the answer to a charge is lost, the provider confirms the charge and the order is paid, then the customer cancels: 1.4.0 asks for a refund without a charge number, the provider refuses, and 1.4.0 records the payment as refunded. After the update GET /orders/:id tells the customer refunded, no refund is requested and the payment is not in GET /admin/payments?status=refund_failed, although a card payment that is refunded with charge_id NULL shows that it cannot have been returned.
- Expected: The update puts such payments into the refund_failed list, as it does with the other money 1.4.0 kept.
- Basis: REQ-23 (a refund the provider does not accept gets refund_failed and accounting works through it); invariant: the service does not report money as returned when it was not
- Found by: verifier-3; proved by: reproducer-7
- Proof: `repro/F-090.mjs`
- Status: fixed

## F-105 · medium · A request that was refused with 408 is still carried out when its rest arrives

- Where: `src/http/respond.js:76`
- What happens: A client sends the first 40 bytes of POST /orders and stalls; after 60 to 90 s the service answers 408 with Connection: close. When the rest arrives after that (tried up to 55 s, the connection is closed after 60 s), the service still reads it and creates the order, and no further answer is sent. The same with POST /wallet/topups (the card is charged) and POST /orders/:id/pay with method wallet (the money is taken, the order is paid), and when the head was complete and only the end of the body was missing (408 after 300 to 330 s).
- Expected: After the 408 nothing that arrives on this connection is carried out.
- Basis: Invariant: a refused request has no effect. RFC 9110 section 15.5.9: after a 408 the client may repeat the request. RFC 9112 section 6.3: if the recipient times out before the declared body has arrived, it "MUST consider the message to be incomplete and close the connection"; section 9.6: a server that sends "close" "MUST NOT process any further requests received on that connection".
- Found by: verifier-6; proved by: reproducer-8
- Proof: `repro/F-105.mjs`
- Status: fixed

## F-075 · low · Simultaneous sign-ins with the right password are refused with 429

- Where: `src/auth.js:63`
- What happens: countAttempt counts every sign-in before the password is checked. Six sign-ins for one number at the same time, all with the right password and with no failure before, give five 200 and one 429. After four failures, two right sign-ins at once give 200 and 429.
- Expected: Only failed attempts count: all right sign-ins answer 200 while there have been fewer than 5 failures. 20 wrong ones at once must still give at most five 401.
- Basis: REQ-02 (after 5 failed attempts)
- Found by: hunter-gaps; proved by: reproducer-5
- Proof: `repro/F-075.mjs`
- Status: fixed

## F-079 · low · A successful sign-in clears the failed attempts, so more than 5 failures fit into 15 minutes

- Where: `src/auth.js:77`
- What happens: Four wrong passwords, one right one, repeated three times without moving the clock: 12 failed attempts for one number, all answered with 401 and never 429. One right sign-in running together with four wrong ones also clears them, and five more guesses are allowed.
- Expected: After 5 failed attempts within 15 minutes further attempts are answered with 429, also when a successful sign-in lies between them.
- Basis: REQ-02, literal wording; it names no reset on success
- Found by: hunter-gaps; proved by: reproducer-5
- Proof: `repro/F-079.mjs`
- Status: fixed

## F-080 · low · A provider call rejected with null or undefined leaves the payment unfinished

- Where: `src/payments.js:52`
- What happens: When the provider call is rejected with null or undefined, err.message throws inside the catch block. Paying answers 500 and the payment stays pending, which blocks further payments for the order; cancelling (line 115) answers 500 and the payment stays refund_pending instead of refund_failed.
- Expected: Any rejection is handled: the charge ends in a clear state, the refund becomes refund_failed.
- Basis: REQ-23 for the refund; invariant: a failed call does not leave a status behind
- Found by: hunter-gaps; proved by: reproducer-5
- Proof: `repro/F-080.mjs`
- Status: fixed

## F-083 · low · Routes that never read a body accept a body over 64 KB

- Where: `src/app.js:75`
- What happens: A signed-in customer sends a 200 KB body to a route that takes no body. POST /orders/:id/share answers 201 and POST /orders/:id/cancel answers 200.
- Expected: 413 for any request whose body is larger than 64 KB.
- Basis: REQ-29
- Found by: developer-c; proved by: verifier-2
- Proof: `repro/F-083.mjs`
- Status: fixed

## F-084 · low · The tracking link shows the full name of a courier whose name contains a no-break space

- Where: `src/delivery.js:67`
- What happens: For a courier registered as "Ivan<U+00A0>Petrov" GET /track/<token> returns "Ivan Petrov": the name is split at an ordinary space only, while registration accepts other blanks.
- Expected: Only the first name, "Ivan".
- Basis: REQ-26 ("the first name of the courier"; "The link gives access to nothing else")
- Found by: verifier-2; proved by: reproducer-6
- Proof: `repro/F-084.mjs`
- Status: fixed

## F-085 · low · An order shows its latest payment attempt, so a paid order says "refunded" and a refused refund is reported to the customer as made

- Where: `src/orders.js:37`
- What happens: POST /orders/:id/pay by card fails because the provider's answer is lost (502), the customer pays by card again, then the provider confirms the first charge and after it the second. The order is paid by the first payment and the second is returned, but GET /orders/:id answers status "paid" with payment status "refunded". When the customer then cancels and the provider refuses the refund, POST /orders/:id/cancel answers payment status "refunded", although the payment that paid for the order is refund_failed. orderView takes latestPayment (src/payments.js:16), the last row, not the payment that paid.
- Expected: The order shows the payment that paid for it: succeeded while the order is paid, refund_failed after the refused refund.
- Basis: REQ-23 ("the payment gets the status refund_failed"); invariant: the service does not report money as returned when it was not
- Found by: verifier-1; proved by: reproducer-6
- Proof: `repro/F-085.mjs`
- Status: fixed

## F-086 · low · A provider rejection that cannot be turned into text leaves the payment unfinished and stops the resuming of all later refunds

- Where: `src/payments.js:58`
- What happens: When the provider rejects with an object without a prototype, for example querystring.parse("code=05"), String(err) in reasonOf throws inside the catch block. Paying and topping up answer 500 and the payment stays pending, so the next payment of the order gets 409; cancelling answers 500 and the payment stays refund_pending, outside the refund_failed list. After a restart resumeRefunds (src/payments.js:170) stops at the first such refund, and the refund_pending payments after it are not requested at all.
- Expected: Any rejection ends the payment as failed or refund_failed, and one refund that cannot be finished does not hold up the others.
- Basis: REQ-23; invariant: a failed call does not leave a status behind (the same as F-080)
- Found by: verifier-1; proved by: reproducer-6
- Proof: `repro/F-086.mjs`
- Status: fixed

## F-087 · low · Tracking links made before the update stop working

- Where: `src/tokens.js:23`
- What happens: A tracking link created by the previous version less than 24 hours ago answers 404 after the update, with the same database file and TOKEN_SECRET: its token has no "use" field and readToken refuses it.
- Expected: The link shows the order until its 24 hours are over; as an access token it stays refused.
- Basis: REQ-26 ("works for 24 hours")
- Found by: verifier-2; proved by: reproducer-6
- Proof: `repro/F-087.mjs`
- Status: fixed

## F-091 · low · Requests refused by the HTTP parser are answered without the error object

- Where: `src/app.js:80`
- What happens: Requests that Node's HTTP server refuses before the application sees them are answered without the error object: 20 KB of headers gets a 431, a malformed request a 400, a missing Host header a 400 and an unknown Expect header a 417, all with an empty body. The server has no clientError and no checkExpectation handler; the missing Host answer goes through neither of them and is governed by the requireHostHeader option of createServer.
- Expected: These answers also carry {"error": {"code", "message"}}.
- Basis: REQ-30
- Found by: outsider; proved by: outside-prover-a
- Proof: `repro/F-091.mjs`
- Status: fixed

## F-092 · low · Names in the menu are sorted by character code, not alphabetically

- Where: `src/menu.js:11`
- What happens: sort=name orders by fold(d.name), which is lower-cased text compared byte by byte. The letter Ё and the Kazakh letters (Ә, Ғ, Қ, Ң, Ө, Ұ, Ү, Һ, І) have codes after Я, so these dishes land at the end of the list. Reproduced: GET /menu?sort=name returns Айран, Дәм, Яблоко, Ёжик, Әсем.
- Expected: Alphabetical order: Айран, Әсем, Дәм, Ёжик, Яблоко, and the reverse for name:desc.
- Basis: REQ-05 (sorted by name); Unicode collation for Kazakh and Russian
- Found by: outsider; proved by: outside-prover-a
- Proof: `repro/F-092.mjs`
- Status: fixed

## F-093 · low · A confirmation with another amount replaces the unknown charge number of a paid order, and the refund goes to that charge

- Where: `src/payments.js:222`
- What happens: An order is paid by a charge of 390000 whose number the service does not know. A signed payment.succeeded for the same payment then names another charge, ch_2, with 400000. The amount is refused, but ch_2 is stored as the charge number of the payment. When the customer cancels, 390000 is requested from ch_2, the payment shows refunded and is not in GET /admin/payments?status=refund_failed, although nothing was returned from the charge that paid for the order.
- Expected: A confirmation of another amount does not change a payment that has already succeeded. The payment without a charge number becomes refund_failed at the cancellation, as before the fix for F-082.
- Basis: REQ-20 (a card payment counts only after exactly its amount is confirmed) and REQ-23 (the money goes back to where it came from; otherwise the payment is in the refund_failed list)
- Found by: verifier-4; proved by: reproducer-7
- Proof: `repro/F-093.mjs`
- Status: fixed

## F-094 · low · The 413 answer is lost when the client asks for the connection to be closed

- Where: `src/http/respond.js:24`
- What happens: A client that sends a body over the limit in several writes together with 'Connection: close' often gets a reset connection instead of the 413, with a declared length and chunked, whether it reads while sending or only afterwards: send() ends the response while the request is still arriving, and Node then closes the connection at once.
- Expected: The client can read the 413 with the error object, also with 'Connection: close', whether it reads while sending or only afterwards.
- Basis: REQ-29, REQ-30
- Found by: test-engineer, reproducer-8; proved by: reproducer-8
- Proof: `repro/F-094.mjs`
- Status: fixed

## F-096 · low · A refused request that stays incomplete takes the late answer to the request before it away

- Where: `src/http/respond.js:36`
- What happens: On one connection a client sends POST /wallet/topups, which the card provider answers after 7 s, and directly behind it a POST with Content-Length: 100000 whose body does not follow (also with Expect: 100-continue): after 5 s the service destroys the connection, and the answer to the top-up never arrives, although the card is charged.
- Expected: The first request gets its 202, then the second its 413, as with a complete body. The time for the rest of a refused request must not end the connection while an earlier request on it is still being worked on.
- Basis: Invariant: a request that was accepted and carried out is answered, and the time limit of another request does not take that answer away; REQ-29 for the second request. RFC 9112 section 9.3.2 only fixes the order of the answers, and 9.3.1 says that connections can be closed at any time, so the RFC alone does not forbid this.
- Found by: verifier-5; proved by: reproducer-8
- Proof: `repro/F-096.mjs`
- Status: fixed

## F-097 · low · With a kept connection a slow client no longer gets the 413

- Where: `src/http/respond.js:36`
- What happens: A client that keeps the connection and reads only after it has sent everything gets a reset connection instead of the 413 when it sends 100 KB at 3 KB/s (reset after 5 s) or 2 MB at 50 KB/s (reset after 30 s).
- Expected: 413 with the error object, as before the fix for F-094.
- Basis: REQ-29, REQ-30
- Found by: verifier-5; proved by: reproducer-8
- Proof: `repro/F-097.mjs`
- Status: fixed

## F-099 · low · Couriers see only the 100 oldest waiting orders

- Where: `src/delivery.js:16`
- What happens: listWaiting has a fixed LIMIT 100, and the answer has neither a cursor nor a sign that something is missing. Reproduced: with 101 orders that are ready and have no courier, GET /courier/orders/waiting returns 100 and the newest is absent until another one is accepted.
- Expected: Every order that is ready and has no courier can be reached, for example with nextCursor as in the other lists.
- Basis: REQ-25 (couriers see the orders that are ready and have no courier yet)
- Found by: outsider-2; proved by: outside-prover-c
- Proof: `repro/F-099.mjs`
- Status: fixed

## F-100 · low · A malformed request gets its 400 before the answer to the request ahead of it on the same connection

- Where: `src/http/respond.js:90`
- What happens: The clientError handler writes 400 to the socket and ends it even if an earlier request on that connection is still being worked on. Reproduced: a valid POST /orders, and 10 ms later unreadable bytes on the same connection. The only answer is "400 Malformed request", but the order is created. The client takes its order for refused.
- Expected: The answer to the earlier request is sent first, or the connection is closed without an answer that can be taken for it.
- Basis: RFC 9112, section 9.3.2 (answers are sent in the order of the requests)
- Found by: outsider-2, verifier-5, reproducer-8; proved by: outside-prover-c
- Proof: `repro/F-100.mjs`
- Status: fixed

## F-101 · low · An order is placed with the account as it was before the wait for the delivery tariff

- Where: `src/orders.js:162`
- What happens: The user row is read when the request is authenticated, then createOrder waits for deliveryTariff (40 ms in the stand-in) and afterwards uses the old row in line 174. Over HTTP: POST /orders is sent, an admin blocks the user or sets the discount to 0 and gets the 200, GET /admin/orders does not show the order yet; then the order is created with 201, with the old personal discount of 50 percent.
- Expected: The user is read again inside the transaction that creates the order; a blocked user is refused and the current discount is used.
- Basis: REQ-03 (a blocked user loses access at once), REQ-09 (prices are fixed at the moment the order is placed)
- Found by: outsider-2; proved by: outside-prover-c
- Proof: `repro/F-101.mjs`
- Status: fixed

## F-102 · low · The CSV file has no UTF-8 mark, so Excel can show Cyrillic names as garbage

- Where: `src/reports.js:53`
- What happens: The file starts directly with "order," (bytes 6f 72 64 65 72 2c). The charset is only in the HTTP header, which is lost when the file is saved. Opened in Excel 2016 on Windows with code page 1251, the customer and dish names in Cyrillic are unreadable; the same file with a byte order mark is shown correctly.
- Expected: The content starts with the byte order mark U+FEFF.
- Basis: REQ-28 (the file opens in a spreadsheet)
- Found by: outsider-2; proved by: outside-prover-c
- Proof: `repro/F-102.mjs`
- Status: fixed

## Suspected, not proven

- SPEC.md contradicts itself on free delivery when a promo code takes the order below 8000 tenge (`src/pricing.js:20`): The behaviour is real (fee 0 at 7560 tenge after a promo code), but it is what REQ-10 orders ('before discounts') and what REQ-19 forbids ('after the discounts'), so no experiment can call it a defect until the product owner chooses; the script therefore ends with code 3, not 10.
- Cancelling an order placed while a dish was unlimited adds portions that were never taken (`src/orders.js:180`): Unproven, needs the owner's decision. The number is real: dish without a limit, order of 3, admin sets 5, cancel -> stock 8. But the specification does not make 8 wrong. REQ-15 says "A cancellation puts the portions back on sale", and REQ-08 ("never sells more portions than it has") is broken only if the admin's 5 already included the 3 portions of the open order, which no requirement says. It is also not specific to unlimited dishes: a dish limited to 10, order of 3 (7 left), admin sets 5, cancel -> also 8. That this order took nothing from the counter does not settle it: REQ-15 speaks of the order's portions, not of what was subtracted, and under either answer to the question below the unlimited and the limited dish end with the same number (8 in both, or 5 in both). Control: limited to 5, order of 3 -> 2, cancel -> 5. Question for the owner: when an admin sets the number of portions while orders for the dish are open, does that number include the portions of those open orders? If it does not (5 more can be sold on top of them), 8 is correct. If it does, 8 is wrong, for limited dishes too. Code that adds the portions back: src/orders.js:179-180, not 193.
- A request behind one without a Host header is carried out, but only the 400 is answered (`src/app.js:43`): Found in the last check and reproduced only by the agent that found it; the original code behaves the same. It needs a broken request and a complete one sent in one piece. Left open.

## Rejected

- Hard-coded password hash allows sign-in without an account: The built-in hash cannot sign anyone in: login() refuses whenever the number has no account, whatever the comparison says; with a match forced in the proof, and with the hash swapped in a temporary copy for one whose password is known, unknown numbers still got the 401 of a wrong password (the hash only keeps the timing equal, REQ-02).
- Category filter builds SQL from a template string: menu.js:33 interpolates only `${ids.map(() => '?').join(', ')}` — placeholders, not values — and binds the DB-derived integer ids via .all(...ids), while the category/q filters are also bound parameters, so a category containing "' OR '1'='1" is matched as a literal (exact value returns its one dish, a non-matching payload returns 0); no user-controlled value reaches the SQL text.
- Prices are converted with floating-point multiplication and lose tiyn: parseTenge rounds after multiplying (Math.round, src/money.js:11), and the error of the product is far below half a tiyn: 1.15, 4.35 and 1234567.29 are stored as 115, 435 and 123456729 over HTTP, and the same arithmetic is exact for all 1,000,000,000 amounts the format accepts (REQ-07 holds).
- Almaty time is a fixed offset, so local dates are wrong for part of the year: SPEC.md, Terms, says "Almaty time is UTC+5 all year round", which is also the real offset since March 2024 (Node's time zone data gives +05:00 for 15 January 2025, 2026 and 2027), and orders placed on 15 January get the right date on the receipt and in the report, and the right promo day at 18:30 UTC, where +5 and +6 differ; promo codes do use the wrong day from 19:00 to 24:00 UTC, but in July as in January, because src/promos.js:42 takes the UTC date, which is another root cause.
- Refresh tokens are stored with fast unsalted SHA-256: There is nothing to guess: each token is 32 random bytes (401 samples, all distinct, all 256 bits varying), and the stored hash itself is refused as a token; a slow salted hash is needed for passwords people choose, not for 256-bit random values.
- A user who is blocked while their password is being checked still gets tokens: What the claim describes happens, but it does not break REQ-03: "a blocked user loses access at once, including with tokens issued earlier". The tokens of such a sign-in open nothing from the moment of the block: GET and PATCH /me, /orders, /wallet, a top-up and the refresh are all refused. I compared it with a sign-in that ends just before the block: status, body, stored tokens, every request during the block and after an unblock are the same. So the service behaves as if the sign-in had come first, which is a permitted order for two requests that overlap. A sign-in sent after the block gets 401. An admin role taken away during the check opens nothing either. That tokens work again after an unblock holds for every token issued before a block, and the user can then sign in anyway. Whether a block should end sessions for good is a question for the owner; the specification does not say. Reading the account again after the calculation would be a harmless improvement, not the repair of a defect. repro/F-103.mjs shows this without depending on time (the calculation is held until the block has been answered): CLEAN on the current code and with such a second reading, DEFECT on two copies in which blocked users or former admins really keep access.

## Not covered

- auditor-security: Login rate-limit (REQ-02): only the sequential bundled test and code reading; not attacked with parallel/concurrent attempts or alternate phone spellings of the same number to probe the per-phone counter.
- auditor-security: REQ-28 report performance (20,000 orders within 3s) not benchmarked; reports.js runs one order_items query per order (N+1) - possible hardening, untested.
- auditor-security: Concurrent card payOrder double-charge: examined (the active-payment check and the pending INSERT run synchronously before the first await, so a card double-charge did not reproduce) - not filed; the stock race (F-014) and the late-confirmation case (F-016) are separate, confirmed.
- auditor-security: Login timing side-channel (REQ-02 equal timing for unknown phone vs wrong password): the placeholder-hash path looks constant-time but was judged from code, not measured with a timing harness.
- auditor-security: Exhaustive validator fuzzing (unicode names, deeply nested JSON within the 64 KB limit, odd phone formats) not performed; CSV formula injection confirmed handled only for the single bundled hostile-name case, not fuzzed across all report columns.
- hunter-load: Database on disk (DB_PATH): every measurement used the in-memory database, so write and sync costs are unknown
- hunter-load: Payment provider that is slow or never answers: only the built-in stand-in exists; charge and refund calls have no timeout by reading, not run
- hunter-load: Growth of webhook_events, which is never cleaned up: seen by reading, not measured, no requirement sets a limit
- hunter-load: Long-running load and many clients sending large bodies at once: not run
- hunter-load: The menu sort defect was not taken further than the 500 answer
- hunter-load: Outside the load lens, seen by reading and NOT run; for the spec and mechanics hunters: promo percent rounded per line (pricing.js:13, REQ-18); free delivery decided before discounts (pricing.js:20, REQ-19); promo day taken in UTC (promos.js:42, REQ-17); payment marked refunded after a rejected refund (payments.js:117, REQ-23); idempotency key not tied to the customer (orders.js:133, REQ-11); cursor by created_at only (orders.js:234, REQ-13); old category listing not dropped when a dish moves (menu.js:130, REQ-06); webhook identified by the unsigned X-Event-Id header (payments.js:141, REQ-22); order cancelled while a card payment is pending keeps the money (orders.js:177 and payments.js:133, REQ-23)
- hunter-mechanics: Load lens depth (scrypt cost N=16384,p=5 CPU per login; report memory for a 20k-order CSV string; concurrency throughput) belongs to the load hunter; I only measured the report wall-clock/blocking and the chunked-body memory growth.
- hunter-mechanics: File-backed DB durability, WAL checkpointing, and restart/recovery behaviour beyond the single report-timing run I did on a file DB.
- hunter-mechanics: True multi-connection SQLite write contention: all my concurrency tests used one in-process DatabaseSync connection (SQLite serializes writes), which is how the service itself runs, but I did not model multiple processes.
- hunter-mechanics: REQ-02 lockout window semantics: I ran the basic lockout (5 fails -> 429, cleared after 15 min) and a boundary-straddling case; window_start is a fixed (not sliding) 15-minute window measured from the first failure, which rate-limits to 5 per window and did not produce a clear violation, so I did not file it.
- hunter-mechanics: TLS/gateway, DEMO seeding on a non-empty DB, and SIGINT/SIGTERM shutdown paths were read but not exercised.
- hunter-spec: REQ-28 in a real spreadsheet: not opened in Excel. Unproven: with a regional setting that uses ";" as the separator, a name such as a;=1+1;b may be split into a separate formula cell, because only the start of the whole cell is checked.
- hunter-spec: Restart in the middle of a card refund: from reading, a payment left in refund_pending is never retried; not run.
- hunter-spec: REQ-02 wording: 8 simultaneous correct sign-ins for one number gave three 429 answers, because attempts are counted before the password is checked. Seen, not reported as a defect.
- hunter-spec: Data kept in a file (DB_PATH) and several processes on one database: not run, everything was tested in memory.
- hunter-spec: Load beyond the report, and a systematic security review: outside this lens.
- hunter-gaps: A database file really written by an older version: none exists in the repository
- hunter-gaps: SIGTERM/SIGINT handling in src/server.js: not possible to send on Windows; app.stop() and SIGKILL were used instead
- hunter-gaps: Two service processes on one database file
- hunter-gaps: Damaged database file, full disk, read-only folder
- hunter-gaps: A card provider over a real network
- hunter-gaps: Load and timing of sign-in
- hunter-gaps: All other requirements and modules: outside the given scope
- verifier-1: src/auth.js, src/tokens.js, src/users.js, src/menu.js, src/pricing.js, src/promos.js, src/http/body.js: read as far as my fixes touch them, not tested
- verifier-1: src/reports.js: contents of the CSV
- verifier-2: fixes given to other verifiers (orders, idempotency, refunds, paging): read, only touched in passing
- verifier-2: REQ-10 and REQ-19 on free delivery: not examined
- verifier-2: two service processes on one database file
- verifier-2: the report opened in a real spreadsheet program
- verifier-2: the service behind its gateway
- verifier-3: the wrong payment after the update of an old file is reported under F-085, not here
- verifier-3: machines with other speed or more cores for F-039
- verifier-3: a run of the service for hours
- verifier-3: two copies of the service opening one old file at the same moment
- verifier-3: a real gateway in front of the service
- verifier-3: a real card provider library
- verifier-3: parts of src/ that did not change since baseline-2, except through the old proofs and tests
- verifier-3: machines with other speed or more cores for F-039
- verifier-3: a run of the service for hours
- verifier-3: two copies of the service opening one old file at the same moment
- verifier-3: a real gateway in front of the service
- verifier-3: a real card provider library
- verifier-3: parts of src/ that did not change since baseline-2, except through the old proofs and tests
- verifier-3: sequences of three or more payments through the old code itself; they were only written into a file as rows
- verifier-3: three or more payments per order through the old code itself, only as rows in a file
- verifier-3: a stop in the middle of the update itself
- verifier-3: the old and the new version running on one file at the same time
- verifier-3: a real card provider
- verifier-4: src/auth.js, src/tokens.js, src/users.js, src/http/router.js: read, tested only for the statements in README.md
- verifier-4: src/password-queue.js, src/reports.js, src/delivery.js, src/promos.js, src/pricing.js: not reviewed
- verifier-4: a Node.js build without full ICU: simulated by replacing the language check, not run
- reproducer-8: everything else: this was met while proving F-094
- verifier-5: Networks other than loopback on Windows, and a real gateway in front of the service
- verifier-5: The 408 after Node's own request timeout of 5 minutes: not waited for
- verifier-5: README: 'waiting for minutes' was only simulated, with all times divided by 10 and while another load was running. 200 connections without addresses kept a customer waiting for up to 38 s, so the sentence is rather careful than too mild. The advice helps: 1 to 3 s when the 200 share one address and the customer has another, but 14 to 30 s when they have 200 addresses
- verifier-5: All other routes and requirements
- reproducer-8: everything else: this was met while proving F-096
- verifier-6: The rest of the source: read only as far as the changes touch it
- verifier-6: The CSV in Excel itself
- verifier-6: The README statement on CLIENT_ADDRESS_HEADER and many addresses: checked by reading password-queue.js, not measured
- verifier-6: Clients that never read their answers are kept as long as they stay connected (seen for 100 s, about 0.2 MB each); the original code does the same, not filed because no requirement covers it
- outside-prover-c: everything else in src/: not looked at in this task
- outside-prover-c: real limits together with a flood or a slow request in front: only with shortened limits
- outside-prover-c: clients behind a real gateway
