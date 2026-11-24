// Two defects in how status lists were signed and stored, both invisible until
// a list's signature is actually verified:
//
//  1. The signer answers with `proof` as an array, [ {}, {the real proof} ], when
//     the payload it signs already carries a `proof` key (even an empty one).
//  2. The signer adds the signature suite's JSON-LD context to `@context` before
//     signing and returns that document. The list code stored its own copy
//     without the added context, so the stored document is not the one that was
//     signed and its signature cannot verify.
//
// New lists are signed without a proof key and store what the signer returns.
// This restores lists stored the old way, so they verify and are served in the
// form that was actually signed. Appending the context is deterministic: it
// recreates the document the signer saw.
const SUITE_CONTEXT: Record<string, string> = {
  Ed25519Signature2020: 'https://w3id.org/security/suites/ed25519-2020/v1',
  Ed25519Signature2018: 'https://w3id.org/security/suites/ed25519-2018/v1',
};

export function repairSignedList<T extends { proof?: any; '@context'?: any }>(signed: T): T {
  if (!signed || typeof signed !== 'object') return signed;
  let out: any = signed;

  const p = signed.proof;
  if (Array.isArray(p)) {
    const real = p.filter((x) => x && typeof x === 'object' && x.type);
    if (real.length) out = { ...out, proof: real.length === 1 ? real[0] : real };
  }

  const proof = Array.isArray(out.proof) ? out.proof[0] : out.proof;
  const suiteContext = SUITE_CONTEXT[proof?.type];
  if (suiteContext && out['@context'] !== undefined) {
    const ctx = [].concat(out['@context']);
    if (!ctx.includes(suiteContext)) out = { ...out, '@context': [...ctx, suiteContext] };
  }
  return out;
}
