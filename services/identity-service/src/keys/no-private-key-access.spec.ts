import * as fs from 'fs';
import * as path from 'path';

// Private keys must never be loaded into, stored by, or read by identity-service.
// Exempt: the test-only in-memory provider (src/keys/testing) and the KEY_PROVIDER=vault-kv provider (the default),
// which by design signs with keys stored in Vault KV, as v2.1 did.
const ROOT = path.resolve(__dirname, '..');
const ALLOWED = [path.join('keys', 'testing'), path.join('keys', 'providers', 'vault-kv.provider.ts')];
const FORBIDDEN = /readPvtKey|writePvtKey|mergePvtKey|privateKeyMultibase|privateKeyBase58|privateKeyPem|privateKeyJwk|extractable:\s*true/;

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) files.push(...walk(p));
    else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) files.push(p);
  }
  return files;
}

describe('guard: no private key material in runtime code', () => {
  it('finds no private-key access in runtime code', () => {
    const offenders = walk(ROOT)
      .filter((f) => !ALLOWED.some((a) => path.relative(ROOT, f).startsWith(a)))
      .filter((f) => FORBIDDEN.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(ROOT, f));
    expect(offenders).toEqual([]);
  });
});
