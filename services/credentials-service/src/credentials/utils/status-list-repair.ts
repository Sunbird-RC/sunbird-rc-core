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
