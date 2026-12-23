# Tamaq: requirements for the ordering service

Version 1.4. Audience: development, QA, operations.

## Terms

- **Money** is kept in whole tiyn. 1 tenge = 100 tiyn. The API returns amounts in tiyn; people type amounts in tenge.
- **Almaty time** is UTC+5 all year round. Every business date in this document is a date in Almaty time.
- **Customer**, **courier**, **admin** are the three account roles.
- **Card provider** is the external company that charges cards. In this repository a local stand-in plays its part.
- TLS and the public address are handled by a gateway in front of the service and are outside this document.

## Accounts

**REQ-01. Registration.** A person registers with a phone number, a name (up to 80 characters) and a password (8 to 128 characters). `8 (702) 111-22-33` and `+77021112233` are the same number. One number has one account; a second registration is answered with 409. A new account is always a customer.

**REQ-02. Sign-in.** A successful sign-in returns an access token, valid for 30 minutes, and a refresh token, valid for 30 days and usable once. The answer for a wrong password and for a number without an account is the same, including the time it takes. After 5 failed attempts for one number within 15 minutes, further attempts are answered with 429 until the 15 minutes are over.

**REQ-03. Roles.** The admin section (`/admin/...`) is open to admins only, the courier section (`/courier/...`) to couriers only. An admin can block an account; a blocked user loses access at once, including with tokens issued earlier.

**REQ-04. Profile.** Users edit their own name and default address. The role, the blocked flag and the personal discount (0 to 50 percent) are set by an admin only.

## Menu

**REQ-05. Browsing.** The menu is public. It lists active dishes and can be narrowed by category, searched by a part of the name, and sorted by price or name in ascending or descending order. Other sort orders are answered with 400.

**REQ-06. Freshness.** A change made by an admin is visible in the very next menu response, whichever listing it is.

**REQ-07. Prices.** Admins type prices in tenge with at most two decimals; the stored amount is exactly the typed one. A dish can have modifiers with an extra price. Modifiers are given when the dish is created.

**REQ-08. Portions.** A dish may have a limited number of portions. The restaurant never sells more portions than it has. An order for more than what is left is answered with 409. The menu does not show how many portions are left.

## Orders

**REQ-09. Contents.** An order has 1 to 50 lines; a line is 1 to 20 portions of a dish, with each modifier used at most once. An order needs a delivery address and a district. Dishes and modifiers together must cost at least 2000 tenge before discounts. Prices are fixed at the moment the order is placed.

**REQ-10. Delivery fee.** The fee depends on the district: Almaly 700, Bostandyk 800, Medeu 900, Auezov 1000, Alatau 1200 tenge. Delivery is free when dishes and modifiers cost 8000 tenge or more before discounts.

**REQ-11. Repeated requests.** A client may send an `Idempotency-Key` header with a new order. When the same customer repeats the key within 24 hours, no second order is created and the answer contains the order created the first time.

**REQ-12. Privacy of orders.** A customer works only with their own orders. Someone else's order is answered with 404, as if it did not exist. This holds for everything that belongs to an order.

**REQ-13. Order lists.** Lists of orders go from the newest to the oldest, 20 per page by default and 50 at most. Following `nextCursor` from page to page shows every order exactly once. The customer's list and the admin's list work the same way.

**REQ-14. Statuses.** An order goes through `awaiting_payment`, `paid`, `cooking`, `ready`, `delivering`, `delivered`. No status can be skipped and there is no way back. `cancelled` is final.

**REQ-15. Cancellation.** The customer can cancel an order that is `awaiting_payment` or `paid`. Once the kitchen has started, only an admin can cancel, and only until the courier has taken the food away. A cancellation puts the portions back on sale and gives the promo code back to the customer.

**REQ-16. Unpaid orders.** An order that has not been paid within 30 minutes is cancelled by the service. The check runs once a minute.

## Discounts

**REQ-17. Promo codes.** A promo code gives a percentage or a fixed amount off. Letter case does not matter. A code works from the first to the last day of its period, both included. It may require a minimum order amount and may have a limit on the total number of uses. A customer can use a code once.

**REQ-18. Calculation.** The percentage promo discount is calculated once, from the total of dishes and modifiers, and rounded down to a whole tenge. A fixed discount is never larger than that total. The personal discount is then calculated from what is left, by the same rounding rule.

**REQ-19. Promo codes and delivery.** A promo code lowers the order amount for every purpose. In particular, delivery is free only if the amount after the discounts is still 8000 tenge or more.

## Payments

**REQ-20. Paying.** An order is paid in full by card or from the wallet. While one payment is in progress, another one cannot be started. The service receives card tokens only, never card numbers. A card payment counts only after the card provider has confirmed exactly the amount of the payment.

**REQ-21. Provider messages.** The card provider reports results to `POST /webhooks/payments`. The `X-Tamaq-Signature` header has the form `t=<unix seconds>,v1=<hex>`, where the second part is HMAC-SHA256 of `<t>.<body>` with the shared secret. A message with a wrong signature or older than 5 minutes is answered with 401.

**REQ-22. Repeated messages.** The provider may deliver a message more than once. A message is identified by the `id` in its body and takes effect exactly once. Repeated messages and messages of unknown types are answered with 200. The provider also copies the id to the `X-Event-Id` header for its own delivery logs.

**REQ-23. Refunds.** When a paid order is cancelled, the full amount goes back to where it came from. If the card provider does not accept the refund, the order stays cancelled and the payment gets the status `refund_failed`; accounting works through these payments by hand from `GET /admin/payments?status=refund_failed`.

**REQ-24. Wallet.** A customer tops up the wallet by card with 100 to 500,000 tenge at a time. The balance is never negative.

## Delivery

**REQ-25. Couriers.** Couriers see the orders that are ready and have no courier yet: number, district and total only. An order is taken by one courier. That courier then sees the customer's name, phone and address and moves the order to `delivering` and `delivered`.

**REQ-26. Tracking link.** A customer can create a link to follow their order and send it to anyone. Whoever has the link sees the order number, the status, the first name of the courier and the time of the last change. The link gives access to nothing else and works for 24 hours.

## Reports

**REQ-27. Orders report.** An admin downloads a CSV file with the orders of the chosen days, from the first to the last day inclusive, 92 days at most.

**REQ-28. Report quality.** The file opens in a spreadsheet without running anything that a user typed into the service. A report with 20,000 orders is ready within 3 seconds.

## General

**REQ-29. Request size.** The service does not accept request bodies larger than 64 KB and does not keep them in memory. Such requests are answered with 413.

**REQ-30. Errors.** Errors are returned as `{"error": {"code", "message"}}`. Internal details never appear in answers.
