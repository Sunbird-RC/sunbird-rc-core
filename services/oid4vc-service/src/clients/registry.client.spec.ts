import { of } from 'rxjs';
import { RegistryClient } from './registry.client';
import { SubjectNotAttestedError } from '../claims/claim-source.interface';

// Attested-only issuance: with REGISTRY_REQUIRED_ATTESTATIONS set, a record is
// issued from only while every listed attestation policy has an approved entry.
//
// The record shapes below are what the registry's search returns: each policy is
// an array field named after it, one entry per attestation request, and an entry
// moves to INVALID when the data it approved is changed.
describe('RegistryClient attestation check', () => {
  const ORIGINAL_ENV = process.env;

  const approved = { osid: 'a1', _osState: 'PUBLISHED' };
  const pending = { osid: 'a2', _osState: 'ATTESTATION_REQUESTED' };
  const cancelled = { osid: 'a3', _osState: 'INVALID' };

  beforeEach(() => {
    process.env = {
      ...ORIGINAL_ENV,
      REGISTRY_BASE_URL: 'http://registry:8081',
      REGISTRY_SUBJECT_ENTITY: 'Learner',
      REGISTRY_SUBJECT_KEY: 'mobile',
      REGISTRY_RELATED_ENTITIES: 'Marksheet:year',
    };
    delete process.env.REGISTRY_REQUIRED_ATTESTATIONS;
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
  });

  /** A client whose registry answers each entity's search with the given rows. */
  const clientWith = (rows: Record<string, Record<string, any>[]>) => {
    const http = {
      post: jest.fn((url: string) => {
        const entity = decodeURIComponent(url.split('/api/v1/')[1].split('/')[0]);
        return of({ data: rows[entity] ?? [] });
      }),
    };
    return new RegistryClient(http as any);
  };

  it('uses records as they stand when nothing is required, as before this setting', async () => {
    const learner = { mobile: '9000000001', name: 'A' };
    const { subject } = await clientWith({ Learner: [learner] }).subjectSources('9000000001');
    expect(subject).toEqual(learner);
  });

  it('issues from a subject whose required attestation is approved', async () => {
    process.env.REGISTRY_REQUIRED_ATTESTATIONS = 'Learner.marksAttestation';
    // An earlier approval that was cancelled does not count against a later one.
    const learner = { mobile: '9000000001', marksAttestation: [cancelled, approved] };
    const { subject } = await clientWith({ Learner: [learner] }).subjectSources('9000000001');
    expect(subject).toEqual(learner);
  });

  it.each([
    ['never requested', {}],
    ['still pending', { marksAttestation: [pending] }],
    ['cancelled because the data changed', { marksAttestation: [cancelled] }],
  ])('refuses a subject whose attestation is %s', async (_label, extra) => {
    process.env.REGISTRY_REQUIRED_ATTESTATIONS = 'Learner.marksAttestation';
    const client = clientWith({ Learner: [{ mobile: '9000000001', ...extra }] });

    const err = await client.subjectSources('9000000001').catch((e) => e);
    expect(err).toBeInstanceOf(SubjectNotAttestedError);
    expect(err.policies).toEqual(['marksAttestation']);
  });

  it('requires every policy listed for an entity, and names the ones missing', async () => {
    process.env.REGISTRY_REQUIRED_ATTESTATIONS = 'Learner.marksAttestation, Learner.idAttestation';
    const client = clientWith({ Learner: [{ mobile: '9000000001', marksAttestation: [approved] }] });

    const err = await client.subjectSources('9000000001').catch((e) => e);
    expect(err.policies).toEqual(['idAttestation']);
  });

  it('skips unapproved related records, using the newest approved one', async () => {
    process.env.REGISTRY_REQUIRED_ATTESTATIONS = 'Marksheet.marksAttestation';
    const client = clientWith({
      Learner: [{ mobile: '9000000001' }],
      Marksheet: [
        { year: 2026, marksAttestation: [pending] },
        { year: 2025, marksAttestation: [approved] },
        { year: 2024, marksAttestation: [approved] },
      ],
    });

    const { sources } = await client.subjectSources('9000000001');
    expect(sources[1]).toEqual({ entity: 'Marksheet', record: expect.objectContaining({ year: 2025 }) });
  });

  it('leaves a related entity empty when none of its records is approved', async () => {
    process.env.REGISTRY_REQUIRED_ATTESTATIONS = 'Marksheet.marksAttestation';
    const client = clientWith({
      Learner: [{ mobile: '9000000001' }],
      Marksheet: [{ year: 2026, marksAttestation: [cancelled] }],
    });

    const { sources } = await client.subjectSources('9000000001');
    expect(sources[1].record).toBeUndefined();
  });

  it('refuses to start on a requirement for an entity it never reads', () => {
    process.env.REGISTRY_REQUIRED_ATTESTATIONS = 'learner.marksAttestation,Learner.idAttestation';
    expect(() => clientWith({})).toThrow(/names learner, which is neither/);
  });

  it('refuses to start on an entry that is not Entity.policy', () => {
    process.env.REGISTRY_REQUIRED_ATTESTATIONS = 'marksAttestation,Learner.idAttestation,Learner.';
    expect(() => clientWith({})).toThrow(/must be Entity.policy; not: marksAttestation, Learner\./);
  });

  it('starts despite a bad setting when no registry is configured, as nothing is read', () => {
    delete process.env.REGISTRY_BASE_URL;
    process.env.REGISTRY_REQUIRED_ATTESTATIONS = 'marksAttestation,nobody.policy';
    expect(() => clientWith({})).not.toThrow();
  });

  it('names a policy listed twice only once', async () => {
    process.env.REGISTRY_REQUIRED_ATTESTATIONS = 'Learner.marksAttestation,Learner.marksAttestation';
    const err = await clientWith({ Learner: [{ mobile: '9000000001' }] })
      .subjectSources('9000000001')
      .catch((e) => e);
    expect(err.policies).toEqual(['marksAttestation']);
  });

  it('treats an entity named like an object property as an ordinary name', async () => {
    // Keys come from configuration; a plain object would resolve these to its
    // prototype instead of to a requirement.
    process.env.REGISTRY_SUBJECT_ENTITY = 'constructor';
    process.env.REGISTRY_REQUIRED_ATTESTATIONS = 'constructor.marksAttestation';
    const err = await clientWith({ constructor: [{ mobile: '9000000001' }] })
      .subjectSources('9000000001')
      .catch((e) => e);
    expect(err).toBeInstanceOf(SubjectNotAttestedError);
  });

  it('starts with a valid setting naming the subject and a related entity', () => {
    process.env.REGISTRY_REQUIRED_ATTESTATIONS = 'Learner.marksAttestation,Marksheet.marksAttestation';
    expect(() => clientWith({})).not.toThrow();
  });
});
