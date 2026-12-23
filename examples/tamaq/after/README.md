# Tamaq API

HTTP API for ordering food: accounts, menu, orders, payments, delivery and reports. It needs Node.js 24 and no packages. Node.js must have full language data (full ICU), as the official builds do: the menu is sorted by the Kazakh alphabet, and without that data the service does not start. The requirements are in [SPEC.md](SPEC.md).

## Run

```sh
ADMIN_PHONE=+77010000000 ADMIN_PASSWORD=choose-a-password DEMO=1 PORT=3000 node src/server.js
```

PowerShell:

```powershell
$env:ADMIN_PHONE='+77010000000'; $env:ADMIN_PASSWORD='choose-a-password'; $env:DEMO='1'; $env:PORT='3000'; node src/server.js
```

The service listens on 127.0.0.1 only.

| Variable | Meaning | Default |
| --- | --- | --- |
| `PORT` | Port, 0 picks a free one | `3000` |
| `DB_PATH` | SQLite file | in memory |
| `TOKEN_SECRET` | Key for access tokens | random at every start |
| `WEBHOOK_SECRET` | Key shared with the card provider | random at every start |
| `ADMIN_PHONE`, `ADMIN_PASSWORD` | Admin account created at the first start | none |
| `CLIENT_ADDRESS_HEADER` | Header in which the gateway passes the client's IP address, for example `X-Real-IP`; it lets the service share sign-ins fairly between clients. Set it only if the gateway writes this header itself on every request | not used |
| `DEMO` | `1` fills an empty menu with sample dishes | off |

The service checks only a few passwords at one time and lets the others wait, so that a rush of sign-ins does not block it. This has a limit: on a machine where one password calculation takes about a second, a few hundred connections that keep signing in can still keep customers waiting for minutes, because without client addresses they all look alike. Behind a gateway set `CLIENT_ADDRESS_HEADER`; it helps only if many of these connections share an address. Against many addresses limit the sign-ins in the gateway.

## Payments that accounting settles by hand

`GET /admin/payments?status=refund_failed` lists money that was taken and, as far as the service knows, has not been returned:

- The provider refused the refund or did not answer within 15 seconds, or the charge number is not known.
- The provider confirmed another amount than the payment. The entry then has a field `takenAmount` with the amount that was really taken, or `unknown` if the message did not say it clearly. Nothing was paid or credited with this money.

Compare every entry with your own records and with the card provider before you pay. After a timeout or a crash the provider may have made the refund although it is in this list. Keep a record of what is settled: the service has no mark for it. An entry leaves the list only if the provider accepts the refund late.

## Update from version 1.4.0 to 1.5.0

Before the update:

1. Check what the card provider sends as the `id` of a message. It has to be a text. Version 1.5.0 answers 400 to a number, which 1.4.0 accepted together with an `X-Event-Id` header, and such payments would stay unconfirmed.
2. Stop the old service and copy the database file, together with its `-wal` and `-shm` files if there are any. The first start converts the file. To go back to version 1.4.0, use the copy: with a converted file it refuses orders that have an `Idempotency-Key`, and what it does to payments there is not converted again.

After the first start:

1. Review who has rights and discounts. In version 1.4.0 anybody could use the admin section, and customers could set their own discount. The holes are closed, but what was done through them is still in the database. Run this query and check every row:

   ```sql
   SELECT id, phone, name, role, blocked, discount_percent FROM users WHERE role <> 'customer' OR discount_percent <> 0;
   ```

   Correct a wrong row with `PATCH /admin/users/:id`; it takes effect at once. Look over the dishes, prices and promo codes too.
2. Settle the old payments. The conversion moves no money, it puts these payments into the list described above:
   - charges that were kept although the order was cancelled;
   - second charges for an order that was already paid;
   - refunds that were interrupted, or were requested without a charge number and recorded as made.

   Version 1.4.0 never filled this list, so at first every entry comes from the conversion. It may have been returned by hand already. Wallet payments can be among them; the service cannot return those by itself either.
3. Look for what the conversion cannot recognise:
   - A refund that has a charge number but was refused is recorded as `refunded`. Search the old logs for `refund was not accepted`, each such line names the payment.
   - A charge that was confirmed with another amount is recorded as `failed`, like a declined card. Only the statement of the provider shows it.

What clients notice:

- Access tokens from before the update stop working, refresh tokens go on. An app that renews its token by itself needs nothing, other users sign in again.
- `POST /auth/login` and `POST /auth/register` can answer 503 with a `Retry-After` header when too many people sign in at once. The client should try again after that time.

## Test

```sh
node --test
```

## Endpoints

| Method and path | Who | Body or query |
| --- | --- | --- |
| `GET /health` | anyone | |
| `POST /auth/register` | anyone | `phone`, `name`, `password` |
| `POST /auth/login` | anyone | `phone`, `password` |
| `POST /auth/refresh` | anyone | `refreshToken` |
| `GET /me`, `PATCH /me` | user | `name`, `defaultAddress` |
| `GET /menu` | anyone | `category`, `q`, `sort` (`price`, `name:desc`) |
| `POST /orders` | user | `items: [{dishId, quantity, modifierIds}]`, `address`, `district`, `promoCode`; header `Idempotency-Key` |
| `GET /orders` | user | `limit`, `cursor` |
| `GET /orders/:id`, `GET /orders/:id/receipt` | user | |
| `POST /orders/:id/pay` | user | `method` (`card`, `wallet`), `cardToken` |
| `POST /orders/:id/cancel`, `POST /orders/:id/share` | user | |
| `GET /track/:token` | anyone | |
| `GET /wallet`, `POST /wallet/topups` | user | `amount` in tenge, `cardToken` |
| `POST /webhooks/payments` | card provider | signed message |
| `GET /courier/orders/waiting` | courier | `limit`, `cursor` (100 per page by default and at most) |
| `GET /courier/orders` | courier | |
| `POST /courier/orders/:id/accept` | courier | |
| `PATCH /courier/orders/:id` | courier | `status` (`delivering`, `delivered`) |
| `GET /admin/dishes` | admin | |
| `POST /admin/dishes` | admin | `name`, `category`, `price`, `stock`, `modifiers` |
| `PATCH /admin/dishes/:id` | admin | `name`, `category`, `price`, `stock`, `active` |
| `POST /admin/promos` | admin | `code`, `kind` (`percent`, `fixed`), `value`, `validFrom`, `validTo`, `minSubtotal`, `maxUses` |
| `GET /admin/users`, `PATCH /admin/users/:id` | admin | `phone`; `role`, `blocked`, `discountPercent` |
| `GET /admin/orders`, `GET /admin/orders/:id`, `PATCH /admin/orders/:id` | admin | `limit`, `cursor`; `status` (`cooking`, `ready`, `cancelled`) |
| `GET /admin/payments` | admin | `status`, `page` (100 per page) |
| `GET /admin/reports/orders.csv` | admin | `from` (today by default), `to` (the same day as `from` by default), as `YYYY-MM-DD` |

Send the access token as `Authorization: Bearer <token>`.

If more orders are waiting than fit on the page, the answer has a `nextCursor`; send it as `cursor` to get the next page.

The CSV file starts with a UTF-8 mark. A script that reads it has to skip the mark, for example with the encoding `utf-8-sig` in Python.

## Cards for local use

The built-in card provider understands these tokens:

| Token | Result |
| --- | --- |
| `tok_ok` | the payment succeeds |
| `tok_declined` | the payment is declined |
| `tok_no_refund` | the payment succeeds, a later refund is not accepted |
