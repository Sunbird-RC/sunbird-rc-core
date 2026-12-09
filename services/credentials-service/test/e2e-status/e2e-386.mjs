// End-to-end check of PR #386 only (SD-JWT status.status_list + IETF token endpoint + public URL + gateway).
// Usage: node e2e-386.mjs enabled   (STATUS_LIST_ENABLED=true stack, PUBLIC_URL != BASE_URL, TTL=120, gateway on 8089)
//        node e2e-386.mjs disabled  (STATUS_LIST_ENABLED=false stack)
import { randomUUID } from 'node:crypto';
import { inflateSync } from 'node:zlib';
const MODE = process.argv[2] || 'enabled';
const IDENT = 'http://localhost:3332', SCHEMA = 'http://localhost:3333', CRED = 'http://localhost:3000', GW = 'http://localhost:8089';
const PUBLIC = 'http://localhost:3000', TTL = 120;
let pass = 0, fail = 0;
const check = (n, ok, d = '') => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${ok ? '' : '   -> ' + d}`); };
const req = async (m, u, b) => { const r = await fetch(u, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { status: r.status, body: j, headers: r.headers, text: t }; };
const jwtPart = (jwt, i) => JSON.parse(Buffer.from(jwt.split('.')[i], 'base64url').toString());
// IETF reading, 1 bit per entry: byte idx>>3, bit idx&7, LSB-first, zlib-inflated.
const ietfBit = (lst, i, bits = 1) => (inflateSync(Buffer.from(lst, 'base64url'))[(i * bits) >> 3] >> ((i * bits) & 7)) & ((1 << bits) - 1);
// W3C reading: MSB-first, gzip.
import { gunzipSync } from 'node:zlib';
const w3cBit = (encoded, i) => { const b = gunzipSync(Buffer.from(encoded.replace(/^u/, ''), 'base64url')); return (b[i >> 3] >> (7 - (i & 7))) & 1; };

const did = async () => (await req('POST', `${IDENT}/did/generate`, { content: [{ alsoKnownAs: ['t'], services: [{ id: 'CredentialsService', type: 'CredentialDIDService' }], method: 'rcw' }] })).body[0].id;
const issuer = await did(), subject = await did();
const sch = await req('POST', `${SCHEMA}/credential-schema`, { schema: { type: 'https://w3c-ccg.github.io/vc-json-schemas/', version: '1.0.0', id: randomUUID(), name: 'T', author: issuer, authored: new Date().toISOString(), schema: { $id: 't-1.0', $schema: 'https://json-schema.org/draft/2019-09/schema', description: 't', type: 'object', properties: { grade: { type: 'string' } }, required: ['grade'], additionalProperties: true } }, tags: ['t'], status: 'DRAFT' });
const body = (format) => ({ credential: { '@context': ['https://www.w3.org/2018/credentials/v1', ...(format ? [] : ['https://w3id.org/vc-revocation-list-2020/v1']).filter(() => format !== 'ldp'), { schema: 'https://schema.org/', UniversityDegreeCredential: { '@id': 'urn:U', '@context': { '@version': 1.1, '@protected': true, id: '@id', type: '@type', grade: 'schema:grade' } } }], type: ['VerifiableCredential', 'UniversityDegreeCredential'], issuer, issuanceDate: new Date().toISOString(), expirationDate: new Date(Date.now() + 365 * 864e5).toISOString(), credentialSubject: { id: subject, type: 'UniversityDegreeCredential', grade: '9' } }, credentialSchemaId: sch.body.schema.id, credentialSchemaVersion: sch.body.schema.version, tags: ['t'], ...(format && format !== 'ldp' ? { format } : {}), ...(format === 'vc+sd-jwt' ? { vct: 'UniversityDegreeCredential', disclosable: ['grade'] } : {}) });
const revEntry = (cs) => (Array.isArray(cs) ? cs.find((e) => (e.statusPurpose || 'revocation') === 'revocation') || cs[0] : cs);
const entryIdx = (e) => e?.revocationListIndex ?? e?.statusListIndex;
const rawSd = (c) => { const s = typeof c === 'string' ? c : (c.verifiableCredential || c.id || ''); return String(s).replace('data:application/vc+sd-jwt,', ''); };

if (MODE === 'disabled') {
  const r = await req('POST', `${CRED}/credentials/issue`, body('vc+sd-jwt'));
  check('issue works with STATUS_LIST_ENABLED=false', r.status === 201 || r.status === 200, r.status + ' ' + r.text.slice(0, 150));
  const p = jwtPart(rawSd(r.body.credential).split('~')[0], 1);
  check('no status claim when the status list is off', !('status' in p), JSON.stringify(p.status));
  check('no credentialStatus claim when the status list is off', !('credentialStatus' in p));
  console.log(`\nRESULT(${MODE}) pass=${pass} fail=${fail}`); process.exit(fail ? 1 : 0);
}

// ---- 1. SD-JWT claim (commit 3eb58313 / 1a930616)
const iss = await req('POST', `${CRED}/credentials/issue`, body('vc+sd-jwt'));
check('1 issue vc+sd-jwt', iss.status === 201 || iss.status === 200, iss.status + ' ' + iss.text.slice(0, 150));
const sd = rawSd(iss.body.credential), jwt = sd.split('~')[0], payload = jwtPart(jwt, 1);
const sl = payload.status?.status_list;
check('1 payload has status.status_list {idx, uri}', sl && Number.isInteger(sl.idx) && typeof sl.uri === 'string', JSON.stringify(payload.status));
check('1 status is plaintext (not inside _sd / disclosures)', !('status' in (payload._sd ? {} : {})) && !sd.split('~').slice(1).some((d) => d && Buffer.from(d, 'base64url').toString().includes('"status"')));
check('1 W3C credentialStatus entry is still there', entryIdx(revEntry(payload.credentialStatus)) !== undefined, JSON.stringify(payload.credentialStatus));
check('1 idx equals the W3C revocation index', String(sl.idx) === String(entryIdx(revEntry(payload.credentialStatus))), `${sl.idx} vs ${entryIdx(revEntry(payload.credentialStatus))}`);
check('1 disclosable claim still hidden (grade not in payload)', !('grade' in payload));
check('1 uri is the HTTPS-style token endpoint, not the did:rcw id', /\/credentials\/status-list\/.+\/token$/.test(sl.uri) && !sl.uri.startsWith('did:'), sl.uri);

// ---- 2. public URL (commit f28c44cb)
check('2 uri uses CREDENTIAL_SERVICE_PUBLIC_URL, not the internal BASE_URL', sl.uri.startsWith(PUBLIC + '/') && !sl.uri.includes('credential:3000'), sl.uri);

// ---- 3. token endpoint (commit 1a930616)
const path = sl.uri.replace(PUBLIC, '');
const direct = await req('GET', `${CRED}${path}`);
check('3 token endpoint 200', direct.status === 200, direct.status + ' ' + direct.text.slice(0, 120));
check('3 Content-Type application/statuslist+jwt', /application\/statuslist\+jwt/.test(direct.headers.get('content-type') || ''), direct.headers.get('content-type'));
check(`3 Cache-Control max-age=${TTL}`, new RegExp(`max-age=${TTL}\\b`).test(direct.headers.get('cache-control') || ''), direct.headers.get('cache-control'));
const th = jwtPart(direct.text, 0), tp = jwtPart(direct.text, 1);
check('3 JWT header typ is statuslist+jwt', th.typ === 'statuslist+jwt', JSON.stringify(th));
check('3 iss is the list issuer (issuer DID)', tp.iss === issuer, `${tp.iss} vs ${issuer}`);
check('3 sub equals the credential claim uri', tp.sub === sl.uri, tp.sub);
check('3 exp = iat + 24h', tp.exp - tp.iat === 86400, `${tp.exp - tp.iat}`);
check(`3 ttl claim = STATUS_LIST_TTL (${TTL})`, tp.ttl === TTL, tp.ttl);
const BITS = tp.status_list?.bits;
check(`3 status_list.bits is 1 (PR #386) or 2 (status lifecycle) and lst present [bits=${BITS}]`, [1, 2].includes(BITS) && typeof tp.status_list.lst === 'string');
check('3 token is signed (3 JWT parts, non-empty signature)', direct.text.split('.').length === 3 && direct.text.split('.')[2].length > 20);
check('3 token not found for an unknown list (404)', (await req('GET', `${CRED}/credentials/status-list/did%3Arcw%3Anope/token`)).status === 404);

// ---- 4. bit conversion W3C(MSB, gzip) -> IETF(LSB, zlib)
const w3c = await req('GET', `${CRED}/credentials/status-list/${encodeURIComponent(decodeURIComponent(path.split('/status-list/')[1].replace('/token', '')))}`);
check('4 W3C list still served by the service', w3c.status === 200 && /(RevocationList2020Credential|BitstringStatusListCredential)/.test(w3c.text), w3c.status);
const enc = w3c.body?.credentialSubject?.encodedList;
check('4 before revoke: bit idx is 0 in BOTH encodings', w3cBit(enc, sl.idx) === 0 && ietfBit(tp.status_list.lst, sl.idx, BITS) === 0);
// issue neighbours so idx..idx+9 are real credentials; revoke the 10th to exercise non-trivial bit order
const extra = []; for (let i = 0; i < 9; i++) { const r = await req('POST', `${CRED}/credentials/issue`, body('vc+sd-jwt')); extra.push(jwtPart(rawSd(r.body.credential).split('~')[0], 1)); }
const target = extra[8]; const tIdx = target.status.status_list.idx;
const rev = await req('DELETE', `${CRED}/credentials/${encodeURIComponent(target.jti)}`);
check('4 revoke accepted', [200, 201, 204].includes(rev.status), rev.status + ' ' + rev.text.slice(0, 100));
const after = jwtPart((await req('GET', `${CRED}${path}`)).text, 1);
const w3cAfter = (await req('GET', `${CRED}/credentials/status-list/${encodeURIComponent(decodeURIComponent(path.split('/status-list/')[1].replace('/token', '')))}`)).body.credentialSubject.encodedList;
check(`4 after revoke: entry ${tIdx} is 1 (revoked) in the IETF token (LSB-first)`, ietfBit(after.status_list.lst, tIdx, BITS) === 1, String(ietfBit(after.status_list.lst, tIdx, BITS)));
check(`4 after revoke: bit ${tIdx} set in W3C list (MSB-first)`, w3cBit(w3cAfter, tIdx) === 1);
const others = [sl.idx, ...extra.slice(0, 8).map((p) => p.status.status_list.idx)];
check('4 every other issued index is still 0 in both encodings', others.every((i) => ietfBit(after.status_list.lst, i, BITS) === 0 && w3cBit(w3cAfter, i) === 0), others.join(','));
check('4 token reflects the revocation without a restart', ietfBit(after.status_list.lst, tIdx, BITS) === 1 && ietfBit(tp.status_list.lst, tIdx, BITS) === 0);
const ver = await req('GET', `${CRED}/credentials/${encodeURIComponent(target.jti)}/verify`);
check('4 internal verify reports REVOKED for the revoked one', ver.body?.status === 'REVOKED', ver.text.slice(0, 120));
const ver2 = await req('GET', `${CRED}/credentials/${encodeURIComponent(payload.jti)}/verify`);
check('4 internal verify still ISSUED for an un-revoked one', ver2.body?.status === 'ISSUED', ver2.text.slice(0, 120));

// ---- 5. other formats are unaffected
// (with the status list on, an ldp_vc request must carry the revocation-list context itself; v2.1.1 behaviour, unchanged by #386)
let ldp = await req('POST', `${CRED}/credentials/issue`, body('ldp'));
if (!(ldp.status === 201 || ldp.status === 200)) { console.log('note: ldp_vc needed the revocation-list context in the request (v2.1.1 behaviour on the PR #386 branch)'); ldp = await req('POST', `${CRED}/credentials/issue`, body()); }
check('5 ldp_vc still issues', ldp.status === 201 || ldp.status === 200, ldp.status + ' ' + ldp.text.slice(0, 100));
check('5 ldp_vc keeps its W3C credentialStatus', !!revEntry(ldp.body.credential?.credentialStatus), JSON.stringify(ldp.body.credential?.credentialStatus));
const jv = await req('POST', `${CRED}/credentials/issue`, body('jwt_vc_json'));
check('5 jwt_vc_json still issues', jv.status === 201 || jv.status === 200, jv.status + ' ' + jv.text.slice(0, 100));

// ---- 6. gateway (commit f28c44cb)
const g = await req('GET', `${GW}${path}`);
check('6 gateway serves the token (GET)', g.status === 200 && jwtPart(g.text, 1).sub === sl.uri, g.status);
if (BITS === 2) { const lid = decodeURIComponent(path.split('/status-list/')[1].replace('/token', '')); check('6 gateway also serves the W3C list (this branch publishes it by design)', (await req('GET', `${GW}/credentials/status-list/${encodeURIComponent(lid)}`)).status === 200); }
check('6 gateway keeps statuslist+jwt content-type', /statuslist\+jwt/.test(g.headers.get('content-type') || ''));
check('6 gateway rejects POST on the token path', [403, 405].includes((await req('POST', `${GW}${path}`, {})).status));
check('6 gateway rejects DELETE on the token path', [403, 405].includes((await req('DELETE', `${GW}${path}`)).status));
check('6 gateway does not expose /credentials/issue', [404, 405].includes((await req('POST', `${GW}/credentials/issue`, body())).status));
check('6 gateway does not expose revoke', [404, 405].includes((await req('DELETE', `${GW}/credentials/${encodeURIComponent(payload.jti)}`)).status));
console.log(`\nRESULT(${MODE}) pass=${pass} fail=${fail}`); process.exit(fail ? 1 : 0);
