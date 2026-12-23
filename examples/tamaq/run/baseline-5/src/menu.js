import { tx } from './db.js';
import { badRequest, notFound } from './http/errors.js';
import { parseTenge } from './money.js';
import { boolean, integer, text } from './validate.js';

const WHOLE_MENU = 'all';
const MAX_STOCK = 100_000;

// The Kazakh alphabet holds all Russian letters in their usual order. The language is named here, so that
// the order does not depend on the settings of the machine. A Node build without Kazakh language data would
// silently sort by other rules.
if (Intl.Collator.supportedLocalesOf('kk').length === 0) {
  throw new Error('This build of Node.js has no Kazakh language data: use one with full ICU');
}
const { compare: compareNames } = new Intl.Collator('kk');

const SORT_FIELDS = new Map([
  ['price', (a, b) => a.price - b.price],
  ['name', (a, b) => compareNames(a.name, b.name)],
]);

const SORT_DIRECTIONS = new Map([
  ['asc', 1],
  ['desc', -1],
]);

const listingKey = (category, order) => `${order?.key ?? 'id'} ${category ? `category:${category}` : WHOLE_MENU}`;

/** Drops every cached listing: a change can take a dish out of one listing and put it into another. */
const forgetListings = (app) => app.menuCache.clear();

/** Reads `field` or `field:direction`: how to compare two dishes, and one key for all spellings of it. */
function readSort(sort) {
  if (!sort) return null;
  const [field, direction = 'asc', ...rest] = sort.split(':');
  const compare = SORT_FIELDS.get(field);
  const sign = SORT_DIRECTIONS.get(direction.toLowerCase());
  if (!compare || !sign || rest.length > 0) throw badRequest('Unknown sort order');
  return { key: `${field}:${sign}`, compare: (a, b) => sign * compare(a, b) };
}

function withModifiers(app, dishes) {
  const ids = dishes.map((dish) => dish.id);
  const rows = app.db
    .prepare(`SELECT id, dish_id, name, price FROM modifiers WHERE dish_id IN (${ids.map(() => '?').join(', ')}) ORDER BY id`)
    .all(...ids);
  const byDish = Map.groupBy(rows, (row) => row.dish_id);
  return dishes.map((dish) => ({
    id: dish.id,
    name: dish.name,
    category: dish.category,
    price: dish.price,
    modifiers: (byDish.get(dish.id) ?? []).map(({ id, name, price }) => ({ id, name, price })),
  }));
}

function selectDishes(app, { category, search, order }) {
  const where = ['d.active = 1'];
  const values = [];
  if (category) {
    where.push('d.category = ?');
    values.push(category);
  }
  if (search) {
    where.push('instr(fold(d.name), fold(?)) > 0');
    values.push(search);
  }
  const rows = app.db
    .prepare(`SELECT d.* FROM dishes d WHERE ${where.join(' AND ')} ORDER BY d.id`)
    .all(...values);
  if (order) rows.sort(order.compare); // equal dishes stay in the order of their ids
  return withModifiers(app, rows);
}

export function listMenu(app, { category, search, sort }) {
  if (search && search.length > 50) throw badRequest('q is too long');
  const order = readSort(sort);
  if (search) return selectDishes(app, { category, search, order });

  const key = listingKey(category, order);
  if (app.menuCache.has(key)) return app.menuCache.get(key);
  const dishes = selectDishes(app, { category, order });
  if (dishes.length > 0) app.menuCache.set(key, dishes);
  return dishes;
}

const adminView = (app, row) => ({
  ...withModifiers(app, [row])[0],
  stock: row.stock,
  active: row.active === 1,
});

export const listDishes = (app) =>
  app.db.prepare('SELECT * FROM dishes ORDER BY id').all().map((row) => adminView(app, row));

const findDish = (app, id) => app.db.prepare('SELECT * FROM dishes WHERE id = ?').get(id);

const readName = (value) => text(value, 'name', { max: 80 });
const readCategory = (value) => text(value, 'category', { max: 40 });
const readStock = (value) => (value === null ? null : integer(value, 'stock', { min: 0, max: MAX_STOCK }));

function readPrice(value) {
  const price = parseTenge(value, 'price');
  if (price === 0) throw badRequest('price must be above zero');
  return price;
}

export function createDish(app, body) {
  const dish = {
    name: readName(body.name),
    category: readCategory(body.category),
    price: readPrice(body.price),
    stock: readStock(body.stock ?? null),
  };
  const modifiers = body.modifiers ?? [];
  if (!Array.isArray(modifiers) || modifiers.length > 20) throw badRequest('modifiers must be a list of up to 20');
  const extras = modifiers.map((m) => ({ name: readName(m?.name), price: parseTenge(m?.price, 'modifier price') }));

  const id = tx(app.db, () => {
    const { lastInsertRowid } = app.db
      .prepare('INSERT INTO dishes (name, category, price, stock) VALUES (?, ?, ?, ?)')
      .run(dish.name, dish.category, dish.price, dish.stock);
    const insert = app.db.prepare('INSERT INTO modifiers (dish_id, name, price) VALUES (?, ?, ?)');
    for (const extra of extras) insert.run(lastInsertRowid, extra.name, extra.price);
    return lastInsertRowid;
  });
  forgetListings(app);
  return adminView(app, findDish(app, id));
}

export function updateDish(app, id, body) {
  const before = findDish(app, id);
  if (!before) throw notFound('No such dish');
  const next = {
    name: body.name === undefined ? before.name : readName(body.name),
    category: body.category === undefined ? before.category : readCategory(body.category),
    price: body.price === undefined ? before.price : readPrice(body.price),
    stock: body.stock === undefined ? before.stock : readStock(body.stock),
    active: body.active === undefined ? before.active : boolean(body.active, 'active'),
  };
  app.db
    .prepare('UPDATE dishes SET name = ?, category = ?, price = ?, stock = ?, active = ? WHERE id = ?')
    .run(next.name, next.category, next.price, next.stock, next.active, id);
  forgetListings(app);
  return adminView(app, findDish(app, id));
}

export function seedMenu(app) {
  if (findDish(app, 1)) return;
  const dishes = [
    { name: 'Beshbarmak', category: 'mains', price: 3200, modifiers: [{ name: 'Extra broth', price: 250 }] },
    { name: 'Lagman', category: 'mains', price: 2100, modifiers: [{ name: 'Spicy', price: 0 }, { name: 'Double beef', price: 900 }] },
    { name: 'Shorpa', category: 'soups', price: 1600 },
    { name: 'Achichuk', category: 'salads', price: 990 },
    { name: 'Samsa', category: 'bakery', price: 550, stock: 60 },
    { name: 'Tea with milk', category: 'drinks', price: 450 },
  ];
  for (const dish of dishes) createDish(app, dish);
}
