import { ForbiddenException } from '@nestjs/common';
import { signContextFrom } from './sign-context';

describe('signContextFrom', () => {
  afterEach(() => {
    delete process.env.ENFORCE_KEY_AUTHORITY;
    delete process.env.AUTHORITY_CLAIM;
  });

  it('reads the authority as a string or a single-item array', () => {
    expect(signContextFrom({ user: { sub: 'u1', authority: 'gov-a' } })).toEqual({ actor: 'u1', authority: 'gov-a' });
    expect(signContextFrom({ user: { authority: ['gov-a'] } }).authority).toBe('gov-a');
    process.env.AUTHORITY_CLAIM = 'org';
    expect(signContextFrom({ user: { org: ' gov-b ' } }).authority).toBe('gov-b');
  });

  it('has no authority when the claim is absent or empty', () => {
    process.env.ENFORCE_KEY_AUTHORITY = 'true';
    expect(signContextFrom({}).authority).toBeUndefined();
    expect(signContextFrom({ user: { authority: [] } }).authority).toBeUndefined();
    expect(signContextFrom({ user: { authority: '' } }).authority).toBeUndefined();
  });

  it('ignores any other value, or refuses it when authority is enforced', () => {
    for (const authority of [['a', 'b'], { name: 'a' }, 42]) {
      delete process.env.ENFORCE_KEY_AUTHORITY;
      expect(signContextFrom({ user: { authority } }).authority).toBeUndefined();
      process.env.ENFORCE_KEY_AUTHORITY = 'true';
      expect(() => signContextFrom({ user: { authority } })).toThrow(ForbiddenException);
    }
  });
});
