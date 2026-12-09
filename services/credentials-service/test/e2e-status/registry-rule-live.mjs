// Applies the Java registry's verify rule to REAL verify responses: every value in checks[0] must read "OK",
// and a top-level status, when present, must be ISSUED. Needs a stack with STATUS_LIST_ENABLED=true.
import { randomUUID } from 'node:crypto';
const IDENT='http://localhost:3332',SCHEMA='http://localhost:3333',CRED='http://localhost:3000';
let pass=0,fail=0; const check=(n,ok,d='')=>{ok?pass++:fail++;console.log(`${ok?'PASS':'FAIL'}  ${n}${ok?'':'   -> '+d}`)};
const req=async(m,u,b)=>{const r=await fetch(u,{method:m,headers:{'content-type':'application/json'},body:b?JSON.stringify(b):undefined});const t=await r.text();let j;try{j=JSON.parse(t)}catch{j=t}return{status:r.status,body:j}};
const registry=(r)=>{let v=true; if(r.status!==undefined) v=r.status==='ISSUED'; if(r.errors) throw new Error('errors'); for(const c of r.checks||[]) for(const x of Object.values(c)){const t=typeof x==='boolean'?String(x):(typeof x==='object'?'':String(x)); if(t.toLowerCase()!=='ok') v=false;} return v;};
const did=async()=>(await req('POST',`${IDENT}/did/generate`,{content:[{alsoKnownAs:['t'],services:[{id:'CredentialsService',type:'CredentialDIDService'}],method:'rcw'}]})).body[0].id;
const issuer=await did(),subject=await did();
const sch=await req('POST',`${SCHEMA}/credential-schema`,{schema:{type:'https://w3c-ccg.github.io/vc-json-schemas/',version:'1.0.0',id:randomUUID(),name:'T',author:issuer,authored:new Date().toISOString(),schema:{$id:'t-1.0',$schema:'https://json-schema.org/draft/2019-09/schema',description:'t',type:'object',properties:{grade:{type:'string'}},required:['grade'],additionalProperties:true}},tags:['t'],status:'DRAFT'});
const body=(format)=>({credential:{'@context':['https://www.w3.org/2018/credentials/v1',{schema:'https://schema.org/',UniversityDegreeCredential:{'@id':'urn:U','@context':{'@version':1.1,'@protected':true,id:'@id',type:'@type',grade:'schema:grade'}}}],type:['VerifiableCredential','UniversityDegreeCredential'],issuer,issuanceDate:new Date().toISOString(),expirationDate:new Date(Date.now()+365*864e5).toISOString(),credentialSubject:{id:subject,type:'UniversityDegreeCredential',grade:'9'}},credentialSchemaId:sch.body.schema.id,credentialSchemaVersion:sch.body.schema.version,tags:['t'],...(format?{format}:{}),...(format==='vc+sd-jwt'?{vct:'UniversityDegreeCredential',disclosable:['grade']}:{})});
const idOf=(r)=>{const c=r.body.credential; if(typeof c==='object') return c.id; const raw=c.split('data:application/vc+jwt,').pop().split('~')[0]; return JSON.parse(Buffer.from(raw.split('.')[1],'base64url')).jti;};
const verify=(cred)=>req('POST',`${CRED}/credentials/verify`,{verifiableCredential:cred});
const byId=(id)=>req('GET',`${CRED}/credentials/${encodeURIComponent(id)}/verify`);
for(const [name,format] of [['ldp_vc',undefined],['jwt_vc_json','jwt_vc_json'],['vc+sd-jwt','vc+sd-jwt']]){
  const r=await req('POST',`${CRED}/credentials/issue`,body(format)); const id=idOf(r);
  const vb=await verify(r.body.credential), vi=await byId(id);
  const allStrings=(x)=>Object.values(x.body.checks[0]).every(v=>v==='OK'||v==='NOK');
  check(`${name}: valid -> body verify: registry rule TRUE, verified true, checks[0] only OK/NOK strings`, registry(vb.body)===true&&vb.body.verified===true&&allStrings(vb), JSON.stringify(vb.body).slice(0,300));
  check(`${name}: valid -> by-id verify: registry rule TRUE`, registry(vi.body)===true&&vi.body.verified===true&&allStrings(vi), JSON.stringify(vi.body).slice(0,300));
  check(`${name}: statusCheck is next to checks, with result/accepted/details`, vb.body.statusCheck?.result==='OK'&&vb.body.statusCheck.accepted===true&&Array.isArray(vb.body.statusCheck.details)&&!('statusDetails' in vb.body.checks[0])&&!('statusAccepted' in vb.body.checks[0])&&!('status' in vb.body.checks[0]));
  if(format!=='vc+sd-jwt'){ // suspend then reinstate then revoke
    const sus=await req('POST',`${CRED}/credentials/${encodeURIComponent(id)}/suspend`,{reasonCode:'OTHER',note:'t'});
    const vs=await byId(id); check(`${name}: suspended -> registry rule FALSE, verified false`, sus.status<300&&registry(vs.body)===false&&vs.body.verified===false&&vs.body.checks[0].suspended==='NOK', JSON.stringify(vs.body).slice(0,260));
    await req('POST',`${CRED}/credentials/${encodeURIComponent(id)}/reinstate`,{reasonCode:'ISSUE_RESOLVED'});
    const vr=await byId(id); check(`${name}: reinstated -> registry rule TRUE again`, registry(vr.body)===true, JSON.stringify(vr.body).slice(0,260));
  }
  const rv=await req('DELETE',`${CRED}/credentials/${encodeURIComponent(id)}`);
  const v2=await byId(id), v3=await verify(r.body.credential);
  check(`${name}: revoked -> by-id registry rule FALSE`, rv.status<300&&registry(v2.body)===false&&v2.body.verified===false&&v2.body.checks[0].revoked==='NOK', JSON.stringify(v2.body).slice(0,260));
  check(`${name}: revoked -> body verify registry rule FALSE`, registry(v3.body)===false&&v3.body.verified===false, JSON.stringify(v3.body).slice(0,260));
}
console.log(`\nRESULT pass=${pass} fail=${fail}`); process.exit(fail?1:0);
