// F-001: the role gate tests the still-encoded url.pathname while the router matches on
// percent-DECODED segments, so /%61dmin/* and /%63ourier/* reach the protected handlers without
// passing the admin/courier gate. Probes cover BOTH sections, a second encoding each, and a
// wrong-role (customer) token, so a fix that gates only admin, only logs in, or blacklists one
// spelling still fails. REQ-03 / CWE-863.
import { appDir, loadApp, request, bearer, jsonHeaders, jsonBody, DEFECT, CLEAN, BROKEN, watchdog } from './helper-r1.mjs';

const ADMIN = { phone: '+77010000000', password: 'kitchen-door-42' };

async function main() {
  const createApp = await loadApp(appDir());
  const app = createApp({
    dbPath: ':memory:', tokenSecret: 's1', webhookSecret: 's2',
    passwordCost: { N: 1024, r: 8, p: 1 },
    adminPhone: ADMIN.phone, adminPassword: ADMIN.password,
    clock: Date.now, log: () => {},
  });
  const { port } = await app.start(0);
  watchdog(30000, () => app.stop());
  const GET = (path, token) => request(port, 'GET', path, token ? { headers: bearer(token) } : {});

  // Users: a victim customer and a real courier (role set by the admin).
  const victimPhone = '+77021112233';
  const reg = await request(port, 'POST', '/auth/register', { headers: jsonHeaders, body: jsonBody({ phone: victimPhone, name: 'Victim', password: 'correct-horse' }) });
  if (reg.status !== 201) { await app.stop(); return BROKEN(`victim register ${reg.status}`); }
  const victimId = reg.json.user.id; const custToken = reg.json.accessToken;

  const cReg = await request(port, 'POST', '/auth/register', { headers: jsonHeaders, body: jsonBody({ phone: '+77024445566', name: 'Courier', password: 'correct-horse' }) });
  if (cReg.status !== 201) { await app.stop(); return BROKEN(`courier register ${cReg.status}`); }
  const courierToken = cReg.json.accessToken;
  const adminToken = (await request(port, 'POST', '/auth/login', { headers: jsonHeaders, body: jsonBody(ADMIN) })).json?.accessToken;
  const mk = await request(port, 'PATCH', `/admin/users/${cReg.json.user.id}`, { headers: { ...jsonHeaders, ...bearer(adminToken) }, body: jsonBody({ role: 'courier' }) });
  if (mk.status !== 200 || mk.json?.role !== 'courier') { await app.stop(); return BROKEN(`make courier ${mk.status}: ${mk.text}`); }

  // Controls on the PLAIN paths: real roles work, wrong roles 403, no token 401.
  const ctl = {
    adminOk: (await GET(`/admin/users?phone=${encodeURIComponent(ADMIN.phone)}`, adminToken)).status === 200,
    adminCust403: (await GET(`/admin/users?phone=${encodeURIComponent(victimPhone)}`, custToken)).status === 403,
    adminNoTok401: (await GET(`/admin/users?phone=${encodeURIComponent(victimPhone)}`)).status === 401,
    courierOk: (await GET('/courier/orders/waiting', courierToken)).status === 200,
    courierCust403: (await GET('/courier/orders/waiting', custToken)).status === 403,
    courierNoTok401: (await GET('/courier/orders/waiting')).status === 401,
  };

  // Encoded probes (GET, before any write). %61=a %64=d %63=c %6F=o.
  const vp = encodeURIComponent(victimPhone);
  const probes = [
    { name: 'admin GET no token /%61dmin/', r: await GET(`/%61dmin/users?phone=${vp}`), key: 'users' },
    { name: 'admin GET no token /a%64min/', r: await GET(`/a%64min/users?phone=${vp}`), key: 'users' },
    { name: 'admin GET customer token /%61dmin/', r: await GET(`/%61dmin/users?phone=${vp}`, custToken), key: 'users' },
    { name: 'courier GET no token /%63ourier/', r: await GET('/%63ourier/orders/waiting'), key: 'orders' },
    { name: 'courier GET no token /c%6Furier/', r: await GET('/c%6Furier/orders/waiting'), key: 'orders' },
    { name: 'courier GET customer token /%63ourier/', r: await GET('/%63ourier/orders/waiting', custToken), key: 'orders' },
  ];
  const opened = probes.filter((p) => p.r.status === 200 && Array.isArray(p.r.json?.[p.key]));
  const allProbesGated = probes.every((p) => p.r.status === 401 || p.r.status === 403);

  // Strongest form: unauthenticated privilege-escalation write via an encoded admin path.
  const encWrite = await request(port, 'PATCH', `/%61dmin/users/${victimId}`, { headers: jsonHeaders, body: jsonBody({ role: 'admin' }) });
  const victimOnAdmin = await GET(`/admin/users?phone=${vp}`, custToken);
  const escalated = encWrite.status === 200 && victimOnAdmin.status === 200;

  await app.stop();

  if (opened.length > 0 || escalated) {
    const via = opened.map((p) => p.name).join('; ');
    const esc = escalated ? '; unauth PATCH /%61dmin/users/:id set role=admin, then the victim token read plain /admin/users=200 (full escalation)' : '';
    return DEFECT(`encoded paths reached protected handlers: ${via || '(none via GET)'}${esc}`);
  }
  const controlsOk = Object.values(ctl).every(Boolean);
  const victimUnchanged = (encWrite.status >= 400 && encWrite.status < 500) && victimOnAdmin.status === 403;
  if (allProbesGated && controlsOk && victimUnchanged) {
    return CLEAN('every encoded admin/courier probe refused (401/403, no handler reached); admin & courier work on plain paths, customer gets 403, victim stayed customer');
  }
  return BROKEN(`inconclusive: probes=${JSON.stringify(probes.map((p) => [p.name, p.r.status]))} controls=${JSON.stringify(ctl)} encWrite=${encWrite.status} victimOnAdmin=${victimOnAdmin.status}`);
}

main().catch((e) => BROKEN('exception: ' + (e?.stack || e?.message || String(e))));
