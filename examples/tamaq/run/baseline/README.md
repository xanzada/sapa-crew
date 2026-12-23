# Tamaq API

HTTP API for ordering food: accounts, menu, orders, payments, delivery and reports. It needs Node.js 24 and no packages. The requirements are in [SPEC.md](SPEC.md).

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
| `DEMO` | `1` fills an empty menu with sample dishes | off |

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
| `GET /courier/orders/waiting`, `GET /courier/orders` | courier | |
| `POST /courier/orders/:id/accept` | courier | |
| `PATCH /courier/orders/:id` | courier | `status` (`delivering`, `delivered`) |
| `GET /admin/dishes`, `POST /admin/dishes`, `PATCH /admin/dishes/:id` | admin | `name`, `category`, `price`, `stock`, `active`, `modifiers` |
| `POST /admin/promos` | admin | `code`, `kind` (`percent`, `fixed`), `value`, `validFrom`, `validTo`, `minSubtotal`, `maxUses` |
| `GET /admin/users`, `PATCH /admin/users/:id` | admin | `phone`; `role`, `blocked`, `discountPercent` |
| `GET /admin/orders`, `GET /admin/orders/:id`, `PATCH /admin/orders/:id` | admin | `limit`, `cursor`; `status` (`cooking`, `ready`, `cancelled`) |
| `GET /admin/payments` | admin | `status`, `page` (100 per page) |
| `GET /admin/reports/orders.csv` | admin | `from`, `to` (`YYYY-MM-DD`), today by default |

Send the access token as `Authorization: Bearer <token>`.

## Cards for local use

The built-in card provider understands these tokens:

| Token | Result |
| --- | --- |
| `tok_ok` | the payment succeeds |
| `tok_declined` | the payment is declined |
| `tok_no_refund` | the payment succeeds, a later refund is not accepted |
