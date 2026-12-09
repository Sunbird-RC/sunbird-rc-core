// End-to-end checks against REAL services (identity-service + Vault, credential-schema,
// credentials-service, PostgreSQL). No mocks. Start them with ./stack.sh first.
//   node e2e.mjs seed-old       against the OLD code: issue and revoke legacy credentials
//   node e2e.mjs post-upgrade   against the NEW code on the same database (after ./stack.sh upgrade)
//   node e2e.mjs main           the full status lifecycle on the new code
//
// What it adds over the Postman collections: bit-level checks of the published list and token,
// real concurrency, a signer outage (it stops and starts the identity-service container),
// and direct database assertions (it queries the credentials database through docker exec).
// Needs Node 18+ (global fetch) and the docker CLI.
import { execSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { inflateSync, gunzipSync } from 'node:zlib';
import fs from 'node:fs';

const CRED = process.env.CRED || 'http://localhost:3000';
const IDENT = process.env.IDENT || 'http://localhost:3332';
const SCHEMA = process.env.SCHEMA || 'http://localhost:3333';
const OUT = new URL('./.out/', import.meta.url).pathname;
fs.mkdirSync(OUT, { recursive: true });
const STATE = OUT + 'state.json';
const CRED_DB = process.env.CRED_DB_CONTAINER || 'c1-cred-db';
const CRED_CT = process.env.CRED_CONTAINER || 'c1-credentials';
const IDENT_CT = process.env.IDENT_CONTAINER || 'identity-service';
const PHASE = process.argv[2] || 'main';
const results = [];

const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok, detail: ok ? '' : String(detail).slice(0, 400) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  ->  ' + String(detail).slice(0, 300)}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v || Date.now() - t > ms) return v; await sleep(500); } };
const j = async (url, init = {}) => {
  const res = await fetch(url, { ...init, headers: { 'content-type': 'application/json', ...(init.headers || {}) } });
  const text = await res.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, headers: res.headers, body };
};
const post = (url, body) => j(url, { method: 'POST', body: JSON.stringify(body) });
const b64json = (seg) => JSON.parse(Buffer.from(seg, 'base64url').toString());
const jwtParts = (t) => { const [h, p] = t.split('.'); return { header: b64json(h), payload: b64json(p) }; };
const sh = (cmd) => execSync(cmd, { encoding: 'utf8' }).trim();
const psql = (q) => sh(`docker exec ${CRED_DB} psql -U postgres -d postgres -At -c ${JSON.stringify(q)}`);

// W3C list: multibase 'u' + base64url(gzip), position 0 is the LEFT-most bit.
const w3cBit = (encodedList, idx) => {
  const raw = encodedList.startsWith('u') ? encodedList.slice(1) : encodedList;
  const bytes = gunzipSync(Buffer.from(raw, 'base64url'));
  return (bytes[idx >> 3] >> (7 - (idx & 7))) & 1;
};
// IETF token list: base64url(zlib), position 0 is the LEAST significant bit.
// IETF Token Status List, 2 bits per entry, LSB-first: 0 valid, 1 invalid (revoked), 2 suspended
const ietfBit = (lst, idx) => (inflateSync(Buffer.from(lst, 'base64url'))[(idx * 2) >> 3] >> ((idx * 2) & 7)) & 3;

const credBody = (issuer, subject, schemaId, version, { v2 = false, validFrom } = {}) => ({
  credential: {
    '@context': [
      v2 ? 'https://www.w3.org/ns/credentials/v2' : 'https://www.w3.org/2018/credentials/v1',
      { schema: 'https://schema.org/',
        UniversityDegreeCredential: { '@id': 'urn:UniversityDegreeCredential', '@context': {
          '@version': 1.1, '@protected': true, id: '@id', type: '@type',
          grade: 'schema:grade', programme: 'schema:programme',
          certifyingInstitute: 'schema:certifyingInstitute', evaluatingInstitute: 'schema:evaluatingInstitute' } } },
    ],
    type: ['VerifiableCredential', 'UniversityDegreeCredential'],
    issuer,
    ...(v2
      ? { validFrom: validFrom || new Date().toISOString(), validUntil: new Date(Date.now() + 365 * 864e5).toISOString() }
      : { issuanceDate: new Date().toISOString(), expirationDate: new Date(Date.now() + 365 * 864e5).toISOString() }),
    credentialSubject: { id: subject, type: 'UniversityDegreeCredential', grade: '9.23', programme: 'B.Tech',
      certifyingInstitute: 'IIIT Sonepat', evaluatingInstitute: 'NIT Kurukshetra' },
  },
  credentialSchemaId: schemaId,
  credentialSchemaVersion: version,
  tags: ['e2e'],
});

async function setup() {
  const did = async () => (await post(`${IDENT}/did/generate`, { content: [{ alsoKnownAs: ['e2e'], services: [{ id: 'CredentialsService', type: 'CredentialDIDService' }], method: 'rcw' }] })).body[0].id;
  const issuer = await did();
  const subject = await did();
  const schemaRes = await post(`${SCHEMA}/credential-schema`, {
    schema: { type: 'https://w3c-ccg.github.io/vc-json-schemas/', version: '1.0.0', id: randomUUID(), name: 'E2E Degree',
      author: issuer, authored: new Date().toISOString(),
      schema: { $id: 'e2e-degree-1.0', $schema: 'https://json-schema.org/draft/2019-09/schema', description: 'e2e', type: 'object',
        properties: { grade: { type: 'string' }, programme: { type: 'string' }, certifyingInstitute: { type: 'string' }, evaluatingInstitute: { type: 'string' } },
        required: ['grade', 'programme', 'certifyingInstitute', 'evaluatingInstitute'], additionalProperties: true } },
    tags: ['e2e'], status: 'DRAFT',
  });
  return { issuer, subject, schemaId: schemaRes.body.schema.id, version: schemaRes.body.schema.version };
}

const issue = (ctx, format, opts = {}) => post(`${CRED}/credentials/issue`, {
  ...credBody(ctx.issuer, ctx.subject, ctx.schemaId, ctx.version, opts),
  ...(format ? { format } : {}),
  ...(format === 'vc+sd-jwt' ? { vct: 'UniversityDegreeCredential', disclosable: ['grade'] } : {}),
});
const idOf = (issued) => {
  const c = issued.body.credential;
  if (typeof c === 'object') return c.id;
  return jwtParts(c.split('~')[0]).payload.jti;
};
const verify = (credential) => post(`${CRED}/credentials/verify`, { verifiableCredential: credential });
const verifyById = (id) => j(`${CRED}/credentials/${encodeURIComponent(id)}/verify`);
const revoke = (id) => j(`${CRED}/credentials/${encodeURIComponent(id)}`, { method: 'DELETE' });
// A credential has one status entry (old code, or suspension off) or a list of them (revocation first).
const entryOf = (status, purpose = 'revocation') =>
  [].concat(status ?? []).find((e) => (e.statusPurpose ?? 'revocation') === purpose);
const suspend = (id, body = { reasonCode: 'UNDER_INVESTIGATION', note: 'e2e check' }) => post(`${CRED}/credentials/${encodeURIComponent(id)}/suspend`, body);
const reinstate = (id, body = { reasonCode: 'INVESTIGATION_CLEARED', note: 'e2e check' }) => post(`${CRED}/credentials/${encodeURIComponent(id)}/reinstate`, body);
const revokeWith = (id, body = { reasonCode: 'ISSUED_IN_ERROR', note: 'e2e check' }) => post(`${CRED}/credentials/${encodeURIComponent(id)}/revoke`, body);
const history = (id) => j(`${CRED}/credentials/${encodeURIComponent(id)}/status-history`);
const listIdOfEntry = (e) => decodeURIComponent((e.statusListCredential || e.revocationListCredential).split('/').pop());
const getList = (id, headers = {}) => j(`${CRED}/credentials/status-list/${encodeURIComponent(id)}`, { headers });
const getToken = async (id, headers = {}) => {
  const res = await fetch(`${CRED}/credentials/status-list/${encodeURIComponent(id)}/token`, { headers });
  return { status: res.status, headers: res.headers, body: await res.text() };
};

// ---------------------------------------------------------------- phases
async function seedOld() {
  const ctx = await setup();
  const jwt = await issue(ctx, 'jwt_vc_json');
  check('old code: jwt_vc_json credential issued with a status entry', jwt.status === 201 || jwt.status === 200, JSON.stringify(jwt.body).slice(0, 200));
  const sd = await issue(ctx, 'vc+sd-jwt');
  check('old code: vc+sd-jwt credential issued', sd.status === 201 || sd.status === 200, JSON.stringify(sd.body).slice(0, 200));
  const jwtId = idOf(jwt), sdId = idOf(sd);
  const claims = jwtParts(jwt.body.credential).payload;
  const entry = entryOf(claims.vc?.credentialStatus || claims.credentialStatus);
  check('old code: entry is RevocationList2020Status', entry?.type === 'RevocationList2020Status', JSON.stringify(entry));
  const rev = await revoke(sdId);
  check('old code: revoke the SD-JWT credential', rev.status === 200, rev.status);
  fs.writeFileSync(STATE, JSON.stringify({ ctx, jwt: { id: jwtId, credential: jwt.body.credential, entry }, sd: { id: sdId, credential: sd.body.credential } }, null, 2));
}

async function postUpgrade() {
  const s = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  const a = await verify(s.jwt.credential);
  check('upgrade: a credential issued by the old code still verifies (status OK)', a.body.verified === true && a.body.statusCheck?.result === 'OK', JSON.stringify(a.body).slice(0, 400));
  const b = await verify(s.sd.credential);
  check('upgrade: a credential revoked by the old code is FAILED', b.body.verified === false && b.body.statusCheck?.result === 'FAILED', JSON.stringify(b.body).slice(0, 400));
  const bi = await verifyById(s.sd.id);
  check('upgrade: verify-by-id of the revoked credential is FAILED', bi.body.statusCheck?.result === 'FAILED', JSON.stringify(bi.body).slice(0, 300));

  const legacyListId = listIdOfEntry(s.jwt.entry);
  const legacyList = await getList(legacyListId);
  check('upgrade: the legacy list is still served and still RevocationList2020', legacyList.status === 200 && (legacyList.body.type || []).includes('RevocationList2020Credential'), `${legacyList.status} ${JSON.stringify(legacyList.body).slice(0, 200)}`);

  const fresh = await issue(s.ctx, 'jwt_vc_json');
  const fe = jwtParts(fresh.body.credential).payload;
  const freshEntry = entryOf((fe.vc || fe).credentialStatus);
  check('upgrade: a NEW credential gets a BitstringStatusListEntry', freshEntry?.type === 'BitstringStatusListEntry', JSON.stringify(freshEntry));
  check('upgrade: the new credential uses a NEW list (not the legacy one)', listIdOfEntry(freshEntry) !== legacyListId, `${listIdOfEntry(freshEntry)}`);
  check('upgrade: the new credential is VC 2.0', JSON.stringify((fe.vc || fe)['@context']).includes('credentials/v2'), JSON.stringify((fe.vc || fe)['@context']));

  const legacySus = await suspend(s.jwt.id);
  check('upgrade: a credential issued before C2 cannot be suspended (409, it has no suspension entry)', legacySus.status === 409 && /without a suspension entry/.test(JSON.stringify(legacySus.body)), `${legacySus.status} ${JSON.stringify(legacySus.body).slice(0, 200)}`);
  check('upgrade: ... and nothing was written for it', (await history(s.jwt.id)).body.length === 0);
  const freshId = fe.jti || (fe.vc || fe).id;
  const fSusEntry = entryOf((fe.vc || fe).credentialStatus, 'suspension');
  check('upgrade: a NEW credential also gets a suspension entry', fSusEntry?.statusPurpose === 'suspension', JSON.stringify((fe.vc || fe).credentialStatus));
  const fs1 = await suspend(freshId);
  check('upgrade: the new credential can be suspended on the upgraded database', fs1.status === 201 && fs1.body.status === 'SUSPENDED', `${fs1.status} ${JSON.stringify(fs1.body).slice(0, 200)}`);
  const fv1 = await verify(fresh.body.credential);
  check('upgrade: ... and verifies FAILED (suspended)', fv1.body.verified === false && fv1.body.checks?.[0]?.suspended === 'NOK', JSON.stringify(fv1.body).slice(0, 300));
  const fr1 = await reinstate(freshId);
  const fv2 = await verify(fresh.body.credential);
  check('upgrade: ... and OK again after reinstating', fr1.status === 201 && fv2.body.verified === true, JSON.stringify(fv2.body).slice(0, 300));

  const rv = await revoke(s.jwt.id);
  check('upgrade: revoking a legacy credential works', rv.status === 200, rv.status);
  await sleep(1500);
  const after = await verify(s.jwt.credential);
  check('upgrade: the legacy credential is now FAILED', after.body.statusCheck?.result === 'FAILED', JSON.stringify(after.body).slice(0, 300));
  const legacyAfter = await getList(legacyListId);
  check('upgrade: the legacy list stayed RevocationList2020 after the revoke', (legacyAfter.body.type || []).includes('RevocationList2020Credential') && !String(legacyAfter.body.credentialSubject?.encodedList).startsWith('u'), JSON.stringify(legacyAfter.body.type));
}

async function main() {
  const ctx = await setup();
  const out = {};

  // ---- issue every format
  const ldp1 = await issue(ctx, undefined);               // JSON-LD, VC 1.1 context supplied
  const ldp2 = await issue(ctx, 'ldp_vc', { v2: true });  // JSON-LD, VC 2.0
  const jwt = await issue(ctx, 'jwt_vc_json');
  const sd = await issue(ctx, 'vc+sd-jwt');
  check('issue: JSON-LD (v1 context supplied)', ldp1.status < 300, JSON.stringify(ldp1.body).slice(0, 300));
  check('issue: JSON-LD (v2 context)', ldp2.status < 300, JSON.stringify(ldp2.body).slice(0, 300));
  check('issue: JWT VC', jwt.status < 300, JSON.stringify(jwt.body).slice(0, 300));
  check('issue: SD-JWT VC', sd.status < 300, JSON.stringify(sd.body).slice(0, 300));

  const c1 = ldp1.body.credential;
  check('JSON-LD v1 request is upgraded to VC 2.0 (context replaced, dates renamed)', JSON.stringify(c1['@context']).includes('credentials/v2') && !JSON.stringify(c1['@context']).includes('credentials/v1') && c1.validFrom && !c1.issuanceDate, JSON.stringify({ ctx: c1['@context'], validFrom: c1.validFrom, issuanceDate: c1.issuanceDate }).slice(0, 300));
  const c1rev = entryOf(c1.credentialStatus);
  check('JSON-LD revocation entry is a BitstringStatusListEntry with purpose and URL', c1rev?.type === 'BitstringStatusListEntry' && c1rev?.statusPurpose === 'revocation' && /^https?:\/\//.test(c1rev?.statusListCredential), JSON.stringify(c1.credentialStatus));
  const jp = jwtParts(jwt.body.credential).payload;
  check('JWT VC carries the Bitstring entry and VC 2.0', entryOf((jp.vc || jp).credentialStatus)?.type === 'BitstringStatusListEntry' && JSON.stringify((jp.vc || jp)['@context']).includes('credentials/v2'), JSON.stringify((jp.vc || jp).credentialStatus));
  const sp = jwtParts(sd.body.credential.split('~')[0]).payload;
  check('SD-JWT carries status.status_list {idx, uri} in plain text', Number.isInteger(sp.status?.status_list?.idx) && /\/credentials\/status-list\/.+\/token$/.test(sp.status?.status_list?.uri || ''), JSON.stringify(sp.status));
  check('SD-JWT also keeps the W3C credentialStatus (earlier verifiers)', entryOf(sp.credentialStatus)?.type === 'BitstringStatusListEntry', JSON.stringify(sp.credentialStatus));

  // ---- mdoc takes no list position
  const holder = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
  const before = psql(`select count(*) from "StatusListAllocations"`);
  const mdoc = await post(`${CRED}/credentials/issue`, { ...credBody(ctx.issuer, ctx.subject, ctx.schemaId, ctx.version), format: 'mso_mdoc',
    docType: 'org.example.degree', namespaces: { 'org.example.degree': { grade: '9.23' } }, holderJwk: holder });
  check('issue: mdoc', mdoc.status < 300, JSON.stringify(mdoc.body).slice(0, 300));
  check('mdoc takes no status list position', psql(`select count(*) from "StatusListAllocations"`) === before, `${before} -> ${psql('select count(*) from "StatusListAllocations"')}`);

  // ---- verify all (not revoked)
  for (const [name, c] of [['JSON-LD v1 request', ldp1.body.credential], ['JSON-LD v2', ldp2.body.credential], ['JWT VC', jwt.body.credential], ['SD-JWT VC', sd.body.credential]]) {
    const v = await verify(c);
    const ck = v.body.checks?.[0] || {};
    check(`verify ${name}: verified, proof OK, status OK, started`, v.body.verified === true && ck.proof === 'OK' && v.body.statusCheck?.result === 'OK' && ck.validFrom === 'OK', JSON.stringify(v.body).slice(0, 500));
  }
  const vm = await verify(mdoc.body.credential);
  check('verify mdoc: NOT_CHECKED / UNSUPPORTED_FORMAT, accepted with a warning', vm.body.statusCheck?.result === 'NOT_CHECKED' && vm.body.statusCheck.details?.[0]?.reason === 'UNSUPPORTED_FORMAT' && vm.body.verified === true, JSON.stringify(vm.body).slice(0, 400));

  // ---- publishing: W3C list and IETF token
  const entry = c1rev;
  const listId = listIdOfEntry(entry);
  const idx = Number(entry.statusListIndex);
  const list = await getList(listId);
  const etag1 = list.headers.get('etag');
  check('publish: list is public and BitstringStatusListCredential on the VC 2.0 context', list.status === 200 && list.body.type?.includes('BitstringStatusListCredential') && list.body['@context']?.includes('https://www.w3.org/ns/credentials/v2'), `${list.status}`);
  check('publish: list has ttl (ms), >= 131072 positions, multibase "u" encoding', list.body.credentialSubject?.ttl === 300000 && String(list.body.credentialSubject.encodedList).startsWith('uH4sI') && gunzipSync(Buffer.from(list.body.credentialSubject.encodedList.slice(1), 'base64url')).length * 8 >= 131072, JSON.stringify(list.body.credentialSubject).slice(0, 200));
  check('publish: Cache-Control aligned with ttl, ETag present', list.headers.get('cache-control') === 'max-age=300' && !!etag1, `${list.headers.get('cache-control')} ${etag1}`);
  const cond = await j(`${CRED}/credentials/status-list/${encodeURIComponent(listId)}`, { headers: { 'if-none-match': etag1 } });
  check('publish: If-None-Match with the current ETag answers 304', cond.status === 304, cond.status);
  check('publish: the bit of a live credential is 0', w3cBit(list.body.credentialSubject.encodedList, idx) === 0);
  const tok = await getToken(listId);
  const tp = jwtParts(tok.body);
  check('publish: token is statuslist+jwt with the required claims', tok.status === 200 && tok.headers.get('content-type')?.startsWith('application/statuslist+jwt') && tp.header.typ === 'statuslist+jwt' && tp.payload.status_list?.bits === 2 && tp.payload.ttl === 300 && tp.payload.exp - tp.payload.iat === 86400 && /\/token$/.test(tp.payload.sub), JSON.stringify({ h: tp.header, p: { ...tp.payload, status_list: undefined } }).slice(0, 400));
  check('publish: token Cache-Control and ETag', tok.headers.get('cache-control') === 'max-age=300' && !!tok.headers.get('etag'), `${tok.headers.get('cache-control')}`);
  check('publish: token bit (LSB-first) is 0 for a live credential', ietfBit(tp.payload.status_list.lst, idx) === 0);
  check('publish: unknown list is 404', (await getList('did:rcw:does-not-exist')).status === 404 && (await getToken('did:rcw:does-not-exist')).status === 404);
  const reqCookie = await j(`${CRED}/credentials/status-list/${encodeURIComponent(listId)}`, { headers: { cookie: 'a=b', authorization: 'Bearer x' } });
  check('publish: no login needed, no cookie set', reqCookie.status === 200 && !reqCookie.headers.get('set-cookie'));

  // ---- revoke
  const ldpId = ldp1.body.credential.id;
  const rev = await revoke(ldpId);
  check('revoke: request succeeds', rev.status === 200, rev.status);
  await sleep(1000);
  const afterList = await getList(listId);
  check('revoke: the published list bit is now 1, its neighbours 0', w3cBit(afterList.body.credentialSubject.encodedList, idx) === 1 && w3cBit(afterList.body.credentialSubject.encodedList, (idx + 1) % 131072) === 0 && w3cBit(afterList.body.credentialSubject.encodedList, (idx + 131071) % 131072) === 0);
  check('revoke: the ETag changed', afterList.headers.get('etag') !== etag1, `${etag1} -> ${afterList.headers.get('etag')}`);
  const tok2 = await getToken(listId); const tp2 = jwtParts(tok2.body);
  check('revoke: the IETF token shows the same revocation (LSB-first)', ietfBit(tp2.payload.status_list.lst, idx) === 1 && ietfBit(tp2.payload.status_list.lst, idx ^ 1) === 0, `bit ${ietfBit(tp2.payload.status_list.lst, idx)}`);
  const vr = await verify(ldp1.body.credential);
  check('revoke: verify says FAILED, verified=false, reason REVOKED, signature still OK', vr.body.verified === false && vr.body.statusCheck.result === 'FAILED' && vr.body.checks[0].proof === 'OK' && vr.body.statusCheck.details.some((d) => d.reason === 'REVOKED'), JSON.stringify(vr.body).slice(0, 400));
  check('revoke: verify-by-id is FAILED too', (await verifyById(ldpId)).body.statusCheck?.result === 'FAILED');
  check('revoke: the pending marker is cleared (synced)', psql(`select "statusListSynced" from "VerifiableCredentials" where id='${ldpId}'`) === 't', psql(`select "statusListSynced" from "VerifiableCredentials" where id='${ldpId}'`));
  const revSd = await revoke(idOf(sd));
  await sleep(1000);
  const vsd = await verify(sd.body.credential);
  check('revoke: an SD-JWT is FAILED through status.status_list', vsd.body.statusCheck?.result === 'FAILED', JSON.stringify(vsd.body).slice(0, 300));

  // ---- tamper with the status position: signature must break
  const tampered = JSON.parse(JSON.stringify(ldp2.body.credential));
  const tEntry = entryOf(tampered.credentialStatus);
  tEntry.statusListIndex = String((Number(tEntry.statusListIndex) + 1) % 131072);
  const vt = await verify(tampered);
  check('tamper: changing statusListIndex breaks the signature (it is signed)', vt.body.checks?.[0]?.proof === 'NOK' && vt.body.verified === false, JSON.stringify(vt.body).slice(0, 300));

  // ---- not yet valid
  const future = await issue(ctx, 'ldp_vc', { v2: true, validFrom: new Date(Date.now() + 3600e3).toISOString() });
  const vf = await verify(future.body.credential);
  check('dates: a credential that starts in the future is not verified (validFrom NOK)', vf.body.verified === false && vf.body.checks?.[0]?.validFrom === 'NOK', JSON.stringify(vf.body).slice(0, 300));

  // ---- SD-JWT reserved claim collision
  const clashBody = credBody(ctx.issuer, ctx.subject, ctx.schemaId, ctx.version); clashBody.credential.credentialSubject.status = { status_list: { idx: 0, uri: 'http://evil' } };
  const clash2 = await post(`${CRED}/credentials/issue`, { ...clashBody, format: 'vc+sd-jwt', vct: 'x' });
  check('security: a subject claim named "status" is refused for SD-JWT (400)', clash2.status === 400, `${clash2.status} ${JSON.stringify(clash2.body).slice(0, 200)}`);


  // =================================================== C2: suspension and reinstatement
  const mk = async (format, opts) => { const r = await issue(ctx, format, opts); return { r, cred: r.body.credential, id: idOf(r) }; };
  const ld = await mk('ldp_vc', { v2: true });
  const eRev = entryOf(ld.cred.credentialStatus);
  const eSus = entryOf(ld.cred.credentialStatus, 'suspension');
  check('C2 issue: a credential carries a revocation entry AND a suspension entry', Array.isArray(ld.cred.credentialStatus) && eRev?.statusPurpose === 'revocation' && eSus?.type === 'BitstringStatusListEntry' && eSus?.statusPurpose === 'suspension', JSON.stringify(ld.cred.credentialStatus));
  const susListId = listIdOfEntry(eSus), revListId = listIdOfEntry(eRev);
  const susIdx = Number(eSus.statusListIndex), revIdx2 = Number(eRev.statusListIndex);
  check('C2 issue: the two entries are in different lists', susListId !== revListId, susListId);
  const susList0 = await getList(susListId);
  check('C2 publish: the suspension list is public, signed, statusPurpose suspension, same ttl and size', susList0.status === 200 && susList0.body.credentialSubject?.statusPurpose === 'suspension' && susList0.body.credentialSubject?.ttl === 300000 && String(susList0.body.credentialSubject.encodedList).startsWith('uH4sI') && gunzipSync(Buffer.from(susList0.body.credentialSubject.encodedList.slice(1), 'base64url')).length * 8 >= 131072 && typeof susList0.body.proof === 'object', JSON.stringify(susList0.body.credentialSubject).slice(0, 200));
  check('C2 publish: a suspension list has no IETF token (404): it would read as revoked', (await getToken(susListId)).status === 404);
  check('C2 publish: the revocation list is still a revocation list with its token', (await getList(revListId)).body.credentialSubject?.statusPurpose === 'revocation' && (await getToken(revListId)).status === 200);
  const jw = await mk('jwt_vc_json');
  const jwClaims = jwtParts(jw.cred).payload;
  check('C2 issue: a JWT VC carries both entries', !!entryOf((jwClaims.vc || jwClaims).credentialStatus, 'suspension') && !!entryOf((jwClaims.vc || jwClaims).credentialStatus), JSON.stringify((jwClaims.vc || jwClaims).credentialStatus));
  const sdc = await mk('vc+sd-jwt');
  const sdClaims = jwtParts(sdc.cred.split('~')[0]).payload;
  check('C2 issue: an SD-JWT keeps the IETF claim for revocation and carries the suspension entry in plain text', Number.isInteger(sdClaims.status?.status_list?.idx) && sdClaims.status.status_list.idx === Number(entryOf(sdClaims.credentialStatus).statusListIndex) && !!entryOf(sdClaims.credentialStatus, 'suspension'), JSON.stringify({ s: sdClaims.status, c: sdClaims.credentialStatus }).slice(0, 400));
  const mdId = psql(`select id from "VerifiableCredentials" where issuer='${ctx.issuer}' and format='mso_mdoc' limit 1`);
  check('C2 issue: an mdoc has no suspension position either', psql(`select "suspensionListIndex" is null from "VerifiableCredentials" where id='${mdId}'`) === 't');

  // ---- suspend (JSON-LD)
  check('C2 suspend: a reason code is required (400)', (await suspend(ld.id, {})).status === 400 && (await suspend(ld.id, { note: 'only a note' })).status === 400);
  check('C2 suspend: a code that is not on the list is refused (400)', (await suspend(ld.id, { reasonCode: 'MADE_UP' })).status === 400);
  check('C2 suspend: a code that belongs to another action is refused (400)', (await suspend(ld.id, { reasonCode: 'FRAUD' })).status === 400 && (await reinstate(ld.id, { reasonCode: 'UNDER_INVESTIGATION' })).status === 400);
  check('C2 suspend: a note over 500 characters is refused (400)', (await suspend(ld.id, { reasonCode: 'OTHER', note: 'n'.repeat(501) })).status === 400);
  check('C2 suspend: the 400 lists the allowed codes', /UNDER_INVESTIGATION/.test(JSON.stringify((await suspend(ld.id, {})).body)));
  // ---- the reason list lives in the database and is served to the front end
  const rs = await j(`${CRED}/credentials/status-reasons`);
  check('C2 reasons: GET status-reasons lists the three actions with code, label and description', rs.status === 200 && ['REVOKE', 'SUSPEND', 'REINSTATE'].every((a) => Array.isArray(rs.body[a]) && rs.body[a].length >= 5 && rs.body[a].every((r) => r.code && r.label && 'description' in r)), JSON.stringify(rs.body).slice(0, 300));
  check('C2 reasons: every action offers OTHER, and the codes are in display order', ['REVOKE', 'SUSPEND', 'REINSTATE'].every((a) => rs.body[a].some((r) => r.code === 'OTHER')) && rs.body.SUSPEND[0].code === 'UNDER_INVESTIGATION');
  const rsOne = await j(`${CRED}/credentials/status-reasons?action=Suspend`);
  check('C2 reasons: ?action= narrows the answer and ignores case', rsOne.status === 200 && JSON.stringify(Object.keys(rsOne.body)) === '["SUSPEND"]', JSON.stringify(rsOne.body).slice(0, 200));
  check('C2 reasons: an unknown action is 400', (await j(`${CRED}/credentials/status-reasons?action=delete`)).status === 400);
  check('C2 reasons: the table holds the seeded rows', psql(`select count(*) from "StatusReasons" where active`) === '16', psql(`select count(*) from "StatusReasons" where active`));
  const rc = await mk('ldp_vc', { v2: true });
  psql(`update "StatusReasons" set active=false where action='SUSPEND' and code='PENDING_DOCUMENTS'`);
  const off = await suspend(rc.id, { reasonCode: 'PENDING_DOCUMENTS' });
  const offList = await j(`${CRED}/credentials/status-reasons?action=suspend`);
  psql(`update "StatusReasons" set active=true where action='SUSPEND' and code='PENDING_DOCUMENTS'`);
  check('C2 reasons: switching a code off in the table refuses it at once (400) and hides it from the list', off.status === 400 && !offList.body.SUSPEND.some((r) => r.code === 'PENDING_DOCUMENTS'), `${off.status}`);
  psql(`insert into "StatusReasons"(action, code, label, "sortOrder") values ('SUSPEND', 'E2E_NEW_CODE', 'New code', 5)`);
  const added = await j(`${CRED}/credentials/status-reasons?action=suspend`);
  const addedUse = await suspend(rc.id, { reasonCode: 'E2E_NEW_CODE', note: 'added without a deployment' });
  const addedHist = (await history(rc.id)).body;
  psql(`delete from "StatusReasons" where code='E2E_NEW_CODE'`);
  await reinstate(rc.id, { reasonCode: 'ISSUE_RESOLVED' });
  check('C2 reasons: a row added to the table is offered first (sortOrder) and accepted, with no deployment', added.body.SUSPEND[0].code === 'E2E_NEW_CODE' && addedUse.status === 201 && addedHist.at(-1).reasonCode === 'E2E_NEW_CODE', `${addedUse.status}`);
  check('C2 suspend: nothing changed by the refused requests', psql(`select status from "VerifiableCredentials" where id='${ld.id}'`) === 'ISSUED');
  const etagS0 = susList0.headers.get('etag');
  const s1 = await suspend(ld.id);
  check('C2 suspend: ISSUED -> SUSPENDED', s1.status === 201 && s1.body.status === 'SUSPENDED' && s1.body.previousStatus === 'ISSUED' && s1.body.reasonCode === 'UNDER_INVESTIGATION' && s1.body.note === 'e2e check', `${s1.status} ${JSON.stringify(s1.body)}`);
  const susList1 = await getList(susListId);
  check('C2 suspend: the suspension list bit is 1, its neighbours 0', w3cBit(susList1.body.credentialSubject.encodedList, susIdx) === 1 && w3cBit(susList1.body.credentialSubject.encodedList, (susIdx + 1) % 131072) === 0 && w3cBit(susList1.body.credentialSubject.encodedList, (susIdx + 131071) % 131072) === 0);
  check('C2 suspend: the suspension list ETag changed (cached copies refresh)', susList1.headers.get('etag') !== etagS0);
  check('C2 suspend: the REVOCATION list bit is still 0', w3cBit((await getList(revListId)).body.credentialSubject.encodedList, revIdx2) === 0);
  const vS = await verify(ld.cred);
  const cS = vS.body.checks?.[0] || {};
  check('C2 verify: a suspended credential is FAILED / SUSPENDED, verified=false, signature still OK', vS.body.verified === false && vS.body.statusCheck?.result === 'FAILED' && cS.proof === 'OK' && cS.suspended === 'NOK' && cS.revoked === 'OK' && vS.body.statusCheck?.details?.some((d) => d.purpose === 'suspension' && d.reason === 'SUSPENDED'), JSON.stringify(vS.body).slice(0, 500));
  const vSid = await verifyById(ld.id);
  check('C2 verify: by id the stored state is SUSPENDED and it fails', vSid.body.status === 'SUSPENDED' && vSid.body.verified === false && vSid.body.checks?.[0]?.suspended === 'NOK', JSON.stringify(vSid.body).slice(0, 400));
  check('C2 suspend: the list update is recorded as done in the database', psql(`select "suspensionListSynced" from "VerifiableCredentials" where id='${ld.id}'`) === 't');
  const s2 = await suspend(ld.id);
  check('C2 suspend: suspending a suspended credential is refused (409)', s2.status === 409, `${s2.status} ${JSON.stringify(s2.body)}`);

  // ---- reinstate
  const r1 = await reinstate(ld.id);
  check('C2 reinstate: SUSPENDED -> ISSUED', r1.status === 201 && r1.body.status === 'ISSUED' && r1.body.previousStatus === 'SUSPENDED', `${r1.status} ${JSON.stringify(r1.body)}`);
  check('C2 reinstate: the suspension list bit is back to 0', w3cBit((await getList(susListId)).body.credentialSubject.encodedList, susIdx) === 0);
  const vR = await verify(ld.cred);
  check('C2 reinstate: the SAME credential verifies again (no reissue)', vR.body.verified === true && vR.body.statusCheck?.result === 'OK' && vR.body.checks[0].suspended === 'OK' && vR.body.checks[0].revoked === 'OK', JSON.stringify(vR.body).slice(0, 400));
  check('C2 reinstate: reinstating a credential that is not suspended is refused (409)', (await reinstate(ld.id)).status === 409);

  // ---- JWT and SD-JWT
  for (const [name, c] of [['JWT VC', jw], ['SD-JWT VC', sdc]]) {
    const a = await suspend(c.id);
    const v = await verify(c.cred);
    const [tList, tIdx] = psql(`select "statusListCredential", "statusListIndex" from "VerifiableCredentials" where id='${c.id}'`).split('|');
    const tokenValue = async () => ietfBit(jwtParts((await getToken(tList)).body).payload.status_list.lst, Number(tIdx));
    check(`C2 ${name}: the IETF token shows it as 2 (suspended) at once, from the database`, (await tokenValue()) === 2, `${await tokenValue()}`);
    check(`C2 ${name}: suspended -> FAILED / SUSPENDED`, a.status === 201 && v.body.verified === false && v.body.statusCheck?.result === 'FAILED' && v.body.checks[0].suspended === 'NOK', `${a.status} ${JSON.stringify(v.body).slice(0, 400)}`);
    const rIn = await reinstate(c.id);
    check(`C2 ${name}: reinstate answers with the same fields as suspend`, ['id', 'status', 'previousStatus', 'action', 'reasonCode', 'note'].every((k) => k in rIn.body), JSON.stringify(rIn.body));
    check(`C2 ${name}: the IETF token is back to 0 after reinstating`, (await tokenValue()) === 0);
    check(`C2 ${name}: verify by id is OK right after reinstating (the database decides)`, (await verifyById(c.id)).body.statusCheck?.result === 'OK');
    const v2 = await verify(c.cred);
    check(`C2 ${name}: reinstated -> verifies again`, v2.body.verified === true && v2.body.statusCheck?.result === 'OK', JSON.stringify(v2.body).slice(0, 400));
  }

  // ---- revocation is permanent
  await suspend(ld.id);
  const rvk = await revokeWith(ld.id, { reasonCode: 'OTHER', note: 'degree withdrawn' });
  check('C2 revoke: a suspended credential can be revoked', rvk.status === 201 && rvk.body.status === 'REVOKED' && rvk.body.previousStatus === 'SUSPENDED' && ['id', 'status', 'previousStatus', 'action', 'reasonCode', 'note'].every((k) => k in rvk.body), `${rvk.status} ${JSON.stringify(rvk.body)}`);
  await sleep(1000);
  check('C2 revoke: the revocation bit is on', w3cBit((await getList(revListId)).body.credentialSubject.encodedList, revIdx2) === 1);
  const back = await reinstate(ld.id);
  check('C2 permanence: a revoked credential can NOT be reinstated (409, "Revocation is permanent")', back.status === 409 && /Revocation is permanent/.test(JSON.stringify(back.body)), `${back.status} ${JSON.stringify(back.body)}`);
  check('C2 permanence: nor suspended again (409)', (await suspend(ld.id)).status === 409);
  const vRv = await verify(ld.cred);
  check('C2 permanence: it still verifies FAILED / REVOKED', vRv.body.verified === false && vRv.body.checks?.[0]?.revoked === 'NOK' && vRv.body.statusCheck.details.some((d) => d.reason === 'REVOKED'), JSON.stringify(vRv.body).slice(0, 400));
  check('C2 permanence: the revocation bit is still 1 after the refused requests', w3cBit((await getList(revListId)).body.credentialSubject.encodedList, revIdx2) === 1);
  check('C2 permanence: the database still says REVOKED', psql(`select status from "VerifiableCredentials" where id='${ld.id}'`) === 'REVOKED');

  // ---- history: why and when
  const hist = await history(ld.id);
  const acts = (hist.body || []).map((e) => e.action);
  check('C2 history: every change, oldest first', hist.status === 200 && JSON.stringify(acts) === JSON.stringify(['SUSPEND', 'REINSTATE', 'SUSPEND', 'REVOKE']), JSON.stringify(acts));
  check('C2 history: each entry says from/to, the reason code and when', (hist.body || []).every((e) => e.reasonCode && !('actor' in e) && e.fromStatus && e.toStatus && !isNaN(Date.parse(e.createdAt))) && hist.body[3].reasonCode === 'OTHER' && hist.body[3].note === 'degree withdrawn' && hist.body[3].fromStatus === 'SUSPENDED' && hist.body[3].toStatus === 'REVOKED', JSON.stringify(hist.body).slice(0, 500));
  check('C2 history: timestamps never go backwards', hist.body.every((e, i) => i === 0 || Date.parse(e.createdAt) >= Date.parse(hist.body[i - 1].createdAt)));
  const legacyDel = await issue(ctx, 'ldp_vc', { v2: true }); await revoke(legacyDel.body.credential.id);
  const hd = await history(legacyDel.body.credential.id);
  check('C2 history: the old DELETE route still revokes, and is recorded with reason code UNSPECIFIED', hd.body.length === 1 && hd.body[0].action === 'REVOKE' && hd.body[0].reasonCode === 'UNSPECIFIED' && hd.body[0].note === null, JSON.stringify(hd.body));
  const again = await revoke(legacyDel.body.credential.id);
  check('C2 history: revoking an already revoked credential is harmless and adds no entry', again.status === 200 && (await history(legacyDel.body.credential.id)).body.length === 1);
  check('C2 errors: an unknown credential is 404 for suspend, reinstate, revoke and history', (await suspend('did:rcw:nope')).status === 404 && (await reinstate('did:rcw:nope')).status === 404 && (await revokeWith('did:rcw:nope')).status === 404 && (await history('did:rcw:nope')).status === 404);
  const mdS = await suspend(mdId);
  check('C2 errors: an mdoc cannot be suspended (409, it has no suspension entry)', mdS.status === 409 && /without a suspension entry/.test(JSON.stringify(mdS.body)), `${mdS.status} ${JSON.stringify(mdS.body)}`);

  // ---- concurrency
  const racer = await mk('ldp_vc', { v2: true });
  const race = await Promise.all(Array.from({ length: 10 }, () => suspend(racer.id)));
  const won = race.filter((r) => r.status === 201).length, lost = race.filter((r) => r.status === 409).length;
  check('C2 concurrency: 10 identical suspend requests at once: exactly one succeeds, nine get 409', won === 1 && lost === 9, race.map((r) => r.status).join(','));
  check('C2 concurrency: and the history has exactly one entry', (await history(racer.id)).body.length === 1);
  const M = 20;
  const many = await Promise.all(Array.from({ length: M }, () => mk('ldp_vc', { v2: true })));
  await Promise.all(many.map((c) => suspend(c.id)));
  const bitOf = async (c) => { const e = entryOf(c.cred.credentialStatus, 'suspension'); return w3cBit((await getList(listIdOfEntry(e))).body.credentialSubject.encodedList, Number(e.statusListIndex)); };
  const allOn = await until(async () => (await Promise.all(many.map(bitOf))).every((b) => b === 1), 20000);
  check(`C2 concurrency: ${M} suspensions at once: every bit ends up on the list (none lost)`, allOn, (await Promise.all(many.map(bitOf))).join(''));
  await Promise.all(many.slice(0, M / 2).map((c) => reinstate(c.id)));
  const exactSet = await until(async () => { const b = await Promise.all(many.map(bitOf)); return b.slice(0, M / 2).every((x) => x === 0) && b.slice(M / 2).every((x) => x === 1); }, 20000);
  check(`C2 concurrency: reinstating ${M / 2} of them at once clears exactly those ${M / 2} bits and leaves the others`, exactSet, (await Promise.all(many.map(bitOf))).join(''));
  check('C2 concurrency: nothing is left pending in the database', psql(`select count(*) from "VerifiableCredentials" where "suspensionListSynced"=false and status in ('SUSPENDED','ISSUED') and "suspensionListIndex" is not null`) === '0');
  check('C2 concurrency: no two credentials share a suspension position', (() => { const k = many.map((c) => { const e = entryOf(c.cred.credentialStatus, 'suspension'); return listIdOfEntry(e) + '#' + e.statusListIndex; }); return new Set(k).size === k.length; })());
  check('C2 concurrency: positions in the suspension list are random, not 0,1,2,...', (() => { const k = many.map((c) => Number(entryOf(c.cred.credentialStatus, 'suspension').statusListIndex)).sort((a, b) => a - b); return JSON.stringify(k) !== JSON.stringify(k.map((_, i) => i)) && k[k.length - 1] > 1000; })());

  // ---- concurrency: many credentials issued and revoked at once
  const N = 40;
  const batch = await Promise.all(Array.from({ length: N }, () => issue(ctx, 'ldp_vc', { v2: true })));
  const ok = batch.filter((b) => b.status < 300);
  check(`concurrency: ${N} simultaneous issues succeed`, ok.length === N, `${ok.length}/${N}`);
  const rv = (b) => entryOf(b.body.credential.credentialStatus);
  const keys = ok.map((b) => `${listIdOfEntry(rv(b))}#${rv(b).statusListIndex}`);
  check('concurrency: no two credentials share a list position', new Set(keys).size === keys.length, `${new Set(keys).size} unique of ${keys.length}`);
  const idxs = ok.map((b) => Number(rv(b).statusListIndex)).sort((a, b) => a - b);
  check('concurrency: positions are random, not 0,1,2,...', JSON.stringify(idxs) !== JSON.stringify(idxs.map((_, i) => i)) && idxs[idxs.length - 1] > 1000, `${idxs.slice(0, 6)}...${idxs.slice(-2)}`);
  await Promise.all(ok.map((b) => revoke(b.body.credential.id)));
  await sleep(3000);
  const listIds = [...new Set(ok.map((b) => listIdOfEntry(rv(b))))];
  let allSet = true, missing = [];
  for (const lid of listIds) {
    const l = await getList(lid);
    for (const b of ok) if (listIdOfEntry(rv(b)) === lid && w3cBit(l.body.credentialSubject.encodedList, Number(rv(b).statusListIndex)) !== 1) { allSet = false; missing.push(rv(b).statusListIndex); }
  }
  check(`concurrency: all ${N} simultaneous revocations are on the published list (none lost)`, allSet, `missing ${missing}`);
  check('concurrency: every one is synced in the database', psql(`select count(*) from "VerifiableCredentials" where status='REVOKED' and "statusListSynced"=false and "statusListIndex" is not null`) === '0', psql(`select count(*) from "VerifiableCredentials" where status='REVOKED' and "statusListSynced"=false and "statusListIndex" is not null`));
  // permanence: on every list, the set bits are exactly the revoked credentials, no more, no fewer
  let exact = true, detail = [];
  for (const lid of listIds) {
    const l = await getList(lid); const raw = gunzipSync(Buffer.from(l.body.credentialSubject.encodedList.slice(1), 'base64url'));
    let setBits = 0; for (const byte of raw) for (let k = 0; k < 8; k++) setBits += (byte >> k) & 1;
    const revokedInDb = Number(psql(`select count(*) from "VerifiableCredentials" where status='REVOKED' and "statusListCredential"='${lid}'`));
    if (setBits !== revokedInDb) { exact = false; detail.push(`${lid}: ${setBits} bits vs ${revokedInDb} revoked`); }
  }
  check('permanence: on every list the set bits equal the revoked credentials exactly (nothing extra, nothing cleared)', exact, detail.join('; '));

  // ---- outage: identity-service down while revoking; the worker must catch up (SKIP_OUTAGE=1 skips it, ~70 s)
  if (!process.env.SKIP_OUTAGE) {
  const victim = await issue(ctx, 'ldp_vc', { v2: true });
  const vEntry = entryOf(victim.body.credential.credentialStatus); const vList = listIdOfEntry(vEntry); const vIdx = Number(vEntry.statusListIndex);
  const susVictim = await issue(ctx, 'ldp_vc', { v2: true });
  const svEntry = entryOf(susVictim.body.credential.credentialStatus, 'suspension'); const svList = listIdOfEntry(svEntry); const svIdx = Number(svEntry.statusListIndex);
  sh(`docker stop ${IDENT_CT}`);
  const outageSus = await suspend(susVictim.body.credential.id);
  check('C2 outage: suspending still succeeds while the signer is down', outageSus.status === 201, `${outageSus.status} ${JSON.stringify(outageSus.body).slice(0, 200)}`);
  check('C2 outage: it is recorded as pending in the database', psql(`select "suspensionListSynced" from "VerifiableCredentials" where id='${susVictim.body.credential.id}'`) === 'f');
  check('C2 outage: the published suspension list does not show it yet (honest window)', w3cBit((await getList(svList)).body.credentialSubject.encodedList, svIdx) === 0);
  const outageRev = await revoke(victim.body.credential.id);
  check('outage: the revoke request still succeeds while the signer is down', outageRev.status === 200, outageRev.status);
  check('outage: it is recorded as pending in the database', psql(`select "statusListSynced" from "VerifiableCredentials" where id='${victim.body.credential.id}'`) === 'f');
  const mid = await getList(vList);
  check('outage: the published list does not show it yet (honest window)', w3cBit(mid.body.credentialSubject.encodedList, vIdx) === 0);
  await sleep(26000); // longer than STATUS_SYNC_ALERT_AFTER_MS
  // the alert is written by a worker pass (every STATUS_SYNC_INTERVAL_MS), so wait for it instead of reading the log once
  const alerted = await until(() => Number(sh(`docker logs ${CRED_CT} 2>&1 | grep -c STATUS_SYNC_ALERT || true`)) > 0, 30000);
  check('outage: a stale-revocation alert was logged (STATUS_SYNC_ALERT)', alerted, 'no alert line');
  sh(`docker start ${IDENT_CT}`);
  for (let i = 0; i < 40; i++) { try { if ((await fetch(`${IDENT}/health`)).ok) break; } catch {} await sleep(2000); }
  await sleep(12000);
  const healed = await getList(vList);
  check('outage: after the signer returns the worker applies the revocation to the list', w3cBit(healed.body.credentialSubject.encodedList, vIdx) === 1, 'bit still 0');
  check('outage: and clears the pending marker', psql(`select "statusListSynced" from "VerifiableCredentials" where id='${victim.body.credential.id}'`) === 't');
  const svHealed = await until(async () => w3cBit((await getList(svList)).body.credentialSubject.encodedList, svIdx) === 1, 15000);
  check('C2 outage: after the signer returns the worker puts the suspension on the list', svHealed, 'bit still 0');
  check('C2 outage: and clears its pending marker', psql(`select "suspensionListSynced" from "VerifiableCredentials" where id='${susVictim.body.credential.id}'`) === 't');
  }

  fs.writeFileSync(OUT + 'main-out.json', JSON.stringify(out));
}

const t0 = Date.now();
try { await ({ 'seed-old': seedOld, 'post-upgrade': postUpgrade, main }[PHASE])(); }
catch (e) { check(`phase ${PHASE} ran to completion`, false, e.stack || e); }
const failed = results.filter((r) => !r.ok);
console.log(`\n${PHASE}: ${results.length - failed.length}/${results.length} passed in ${Math.round((Date.now() - t0) / 1000)}s`);
fs.writeFileSync(OUT + `result-${PHASE}.json`, JSON.stringify(results, null, 2));
process.exit(failed.length ? 1 : 0);
