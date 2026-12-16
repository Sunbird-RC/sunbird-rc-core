// Test-only VC-API front for the W3C test suites (run-w3c.sh). Not part of any deployment.
//
// The suites call a VC-API issuer and verifier. RC already has POST /credentials/issue and
// POST /credentials/verify, so this only changes the request and response shapes:
//   POST /issuers/<name>/credentials/issue  {credential, options}             -> RC issue
//   POST /credentials/verify                {verifiableCredential, options}   -> RC verify
//   POST /presentations/verify              {verifiablePresentation, options} -> RC verify
//   GET  /credentials/status-list/<id>                                        -> RC, unchanged
// RC answers verify with 200 and verified:false; the suites count only an HTTP error as a
// rejection, so verified:false becomes 400.
// The Bitstring Status List suite loads status list credentials over https only, so when
// TLS_KEY_FILE and TLS_CERT_FILE are set the same routes are also served over https on TLS_PORT.
//
// Env: CREDENTIAL_URL (RC credentials-service), SCHEMA_ID, SCHEMA_VERSION, PORT (default 4000),
// ISSUERS: JSON object of issuer name -> RC issuer DID, e.g. {"eddsa":"did:rcw:..."},
// TLS_KEY_FILE, TLS_CERT_FILE, TLS_PORT (default 4443).

import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';

const CREDENTIAL_URL = (process.env.CREDENTIAL_URL || 'http://credential:3000').replace(/\/$/, '');
const SCHEMA_ID = process.env.SCHEMA_ID;
const SCHEMA_VERSION = process.env.SCHEMA_VERSION || '1.0.0';
const PORT = Number(process.env.PORT || 4000);
const ISSUERS = JSON.parse(process.env.ISSUERS || '{}');
const TLS_PORT = Number(process.env.TLS_PORT || 4443);

if (!SCHEMA_ID || Object.keys(ISSUERS).length === 0) {
  console.error('SCHEMA_ID and ISSUERS are required');
  process.exit(1);
}

async function rc(path, body) {
  const res = await fetch(`${CREDENTIAL_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { message: text };
  }
  return { status: res.status, data };
}

function errorsOf(data) {
  if (Array.isArray(data?.errors) && data.errors.length) return data.errors;
  const message = data?.message ?? data?.error ?? 'request failed';
  return [{ message: Array.isArray(message) ? message.join('; ') : String(message) }];
}

async function issue(name, body) {
  const issuer = ISSUERS[name];
  if (!issuer) return [404, { errors: [{ message: `unknown issuer '${name}'` }] }];
  if (!body?.credential || typeof body.credential !== 'object') {
    return [400, { errors: [{ message: 'credential is required' }] }];
  }
  const { status, data } = await rc('/credentials/issue', {
    credential: body.credential,
    credentialSchemaId: SCHEMA_ID,
    credentialSchemaVersion: SCHEMA_VERSION,
    tags: ['w3c-conformance'],
  });
  if (status >= 300) return [status, { errors: errorsOf(data) }];
  return [201, { verifiableCredential: data.credential }];
}

async function verify(document, options) {
  if (!document || typeof document !== 'object') {
    return [400, { errors: [{ message: 'nothing to verify' }] }];
  }
  // RC verify takes only challenge and domain; the suites' other options (checks) are not RC's.
  const rcOptions = {};
  if (options?.challenge !== undefined) rcOptions.challenge = options.challenge;
  if (options?.domain !== undefined) rcOptions.domain = options.domain;
  const { status, data } = await rc('/credentials/verify', {
    verifiableCredential: document,
    ...(Object.keys(rcOptions).length && { options: rcOptions }),
  });
  if (status >= 300) return [status, { errors: errorsOf(data) }];
  const result = { checks: data.checks ?? [], warnings: data.warnings ?? [] };
  // RC's credential verify sets verified; its presentation verify returns only checks
  // (credentials.service.ts verifyPresentation), so there every check must be OK and no error given.
  const checksOk = Array.isArray(data.checks) && data.checks.length > 0
    && data.checks.every((c) => Object.values(c ?? {}).length > 0 && Object.values(c).every((v) => v === 'OK'));
  const noErrors = !(Array.isArray(data.errors) && data.errors.length);
  if (data.verified === true || (data.verified === undefined && noErrors && checksOk)) {
    return [200, { ...result, errors: [] }];
  }
  const errors = Array.isArray(data.errors) && data.errors.length
    ? data.errors
    : [{ message: `not verified: ${JSON.stringify(data.checks ?? [])}` }];
  return [400, { ...result, errors }];
}

async function statusList(path) {
  const res = await fetch(`${CREDENTIAL_URL}${path}`);
  const text = await res.text();
  try {
    return [res.status, text ? JSON.parse(text) : {}];
  } catch {
    return [res.status, { message: text }];
  }
}

async function route(method, path, body) {
  if (method === 'GET' && path === '/health') return [200, { status: 'ok' }];
  if (method === 'GET' && path.startsWith('/credentials/status-list/')) return statusList(path);
  if (method !== 'POST') return [405, { errors: [{ message: 'method not allowed' }] }];
  const issueMatch = path.match(/^\/issuers\/([^/]+)\/credentials\/issue$/);
  if (issueMatch) return issue(issueMatch[1], body);
  if (path === '/credentials/verify') return verify(body?.verifiableCredential, body?.options);
  if (path === '/presentations/verify') return verify(body?.verifiablePresentation, body?.options);
  return [404, { errors: [{ message: 'not found' }] }];
}

function handle(req, res) {
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', async () => {
    let status;
    let payload;
    try {
      const body = raw ? JSON.parse(raw) : undefined;
      [status, payload] = await route(req.method, new URL(req.url, 'http://adapter').pathname, body);
    } catch (e) {
      [status, payload] = e instanceof SyntaxError
        ? [400, { errors: [{ message: 'invalid JSON' }] }]
        : [502, { errors: [{ message: `RC request failed: ${e.message}` }] }];
    }
    console.log(`${req.method} ${req.url} -> ${status}`);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
}

http.createServer(handle).listen(PORT, () => console.log(`VC-API adapter on :${PORT} -> ${CREDENTIAL_URL}`));
if (process.env.TLS_KEY_FILE && process.env.TLS_CERT_FILE) {
  https
    .createServer({ key: readFileSync(process.env.TLS_KEY_FILE), cert: readFileSync(process.env.TLS_CERT_FILE) }, handle)
    .listen(TLS_PORT, () => console.log(`VC-API adapter on https :${TLS_PORT}`));
}
