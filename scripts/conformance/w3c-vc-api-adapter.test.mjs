// Tests for w3c-vc-api-adapter.mjs against a stub of RC's credentials-service.
// Run: node --test scripts/conformance/w3c-vc-api-adapter.test.mjs
//
// The adapter decides what the W3C suites see as an issued, verified or rejected credential, so a
// mistake here changes the conformance results. Each test sets the stub's next response and checks
// what the adapter returns and what it sent to RC.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ADAPTER = fileURLToPath(new URL('./w3c-vc-api-adapter.mjs', import.meta.url));
const ISSUERS = { eddsa: 'did:rcw:eddsa-issuer', ecdsa: 'did:rcw:ecdsa-issuer' };

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

let rc;
let adapter;
let base;
let next; // [status, body] the stub answers with
let received; // requests the stub got: {method, path, body}

before(async () => {
  const rcPort = await freePort();
  const adapterPort = await freePort();
  rc = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      received.push({ method: req.method, path: req.url, body: raw ? JSON.parse(raw) : undefined });
      const [status, body] = next;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise((r) => rc.listen(rcPort, '127.0.0.1', r));
  adapter = spawn(process.execPath, [ADAPTER], {
    env: {
      ...process.env,
      PORT: String(adapterPort),
      CREDENTIAL_URL: `http://127.0.0.1:${rcPort}`,
      SCHEMA_ID: 'did:schema:test',
      SCHEMA_VERSION: '1.0.0',
      ISSUERS: JSON.stringify(ISSUERS),
    },
    stdio: 'ignore',
  });
  base = `http://127.0.0.1:${adapterPort}`;
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${base}/health`)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('adapter did not start');
});

after(() => {
  adapter?.kill();
  rc?.close();
});

beforeEach(() => {
  next = [200, {}];
  received = [];
});

const post = async (path, body) => {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};
const verifyVc = (options) => post('/credentials/verify', { verifiableCredential: { type: ['VerifiableCredential'] }, options });
const verifyVp = () => post('/presentations/verify', { verifiablePresentation: { type: ['VerifiablePresentation'] } });

test('issue: returns 201 with RC credential and sends the schema and the credential unchanged', async () => {
  next = [201, { credential: { id: 'urn:uuid:1', proof: {} } }];
  const credential = { type: ['VerifiableCredential'], issuer: ISSUERS.eddsa, credentialSubject: { id: 'did:ex:1' } };
  const res = await post('/issuers/eddsa/credentials/issue', { credential });
  assert.equal(res.status, 201);
  assert.deepEqual(res.body.verifiableCredential, { id: 'urn:uuid:1', proof: {} });
  assert.equal(received[0].path, '/credentials/issue');
  assert.deepEqual(received[0].body.credential, credential);
  assert.equal(received[0].body.credentialSchemaId, 'did:schema:test');
  assert.equal(received[0].body.credentialSchemaVersion, '1.0.0');
});

test('issue: keeps RC error status and message', async () => {
  next = [400, { message: ['credentialSubject is invalid'] }];
  const res = await post('/issuers/eddsa/credentials/issue', { credential: { type: ['VerifiableCredential'] } });
  assert.equal(res.status, 400);
  assert.equal(res.body.errors[0].message, 'credentialSubject is invalid');
});

test('issue: unknown issuer is 404 and RC is not called', async () => {
  const res = await post('/issuers/nope/credentials/issue', { credential: {} });
  assert.equal(res.status, 404);
  assert.equal(received.length, 0);
});

test('issue: missing credential is 400 and RC is not called', async () => {
  const res = await post('/issuers/eddsa/credentials/issue', {});
  assert.equal(res.status, 400);
  assert.equal(received.length, 0);
});

test('verify credential: verified true is 200', async () => {
  next = [200, { verified: true, checks: [{ proof: 'OK' }] }];
  assert.equal((await verifyVc()).status, 200);
});

test('verify credential: verified false is 400, even when the checks look OK', async () => {
  next = [200, { verified: false, checks: [{ proof: 'OK' }] }];
  const res = await verifyVc();
  assert.equal(res.status, 400);
  assert.ok(res.body.errors.length > 0);
});

test('verify credential: forwards only challenge and domain', async () => {
  next = [200, { verified: true, checks: [] }];
  await verifyVc({ challenge: 'c1', domain: 'example.org', checks: ['proof'] });
  assert.deepEqual(received[0].body.options, { challenge: 'c1', domain: 'example.org' });
});

test('verify credential: RC server error keeps its status', async () => {
  next = [500, { message: 'boom' }];
  assert.equal((await verifyVc()).status, 500);
});

test('verify presentation: RC answers without verified; all checks OK is 200', async () => {
  next = [200, { checks: [{ proof: 'OK', replay: 'OK' }] }];
  assert.equal((await verifyVp()).status, 200);
});

for (const [name, body] of [
  ['a NOK proof', { checks: [{ proof: 'NOK' }] }],
  ['a NOK replay check', { checks: [{ proof: 'OK', replay: 'NOK' }] }],
  ['OK checks with an error', { checks: [{ proof: 'OK' }], errors: [{ message: 'x' }] }],
  ['only errors', { errors: [{ message: "unsupported VP proof type 'DataIntegrityProof'" }] }],
  ['no checks', { checks: [] }],
  ['an empty check', { checks: [{}] }],
]) {
  test(`verify presentation: ${name} is 400`, async () => {
    next = [200, body];
    assert.equal((await verifyVp()).status, 400);
  });
}

test('status list: RC response is passed through', async () => {
  next = [200, { type: ['VerifiableCredential', 'BitstringStatusListCredential'] }];
  const res = await fetch(`${base}/credentials/status-list/did%3Arcw%3Alist`);
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).type, ['VerifiableCredential', 'BitstringStatusListCredential']);
  assert.equal(received[0].method, 'GET');
  assert.equal(received[0].path, '/credentials/status-list/did%3Arcw%3Alist');
});

test('RC unreachable is 502', async () => {
  rc.close();
  rc.closeAllConnections?.();
  const res = await verifyVc();
  assert.equal(res.status, 502);
  assert.match(res.body.errors[0].message, /RC request failed/);
});
