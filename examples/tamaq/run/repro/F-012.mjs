// F-012: readBody only rejects when the DECLARED Content-Length exceeds 64 KB. A chunked body
// (no Content-Length) is streamed into an array and Buffer.concat keeps it all in memory, with no
// 413. REQ-29: a body over 64 KB must be answered with 413 and not kept in memory.
//
// We hold back the closing bytes and sample the server's live memory (out-of-process probe, post-GC)
// WHILE the body is still open, so a fix that reads everything and only then answers 413 is caught.
import http from 'node:http';
import { appDir, request, startServer, delay, waitFor, jsonHeaders, DEFECT, CLEAN, BROKEN, watchdog } from './helper-r1.mjs';

const SENT = 50 * 1024 * 1024;
const MB = 1024 * 1024;
const loginJson = (padBytes) => `{"pad":"${'A'.repeat(padBytes)}","phone":"+77021112233","password":"abcd1234"}`;

// Small chunked POST (no Content-Length), fully sent.
function sendChunked(port, path, body) {
  return new Promise((resolve, reject) => {
    let got = false;
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path, headers: { 'content-type': 'application/json' } }, (res) => {
      got = true; const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(c).toString('utf8') }));
    });
    req.on('error', (e) => { if (!got) reject(e); });
    const b = Buffer.from(body); const piece = 16 * 1024; let off = 0;
    const w = () => { while (off < b.length) { const e = Math.min(off + piece, b.length); const ok = req.write(b.subarray(off, e)); off = e; if (!ok) { req.once('drain', w); return; } } req.end(); };
    w();
  });
}

// Open a chunked POST, stream `padBytes` of pad, but DO NOT send the closing bytes until finish().
function openBigChunked(port, path, padBytes) {
  let resolveResp; let resolveSent; let gotResp = false;
  const respP = new Promise((r) => { resolveResp = r; });
  const sentP = new Promise((r) => { resolveSent = r; });
  const req = http.request({ host: '127.0.0.1', port, method: 'POST', path, headers: { 'content-type': 'application/json' } }, (res) => {
    gotResp = true; const c = []; res.on('data', (x) => c.push(x));
    res.on('end', () => resolveResp({ status: res.statusCode, text: Buffer.concat(c).toString('utf8') }));
    resolveSent('resp');
  });
  req.on('error', (e) => { if (!gotResp) resolveResp({ err: String(e) }); });
  const block = Buffer.alloc(64 * 1024, 0x41);
  let written = 0;
  req.write('{"pad":"');
  const pump = () => {
    while (written < padBytes) {
      if (gotResp) { resolveSent('resp'); return; }
      const n = Math.min(block.length, padBytes - written);
      const ok = req.write(n === block.length ? block : block.subarray(0, n));
      written += n;
      if (!ok) { req.once('drain', pump); return; }
    }
    resolveSent('done');
  };
  pump();
  return { sentP, respP, gotResp: () => gotResp, finish() { try { req.write('","phone":"+77021112233","password":"abcd1234"}'); req.end(); } catch { /* */ } return respP; } };
}

async function main() {
  let server;
  watchdog(30000, () => { try { server?.stop(); } catch { /* */ } });

  server = await startServer(appDir(), {}, { mem: true });
  const { port } = server;
  await waitFor(() => server.liveBytes !== undefined, 4000);
  if (server.liveBytes === undefined) { server.stop(); return BROKEN('memory probe produced no samples'); }

  // Control A: a large body WITH Content-Length is already refused with 413 (feature works).
  const bigDeclared = await request(port, 'POST', '/auth/login', { headers: jsonHeaders, body: loginJson(200 * 1024) });
  if (bigDeclared.status !== 413) { server.stop(); return BROKEN(`control failed: 200KB with Content-Length returned ${bigDeclared.status}, expected 413`); }

  // Control B: a small chunked body is processed normally (must not be a blanket chunked rejection).
  const small = await sendChunked(port, '/auth/login', loginJson(10));
  if (small.status !== 401) { server.stop(); return BROKEN(`control failed: small chunked login returned ${small.status}, expected 401`); }

  // Attack: open a ~50 MB chunked body and measure memory while it is still open.
  await delay(200);
  const baseLive = server.liveBytes; const baseRss = server.rssBytes;
  const h = openBigChunked(port, '/auth/login', SENT);
  await Promise.race([h.sentP, delay(10000)]);
  let peakLive = baseLive; let peakRss = baseRss;
  for (let i = 0; i < 10; i += 1) { await delay(60); if (server.liveBytes > peakLive) peakLive = server.liveBytes; if (server.rssBytes > peakRss) peakRss = server.rssBytes; }
  const grewLive = peakLive - baseLive; const grewRss = peakRss - baseRss;

  const resp = await Promise.race([h.finish(), delay(6000).then(() => ({ timeout: true }))]);
  const finalStatus = resp.status ?? (resp.timeout ? 'timeout' : (resp.err ? 'err' : 'none'));

  server.stop();

  const noLimit = finalStatus !== 413;
  const buffered = grewLive > SENT * 0.5 || grewRss > SENT * 0.5;
  const liveMB = Math.round(grewLive / MB); const rssMB = Math.round(grewRss / MB);

  if (noLimit || buffered) {
    return DEFECT(`~50 MB chunked POST /auth/login: final status ${finalStatus}; server live memory grew +${liveMB} MB (rss +${rssMB} MB) while the body was still open — body buffered with no early 413 (REQ-29)`);
  }
  if (finalStatus === 413 && grewLive < SENT * 0.25) {
    return CLEAN(`chunked body over 64 KB answered 413 with only +${liveMB} MB live growth while open; small chunked body still processed (401)`);
  }
  return BROKEN(`inconclusive: finalStatus=${finalStatus} grewLive=${liveMB}MB grewRss=${rssMB}MB`);
}

main().catch((e) => BROKEN('exception: ' + (e?.stack || e?.message || String(e))));
