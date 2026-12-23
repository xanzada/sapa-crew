import { badRequest, notFound } from './http/errors.js';
import { boolean, integer, oneOf, text } from './validate.js';

export const ROLES = ['customer', 'courier', 'admin'];

const EDITABLE = new Map([
  ['name', { column: 'name', read: (v) => text(v, 'name', { max: 80 }) }],
  ['defaultAddress', { column: 'default_address', read: (v) => text(v, 'defaultAddress', { max: 200 }) }],
  ['role', { column: 'role', read: (v) => oneOf(v, 'role', ROLES) }],
  ['blocked', { column: 'blocked', read: (v) => boolean(v, 'blocked') }],
  ['discountPercent', { column: 'discount_percent', read: (v) => integer(v, 'discountPercent', { min: 0, max: 50 }) }],
]);

export const findUser = (app, id) => app.db.prepare('SELECT * FROM users WHERE id = ?').get(id);

export const findUserByPhone = (app, phone) =>
  app.db.prepare('SELECT * FROM users WHERE phone = ?').get(phone);

export const userView = (user) => ({
  id: user.id,
  phone: user.phone,
  name: user.name,
  role: user.role,
  blocked: user.blocked === 1,
  discountPercent: user.discount_percent,
  defaultAddress: user.default_address,
});

export function updateUser(app, id, changes) {
  const names = Object.keys(changes);
  if (names.length === 0) throw badRequest('Nothing to change');

  const columns = [];
  const values = [];
  for (const name of names) {
    const field = EDITABLE.get(name);
    if (!field) throw badRequest('Unknown field in request');
    columns.push(`${field.column} = ?`);
    values.push(field.read(changes[name]));
  }
  const result = app.db.prepare(`UPDATE users SET ${columns.join(', ')} WHERE id = ?`).run(...values, id);
  if (result.changes === 0) throw notFound();
  return userView(findUser(app, id));
}

export function updateProfile(app, user, body) {
  const { role, blocked, ...profile } = body;
  return updateUser(app, user.id, profile);
}
