// F-010: the orders report has no byte order mark, so Excel on Windows reads it in the local code page and Cyrillic text is
// unreadable (REQ-28: the file opens in a spreadsheet). The reading rule below was checked against Excel 2016 (code page 1251).
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const CUSTOMER = 'Әйгерім Қасымова';
const DISH = 'Бешбармақ';
const finish = (code, line) => { console.log(line); process.exitCode = code; };
const watchdog = setTimeout(() => { console.log('BROKEN: no result in 28 s'); process.exit(2); }, 28_000);

/** How Excel on a Russian or Kazakh Windows reads a text file: by its mark, otherwise in code page 1251. */
function asSpreadsheet(bytes) {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder('utf-8').decode(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  return new TextDecoder('windows-1251').decode(bytes);
}

let app;
try {
  const { createApp } = await import(pathToFileURL(join(process.env.SAPA_APP, 'src', 'app.js')).href);
  app = createApp({
    dbPath: ':memory:', tokenSecret: 'proof-token', webhookSecret: 'proof-hook', passwordCost: { N: 1024, r: 8, p: 1 },
    adminPhone: '+77010000000', adminPassword: 'kitchen-door-42', log: () => {},
  });
  const { port } = await app.start(0);
  const must = async (status, method, path, token, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
    if (response.status !== status) throw new Error(`${method} ${path}: ${response.status} instead of ${status}`);
    return Buffer.from(await response.arrayBuffer());
  };
  const json = async (...request) => JSON.parse(await must(...request));

  const admin = (await json(200, 'POST', '/auth/login', null, { phone: '+77010000000', password: 'kitchen-door-42' })).accessToken;
  const customer = (await json(201, 'POST', '/auth/register', null,
    { phone: '+77020000001', name: CUSTOMER, password: 'correct-horse' })).accessToken;
  const dish = await json(201, 'POST', '/admin/dishes', admin, { name: DISH, category: 'mains', price: 5000 });
  await must(201, 'POST', '/orders', customer, { items: [{ dishId: dish.id, quantity: 1 }], address: 'Абай 10', district: 'almaly' });

  const bytes = await must(200, 'GET', '/admin/reports/orders.csv', admin);
  const isUtf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
  const really = new TextDecoder(isUtf16 ? 'utf-16le' : 'utf-8').decode(bytes);
  if (!really.startsWith('order') || !really.includes(CUSTOMER) || !really.includes(DISH)) {
    throw new Error(`control: the order is not in the report: ${really.slice(0, 200)}`);
  }
  const shown = asSpreadsheet(bytes);
  if (shown.includes(CUSTOMER) && shown.includes(DISH)) finish(0, `CLEAN: the file is marked as Unicode, a spreadsheet shows ${CUSTOMER}, ${DISH}`);
  else {
    finish(10, `DEFECT: the file starts with ${bytes.subarray(0, 6).toString('hex')} and no mark, a spreadsheet reading the local code page `
      + `shows "${shown.split('\r\n')[1].split(',')[2]}" instead of "${CUSTOMER}"`);
  }
} catch (err) {
  finish(2, `BROKEN: ${err.stack}`);
} finally {
  await app?.stop().catch(() => {});
  clearTimeout(watchdog);
}
