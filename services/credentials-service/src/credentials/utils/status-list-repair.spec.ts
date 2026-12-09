import { repairSignedList } from './status-list-repair';

describe('repairSignedList', () => {
  const real = { type: 'Ed25519Signature2020', proofValue: 'z123' };
  const SUITE = 'https://w3id.org/security/suites/ed25519-2020/v1';
  const V2 = 'https://www.w3.org/ns/credentials/v2';

  describe('proof as an array, [ {}, {real proof} ] (payload had a proof key when it was signed)', () => {
    it('becomes the real proof', () => {
      expect(repairSignedList({ proof: [{}, real], '@context': [V2, SUITE] }).proof).toEqual(real);
    });
    it('several real proofs stay a list, without the empty one', () => {
      const other = { type: 'JsonWebSignature2020', jws: 'x' };
      expect(repairSignedList({ proof: [{}, real, other] }).proof).toEqual([real, other]);
    });
    it('does not invent a proof when there is none', () => {
      const empty = { proof: [{}] };
      expect(repairSignedList(empty)).toBe(empty);
    });
  });

  describe('the suite context the signer adds before signing', () => {
    it('is appended when the stored copy lacks it (restores the document that was signed)', () => {
      expect(repairSignedList({ proof: real, '@context': [V2] })['@context']).toEqual([V2, SUITE]);
    });
    it('is not added twice', () => {
      expect(repairSignedList({ proof: real, '@context': [V2, SUITE] })['@context']).toEqual([V2, SUITE]);
    });
    it('uses the 2018 context for a 2018 proof, and nothing for an unknown proof type', () => {
      expect(repairSignedList({ proof: { type: 'Ed25519Signature2018' }, '@context': [V2] })['@context']).toEqual([
        V2,
        'https://w3id.org/security/suites/ed25519-2018/v1',
      ]);
      expect(repairSignedList({ proof: { type: 'SomethingElse' }, '@context': [V2] })['@context']).toEqual([V2]);
    });
    it('a single string context becomes a list with the suite context', () => {
      expect(repairSignedList({ proof: real, '@context': V2 })['@context']).toEqual([V2, SUITE]);
    });
    it('leaves a document with no @context alone', () => {
      expect(repairSignedList({ proof: real })).toEqual({ proof: real });
    });
  });

  it('returns an already-correct document untouched (same object)', () => {
    const ok = { proof: real, '@context': [V2, SUITE] };
    expect(repairSignedList(ok)).toBe(ok);
  });

  it('does not change the input, and tolerates missing input', () => {
    const list = { proof: [{}, real], '@context': [V2] };
    repairSignedList(list);
    expect(list).toEqual({ proof: [{}, real], '@context': [V2] });
    expect(repairSignedList(undefined as any)).toBeUndefined();
    expect(repairSignedList(null as any)).toBeNull();
  });
});
