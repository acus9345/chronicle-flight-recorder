/**
 * Chronicle Automated Integration & Unit Test Suite (`tests/chronicle.test.js`)
 * Verifies:
 * 1. Deterministic SHA-256 request fingerprinting across reordered JSON keys & volatile query params
 * 2. Header and nested JSON body secret/PII scrubbing
 * 3. Recursive JSON AST structural diffing & cassette drift classification
 * 4. End-to-end Live HTTP Recorder Proxy -> Cassette capture -> Deterministic Replay Server
 * 5. Chaos Fault Injection override in ReplayMockServer
 * 6. Codegen output for cURL, Fetch, and Playwright assertions
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FlightCassette,
  computeRequestFingerprint,
  scrubHeaders,
  scrubBodyPayload
} from '../src/core/cassette.js';
import { diffJsonPayloads, compareCassettes } from '../src/core/diff-engine.js';
import {
  generateCurlCommand,
  generateFetchSnippet,
  generatePlaywrightTest
} from '../src/core/codegen.js';
import { RecorderProxyServer } from '../src/proxy/recorder-proxy.js';
import { ReplayMockServer } from '../src/proxy/replay-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Sends a raw target (fetch would normalize it) and reports how the response ended.
function rawRequest(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers, agent: false, timeout: 5000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      const done = (complete) => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), complete });
      res.on('end', () => done(true));
      res.on('error', () => done(false));
    });
    req.on('timeout', () => req.destroy(new Error(`${method} ${path} timed out`)));
    req.on('error', reject);
    req.end(body);
  });
}

async function runTests() {
  let passed = 0;

  // Test 1: Deterministic Request Fingerprinting
  {
    const fp1 = computeRequestFingerprint({
      method: 'post',
      url: '/v2/orders?currency=SGD&include_tax=true&_t=1700001',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ b: 2, a: 1, nested: { y: true, x: false } })
    });
    const fp2 = computeRequestFingerprint({
      method: 'POST',
      url: '/v2/orders?include_tax=true&currency=SGD&timestamp=9999999',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nested: { x: false, y: true }, a: 1, b: 2 })
    });
    assert.equal(fp1, fp2, 'Fingerprints must match across key reordering and volatile query params');
    passed++;
    console.log('✓ [1/13] Deterministic request fingerprinting verified');
  }

  // Test 2: Secret & PII Scrubbing
  {
    const cleanedHeaders = scrubHeaders({
      Authorization: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secret', // ship:allow-secret (fake test value)
      'X-Api-Key': 'sk_live_9988776655', // ship:allow-secret (fake test value)
      'Content-Type': 'application/json'
    });
    assert.match(cleanedHeaders.Authorization, /^Bearer \[REDACTED:eyJh…len=43\]$/);
    assert.equal(cleanedHeaders['X-Api-Key'], '[REDACTED:len=18]');
    assert.equal(cleanedHeaders['Content-Type'], 'application/json');

    const cleanedBody = JSON.parse(
      scrubBodyPayload(JSON.stringify({ user: 'alice', password: 'super-secret-password', nested: { client_secret: 'xyz123' } }))
    );
    assert.equal(cleanedBody.user, 'alice');
    assert.equal(cleanedBody.password, '[REDACTED:len=21]');
    assert.equal(cleanedBody.nested.client_secret, '[REDACTED:len=6]');
    passed++;
    console.log('✓ [2/13] Header & nested JSON PII/token redaction verified');
  }

  // Test 3: Structural JSON Diff & Cassette Drift Comparison
  {
    const diff = diffJsonPayloads(
      JSON.stringify({ status: 'OK', expires: 100, fee_breakdown: { net: 90 } }),
      JSON.stringify({ status: 'OK', expires: '100', fee_BreakDown: null, warning: 'POOL_HIGH' })
    );
    assert.equal(diff.isJson, true);
    const kinds = Object.fromEntries(diff.changes.map((c) => [c.path, c.kind]));
    assert.equal(kinds['$.expires'], 'type_changed');
    assert.equal(kinds['$.fee_breakdown'], 'removed');
    assert.equal(kinds['$.fee_BreakDown'], 'added');
    assert.equal(kinds['$.warning'], 'added');

    const baseRaw = fs.readFileSync(path.resolve(__dirname, '../traces/baseline-checkout-healthy.chronicle.json'), 'utf8');
    const incRaw = fs.readFileSync(path.resolve(__dirname, '../traces/incident-checkout-timeout.chronicle.json'), 'utf8');
    const report = compareCassettes(FlightCassette.fromJSON(baseRaw), FlightCassette.fromJSON(incRaw));
    assert.equal(report.pairedCount, 5);
    assert.ok(report.breakingCount >= 2, 'Should flag 504 timeout and schema type drift as breaking');
    passed++;
    console.log('✓ [3/13] Recursive JSON AST diff & cassette drift analyzer verified');
  }

  // Test 4: Live HTTP Recorder Proxy -> Cassette -> Deterministic Replay Server
  {
    const upstream = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        res.writeHead(201, { 'content-type': 'application/json', 'x-upstream': 'real' });
        res.end(JSON.stringify({ echoedPath: req.url, received: body ? JSON.parse(body) : null }));
      });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const upstreamPort = upstream.address().port;

    const proxy = new RecorderProxyServer({
      targetUrl: `http://127.0.0.1:${upstreamPort}`,
      listenPort: 0,
      title: 'Integration Test Capture'
    });
    const { port: proxyPort } = await proxy.start();

    // Send request through Recorder Proxy
    const proxyRes = await fetch(`http://127.0.0.1:${proxyPort}/v1/items?sort=asc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer secret_token_12345'
      },
      body: JSON.stringify({ sku: 'CHRON-01', qty: 3 })
    });
    assert.equal(proxyRes.status, 201);
    const proxyData = await proxyRes.json();
    assert.equal(proxyData.echoedPath, '/v1/items?sort=asc');

    // Shut down upstream so only ReplayMockServer can answer
    await new Promise((r) => upstream.close(r));
    await proxy.stop();

    assert.equal(proxy.cassette.frames.length, 1);
    assert.match(proxy.cassette.frames[0].request.headers.authorization, /REDACTED/);

    // Start Replay Server from captured cassette
    const replay = new ReplayMockServer(proxy.cassette, { listenPort: 0 });
    const { port: replayPort } = await replay.start();

    // Send request with reordered JSON keys to verify deterministic fingerprint matching
    const replayRes = await fetch(`http://127.0.0.1:${replayPort}/v1/items?sort=asc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ qty: 3, sku: 'CHRON-01' })
    });
    assert.equal(replayRes.status, 201);
    assert.equal(replayRes.headers.get('x-chronicle-replay'), 'exact-fingerprint');
    const replayBody = await replayRes.json();
    assert.deepEqual(replayBody, proxyData);

    await replay.stop();
    passed++;
    console.log('✓ [4/13] End-to-end Live Recorder Proxy & Deterministic Replay Server verified');
  }

  // Test 5: Chaos Fault Injection in Replay Server
  {
    const cassette = new FlightCassette({ title: 'Chaos Test' });
    const replay = new ReplayMockServer(cassette, {
      listenPort: 0,
      faultRules: [
        { name: 'gateway-timeout-sim', method: 'POST', pathPrefix: '/v2/payments', status: 504, delayMs: 5 }
      ]
    });
    const { port } = await replay.start();
    const res = await fetch(`http://127.0.0.1:${port}/v2/payments/charge`, { method: 'POST' });
    assert.equal(res.status, 504);
    assert.equal(res.headers.get('x-chronicle-replay'), 'fault-injected');
    await replay.stop();
    passed++;
    console.log('✓ [5/13] Chaos fault injection rule engine verified');
  }

  // Test 6: Codegen Synthesizer
  {
    const sampleFrame = {
      id: 'frm_0001',
      method: 'POST',
      path: '/v2/checkout',
      host: 'https://api.example.com',
      status: 200,
      request: {
        headers: { 'content-type': 'application/json' },
        body: '{"amount":100}'
      },
      response: {
        headers: {},
        body: '{"order_id":"ord_1","ok":true}'
      }
    };
    const curl = generateCurlCommand(sampleFrame);
    const fetchCode = generateFetchSnippet(sampleFrame);
    const pwCode = generatePlaywrightTest(sampleFrame);
    assert.ok(curl.includes("curl -i -X POST 'https://api.example.com/v2/checkout'"));
    assert.ok(fetchCode.includes('await fetch("https://api.example.com/v2/checkout"'));
    assert.ok(pwCode.includes("expect(body).toHaveProperty(\"order_id\")"));
    // Non-JSON body, mixed-case transport headers, and quotes in path
    const formFrame = {
      id: 'frm_0002',
      method: 'POST',
      path: "/v2/oauth/token?scope='admin'",
      host: 'https://api.example.com',
      status: 200,
      request: {
        headers: { Host: 'api.example.com', 'Content-Length': '29', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=client_credentials'
      },
      response: { headers: {}, body: '{"ok":true}' }
    };
    const formFetch = generateFetchSnippet(formFrame);
    const formPw = generatePlaywrightTest(formFrame);
    assert.ok(!formFetch.includes('Content-Length') && !formFetch.includes('Host'));
    assert.ok(formPw.includes('data: "grant_type=client_credentials"'));
    assert.ok(!formPw.includes('Content-Length') && !formPw.includes('Host'));

    passed++;
    console.log('✓ [6/13] Codegen synthesizer (cURL, Fetch, Playwright) verified');
  }

  // Test 7: Repeated query params fingerprinting & camelCase secret scrubbing
  {
    const fpA = computeRequestFingerprint({ method: 'GET', url: '/search?tag=b&tag=a' });
    const fpB = computeRequestFingerprint({ method: 'GET', url: '/search?tag=a&tag=b' });
    assert.equal(fpA, fpB, 'Repeated query param values must sort deterministically');

    const scrubbed = JSON.parse(
      scrubBodyPayload(JSON.stringify({ accessToken: 'tok_123456', clientSecret: 'sec_999', publicId: 'pub_1' }))
    );
    assert.equal(scrubbed.accessToken, '[REDACTED:len=10]');
    assert.equal(scrubbed.clientSecret, '[REDACTED:len=7]');
    assert.equal(scrubbed.publicId, 'pub_1');
    passed++;
    console.log('✓ [7/13] Repeated query-param determinism & camelCase secret scrubbing verified');
  }

  // Test 8: Case-insensitive fault rule method matching
  {
    const cassette = new FlightCassette({ title: 'Case Fault Test' });
    const replay = new ReplayMockServer(cassette, {
      listenPort: 0,
      faultRules: [{ name: 'lowercase-method', method: 'post', pathPrefix: '/v1/pay', status: 502 }]
    });
    const { port } = await replay.start();
    const res = await fetch(`http://127.0.0.1:${port}/v1/pay`, { method: 'POST' });
    assert.equal(res.status, 502);
    await replay.stop();
    passed++;
    console.log('✓ [8/13] Case-insensitive chaos fault rule matching verified');
  }

  // Test 9: Bodies survive capture and replay byte for byte
  {
    const binary = Buffer.from([0x89, 0x50, 0xff, 0xfe, 0x00, 0xc3]);
    const upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/upload') res.end(Buffer.concat(chunks).toString('hex'));
        else if (req.url === '/image') res.writeHead(200, { 'content-type': 'image/png' }).end(binary);
        else if (req.url === '/login') res.writeHead(200, { authorization: 'Bearer abcdefgh' }).end('{}');
        else if (req.url === '/gzip') {
          res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
          res.end(zlib.gzipSync('{"id": 12345678901234567890, "password": "hunter2"}'));
        } else res.end(`${req.url} ${req.headers.host}`);
      });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const host = `127.0.0.1:${upstream.address().port}`;
    const proxy = new RecorderProxyServer({ targetUrl: `http://${host}` });
    const { port } = await proxy.start();

    const upload = await rawRequest(port, '/upload', { method: 'POST', body: binary });
    assert.equal(upload.body.toString(), binary.toString('hex'), 'Binary uploads must reach upstream unchanged');
    assert.deepEqual((await rawRequest(port, '/image')).body, binary);
    await rawRequest(port, '/login');
    assert.equal((await rawRequest(port, '/gzip')).headers['content-encoding'], 'gzip');
    for (const target of ['//assets/app.js', '//']) {
      assert.equal((await rawRequest(port, target)).body.toString(), `${target} ${host}`, 'A leading // is a path, not a host');
    }
    await proxy.stop();
    await new Promise((r) => upstream.close(r));

    const replay = new ReplayMockServer(FlightCassette.fromJSON(JSON.stringify(proxy.cassette)));
    const { port: replayPort } = await replay.start();
    assert.deepEqual((await rawRequest(replayPort, '/image')).body, binary);
    const gz = await rawRequest(replayPort, '/gzip');
    assert.equal(gz.headers['content-encoding'], undefined);
    assert.equal(gz.body.toString(), '{"id": 12345678901234567890, "password": "[REDACTED:len=7]"}');
    assert.equal((await rawRequest(replayPort, '/login')).headers.authorization, 'Bearer [REDACTED:abcd...len=8]');
    assert.equal((await rawRequest(replayPort, '//')).status, 200);
    await replay.stop();
    passed++;
    console.log('✓ [9/13] Binary, compressed and big-integer bodies survive capture and replay');
  }

  // Test 10: Upstream that breaks off mid-response
  {
    const upstream = http.createServer((req, res) => {
      if (req.url === '/reset') {
        res.writeHead(200, { 'content-length': 100 });
        res.write('part');
        setTimeout(() => res.destroy(), 20);
      } else {
        req.socket.write('HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n4\r\npart\r\n');
        setTimeout(() => req.socket.end('zz\r\n'), 20);
      }
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const proxy = new RecorderProxyServer({ targetUrl: `http://127.0.0.1:${upstream.address().port}` });
    const { port } = await proxy.start();
    for (const target of ['/reset', '/bad-chunk']) {
      const res = await rawRequest(port, target);
      assert.equal(res.complete, false, 'The client must see the truncated response end');
      assert.equal(res.body.toString(), 'part');
    }
    assert.deepEqual(proxy.cassette.frames.map((f) => [f.path, f.status, f.response.body, f.tags]), [
      ['/reset', 200, 'part', ['proxy-error']],
      ['/bad-chunk', 200, 'part', ['proxy-error']]
    ]);
    await proxy.stop();
    await new Promise((r) => upstream.close(r));
    passed++;
    console.log('✓ [10/13] Truncated upstream responses end the client response and are recorded');
  }

  // Test 11: Cassette pairing prefers fingerprints
  {
    const rpc = (id, path = '/rpc') => ({ method: 'POST', path, request: { body: `{"call":"${id}"}` }, response: { body: `{"${id}":1}` } });
    const cassetteOf = (...frames) => {
      const cassette = new FlightCassette();
      frames.forEach((f) => cassette.recordFrame(f));
      return cassette;
    };
    const report = compareCassettes(cassetteOf(rpc('a'), rpc('b')), cassetteOf(rpc('new'), rpc('a'), rpc('b')));
    assert.deepEqual([report.breakingCount, report.driftCount, report.unmatchedBaseCount], [0, 0, 0]);
    assert.equal(report.unmatchedCandidate[0].request.body, '{"call":"new"}');
    const volatile = compareCassettes(cassetteOf(rpc('a', '/rpc?_t=1')), cassetteOf(rpc('a', '/rpc?_t=2')));
    assert.equal(volatile.pairedCount, 1);
    passed++;
    console.log('✓ [11/13] Drift report pairs equal fingerprints before method+path');
  }

  // Test 12: CLI flags before file names, and directories in the inspector
  {
    const cli = path.resolve(__dirname, '../bin/chronicle.js');
    const trace = path.resolve(__dirname, '../traces/baseline-checkout-healthy.chronicle.json');
    const diff = spawnSync(process.execPath, [cli, 'diff', '--json', trace, trace], { encoding: 'utf8' });
    assert.equal(diff.status, 0, diff.stderr);
    assert.equal(JSON.parse(diff.stdout).pairedCount, 5);

    const probe = http.createServer();
    await new Promise((r) => probe.listen(0, '127.0.0.1', r));
    const { port } = probe.address();
    await new Promise((r) => probe.close(r));
    const inspector = spawn(process.execPath, [cli, 'inspect', '--port', String(port)], { cwd: os.tmpdir() });
    try {
      await new Promise((resolve, reject) => {
        inspector.stdout.once('data', resolve);
        inspector.once('exit', () => reject(new Error('inspector exited early')));
      });
      assert.equal((await rawRequest(port, '/js')).status, 404);
      assert.equal((await rawRequest(port, '/')).status, 200);
    } finally {
      inspector.kill();
    }
    passed++;
    console.log('✓ [12/13] Boolean CLI flags and inspector directory requests verified');
  }

  // Test 13: Quotes and markup in recorded frames
  {
    const frame = {
      id: 'frm_0001', seq: 1, method: 'POST', path: `/q?a='b'&c="><img>`, host: 'https://api.example.com',
      status: 200, offsetMs: 0, durationMs: 5, fingerprint: 'ff',
      request: { headers: { 'Transfer-Encoding': 'chunked', 'x-note': "it's" }, body: `{"note":"it's"}` },
      response: { headers: {}, body: '{}' }
    };
    const quotedUrl = `'https://api.example.com/q?a='\\''b'\\''&c="><img>'`;
    assert.ok(generateCurlCommand(frame).includes(quotedUrl));
    assert.ok(!generateFetchSnippet(frame).includes('Transfer-Encoding'));

    // Run the browser script against stub elements and read back what it renders.
    const elements = {};
    const element = () => ({ innerHTML: '', style: {}, classList: { toggle() {} }, addEventListener() {} });
    const listeners = {};
    const window = {
      CHRONICLE_BUILT_IN_CASSETTES: [{ environment: 'e', title: '<img>', bookmarks: [], frames: [frame] }],
      addEventListener: (name, fn) => { listeners[name] = fn; }
    };
    const tab = { dataset: { tab: 'replay' }, classList: { toggle() {} }, addEventListener: (name, fn) => { tab.click = fn; } };
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../src/ui/js/app.js'), 'utf8'), {
      window,
      document: {
        getElementById: (id) => (id === 'timeline-canvas' ? null : (elements[id] ||= element())),
        querySelectorAll: (sel) => (sel === '.tab-btn' ? [tab] : [])
      }
    });
    listeners.DOMContentLoaded();
    tab.click();
    assert.ok(!elements['cassette-select'].innerHTML.includes('<img>'));
    assert.ok(!elements['frame-table-body'].innerHTML.includes('<img>'));
    const shown = elements['inspector-content'].innerHTML.replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    assert.ok(shown.includes(quotedUrl));
    assert.ok(shown.includes(`--data-raw '{"note":"it'\\''s"}'`));
    passed++;
    console.log('✓ [13/13] Shell and HTML escaping of recorded values verified');
  }

  // 14. The recording is only readable from this computer
  {
    const { RecorderProxyServer } = await import('../src/proxy/recorder-proxy.js');
    const recorder = new RecorderProxyServer({ targetUrl: 'http://127.0.0.1:9' });
    const { port } = await recorder.start();
    const get = (headers) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/__chronicle/cassette', headers }, (res) => {
        res.resume();
        res.on('end', () => resolve([res.statusCode, res.headers['access-control-allow-origin']]));
      }).on('error', reject);
    });
    try {
      assert.deepStrictEqual(await get({}), [200, undefined]);
      assert.deepStrictEqual(await get({ origin: 'http://localhost:5173' }), [200, 'http://localhost:5173']);
      assert.deepStrictEqual(await get({ origin: 'https://evil.example' }), [403, undefined]);
      assert.deepStrictEqual(await get({ origin: 'null' }), [403, undefined]);
      assert.deepStrictEqual(await get({ host: `evil.example:${port}` }), [403, undefined]);
    } finally {
      await recorder.stop();
    }
    passed++;
    console.log('✓ [14/14] Control endpoints refuse other websites');
  }

  console.log(`\nALL ${passed}/14 CHRONICLE TEST SUITES PASSED.`);
}

runTests().catch((err) => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
