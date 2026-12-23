// F-067: a customer name with a semicolon starts a formula cell when the orders report is split at semicolons.
import { need, prove } from './helper-r4.mjs';

const COLUMNS = ['order', 'created', 'customer', 'status', 'items', 'discount', 'delivery', 'total'];
const FORMULA = /^[=+\-@\t\r]/;

/** Splits CSV as spreadsheets do: a quote is special only as the first character of a cell. */
function readCsv(text, separator) {
  const rows = [[]];
  let i = 0;
  while (i < text.length) {
    let cell = '';
    if (text[i] === '"') {
      i += 1;
      while (i < text.length) {
        if (text[i] !== '"') cell += text[i++];
        else if (text[i + 1] === '"') { cell += '"'; i += 2; }
        else { i += 1; break; }
      }
    }
    while (i < text.length && text[i] !== separator && text[i] !== '\r' && text[i] !== '\n') cell += text[i++];
    rows.at(-1).push(cell);
    if (text[i] === separator) {
      i += 1;
      if (i === text.length || text[i] === '\r' || text[i] === '\n') rows.at(-1).push('');
    }
    if (text[i] === '\r' && text[i + 1] === '\n') i += 1;
    if (text[i] === '\r' || text[i] === '\n') { i += 1; if (i < text.length) rows.push([]); }
  }
  return rows;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const lettersOf = (value) => value.replace(/[^a-z0-9]/gi, '');
const almatyDate = (offsetDays) => new Date(Date.now() + (5 + 24 * offsetDays) * 3600_000).toISOString().slice(0, 10);

await prove(async ({ call, signUp, admin }) => {
  need(same(readCsv('1,"a;b";"c;d"\r\n', ';'), [['1,"a', 'b"', 'c;d']]), 'the semicolon reader is wrong');
  need(same(readCsv('1,"a;""b"\r\n2,c\r\n', ','), [['1', 'a;"b'], ['2', 'c']]), 'the comma reader is wrong');

  const dish = (await call('POST', '/admin/dishes', {
    token: admin, body: { name: 'Lagman', category: 'mains', price: 2100 }, expect: 201,
  })).body;
  const order = async (name) => {
    const token = await signUp(name);
    const { body } = await call('POST', '/orders', {
      token, body: { items: [{ dishId: dish.id, quantity: 1 }], address: 'Abay Ave 10', district: 'almaly' }, expect: 201,
    });
    return { name, id: String(body.id) };
  };
  const report = async () => {
    const { body } = await call('GET', `/admin/reports/orders.csv?from=${almatyDate(-1)}&to=${almatyDate(1)}`, { token: admin, expect: 200 });
    return body.replace(/^\uFEFF/, '').replace(/^sep=.\r?\n/i, '');
  };
  /** Reads the report with its own separator and checks that every order is there with its 8 columns. */
  const checkContent = (text, orders) => {
    const rows = [',', ';', '\t'].map((mark) => readCsv(text, mark)).find((candidate) => same(candidate[0], COLUMNS));
    need(rows, 'the report does not have its 8 columns');
    return orders.map(({ id, name }) => {
      const row = rows.find((cells) => cells[0] === id);
      need(row?.length === 8, `order ${id} is not one row of 8 cells`);
      need(lettersOf(row[2]) === lettersOf(name), `order ${id} lost its customer name: ${row[2]}`);
      need(row[3] === 'awaiting_payment' && row[4] === 'Lagman x1' && row[7] === '2800.00', `order ${id} has wrong data: ${row}`);
      return row;
    });
  };
  /** Cells that begin a formula, whichever separator the reader uses; a "sep=" line is a hint that not every import obeys. */
  const formulaCells = (text, orders) => [',', ';', '\t'].flatMap((mark) => readCsv(text, mark).flatMap((row) => {
    const id = /^\d+/.exec(row[0])?.[0];
    const name = orders.find((entry) => entry.id === id)?.name ?? `(row "${row[0]}")`;
    return row.filter((cell) => FORMULA.test(cell)).map((cell) => ({ mark, cell, name }));
  }));

  // Control: ordinary names, one of them with a semicolon, and a name that is a formula by itself.
  const controls = await Promise.all(['Aruzhan Saparova', 'Omarova; Saule', '=1+1'].map(order));
  const before = await report();
  const controlRows = checkContent(before, controls);
  need(!FORMULA.test(controlRows[2][2]), 'control: even a name that starts with = is not protected');
  need(formulaCells(before, controls).length === 0, 'control: a report without the attack already has formula cells');

  // The claim's name, the other characters that start a formula, a quote before the formula, and a comma instead of the semicolon.
  const attacks = await Promise.all(['a;=1+1;b', 'a;+1+1;b', 'a;-1+1;b', 'a;@SUM(1);b', 'a;"=1+1;b', 'a,=1+1,b'].map(order));
  const after = await report();
  checkContent(after, [...controls, ...attacks]);
  const found = formulaCells(after, [...controls, ...attacks]);
  return found.length > 0
    ? { defect: true, seen: `the report has cells that begin with a formula character: ${found.map(({ name, mark, cell }) => `customer name ${name} read with ${JSON.stringify(mark)} gives the cell ${cell}`).join('; ')}` }
    : { defect: false, seen: 'all 9 orders are in the report with 8 columns and readable names, and no cell begins with a formula character with a comma, semicolon or tab as separator' };
});
