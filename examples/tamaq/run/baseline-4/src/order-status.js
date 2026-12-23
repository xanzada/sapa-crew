import { conflict } from './http/errors.js';

const NEXT = {
  awaiting_payment: ['paid', 'cancelled'],
  paid: ['cooking', 'cancelled'],
  cooking: ['ready', 'cancelled'],
  ready: ['delivering', 'cancelled'],
  delivering: ['delivered'],
  delivered: [],
  cancelled: [],
};

export function changeStatus(app, order, status) {
  if (!NEXT[order.status].includes(status)) {
    throw conflict('wrong_status', `An order that is ${order.status} cannot become ${status}`);
  }
  const { changes } = app.db
    .prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
    .run(status, app.now(), order.id, order.status);
  if (changes === 0) throw conflict('wrong_status', 'The order has just changed, reload it');
}
