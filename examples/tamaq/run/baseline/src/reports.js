import { badRequest } from './http/errors.js';
import { formatTenge } from './money.js';
import { almatyDate, almatyDateTime, almatyDayStart, isDate } from './time.js';

const DAY = 24 * 60 * 60;
const MAX_DAYS = 92;

function csvCell(value) {
  let cell = String(value);
  if (/^[=+\-@\t\r]/.test(cell)) cell = `'${cell}`;
  return /[",;\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
}

const csvRow = (cells) => `${cells.map(csvCell).join(',')}\r\n`;

function readPeriod(app, query) {
  const from = query.get('from') ?? almatyDate(app.clock());
  const to = query.get('to') ?? from;
  if (!isDate(from) || !isDate(to)) throw badRequest('from and to must be dates (YYYY-MM-DD)');
  const start = almatyDayStart(from);
  const end = almatyDayStart(to) + DAY;
  if (end <= start || end - start > MAX_DAYS * DAY) throw badRequest(`The period must be 1 to ${MAX_DAYS} days long`);
  return { from, to, start, end };
}

export function ordersReport(app, query) {
  const { from, to, start, end } = readPeriod(app, query);
  const orders = app.db
    .prepare(`SELECT o.*, u.name AS customer FROM orders o JOIN users u ON u.id = o.customer_id
              WHERE o.created_at >= ? AND o.created_at < ? ORDER BY o.created_at, o.id`)
    .all(start, end);
  const findItems = app.db.prepare('SELECT name, quantity FROM order_items WHERE order_id = ? ORDER BY id');

  const rows = [csvRow(['order', 'created', 'customer', 'status', 'items', 'discount', 'delivery', 'total'])];
  for (const order of orders) {
    const items = findItems.all(order.id).map((item) => `${item.name} x${item.quantity}`);
    rows.push(csvRow([
      order.id,
      almatyDateTime(order.created_at * 1000),
      order.customer,
      order.status,
      items.join('; '),
      formatTenge(order.promo_discount + order.personal_discount),
      formatTenge(order.delivery_fee),
      formatTenge(order.total),
    ]));
  }
  return { filename: `orders_${from}_${to}.csv`, content: rows.join('') };
}
