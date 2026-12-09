import { inflateSync } from 'zlib';
import { RevocationList } from './revocation-list.helper';

describe('RevocationList', () => {
  it('creates a list with default length 100000', () => {
    const list = new RevocationList();
    expect(list.isRevoked(0)).toBe(false);
  });

  it('creates a list with custom length', () => {
    const list = new RevocationList({ length: 100 });
    expect(list.isRevoked(0)).toBe(false);
  });

  describe('setRevoked / isRevoked', () => {
    it('marks an index as revoked and reads it back', () => {
      const list = new RevocationList({ length: 1000 });
      list.setRevoked(42, true);
      expect(list.isRevoked(42)).toBe(true);
    });

    it('marks an index as not revoked', () => {
      const list = new RevocationList({ length: 1000 });
      list.setRevoked(42, true);
      list.setRevoked(42, false);
      expect(list.isRevoked(42)).toBe(false);
    });

    it('does not affect other indices', () => {
      const list = new RevocationList({ length: 1000 });
      list.setRevoked(10, true);
      expect(list.isRevoked(11)).toBe(false);
      expect(list.isRevoked(9)).toBe(false);
    });

    it('throws TypeError when revoked is not a boolean', () => {
      const list = new RevocationList({ length: 1000 });
      expect(() => list.setRevoked(0, 'true' as any)).toThrow(TypeError);
      expect(() => list.setRevoked(0, 1 as any)).toThrow(TypeError);
      expect(() => list.setRevoked(0, null as any)).toThrow(TypeError);
    });

    it('handles multiple revocations independently', () => {
      const list = new RevocationList({ length: 10000 });
      list.setRevoked(0, true);
      list.setRevoked(9999, true);
      list.setRevoked(5000, true);

      expect(list.isRevoked(0)).toBe(true);
      expect(list.isRevoked(9999)).toBe(true);
      expect(list.isRevoked(5000)).toBe(true);
      expect(list.isRevoked(1)).toBe(false);
      expect(list.isRevoked(4999)).toBe(false);
    });
  });

  describe('encode / decode round-trip', () => {
    it('round-trips revoked and unrevoked indices through encode/decode', async () => {
      const list = new RevocationList({ length: 1000 });
      list.setRevoked(10, true);
      list.setRevoked(500, true);

      const encoded = await list.encode();
      const decoded = await RevocationList.decode({ encodedList: encoded });

      expect(decoded.isRevoked(10)).toBe(true);
      expect(decoded.isRevoked(500)).toBe(true);
      expect(decoded.isRevoked(0)).toBe(false);
      expect(decoded.isRevoked(11)).toBe(false);
      expect(decoded.isRevoked(999)).toBe(false);
    });
  });

  describe('multibase encoding (Bitstring Status List)', () => {
    it('encodeMultibase is "u" + the legacy encoding, and both decode to the same bits', async () => {
      const list = new RevocationList({ length: 1000 });
      list.setRevoked(7, true);
      const legacy = await list.encode();
      const multibase = await list.encodeMultibase();
      expect(multibase).toBe('u' + legacy);
      expect(multibase.startsWith('uH4sI')).toBe(true);
      for (const encodedList of [legacy, multibase]) {
        const decoded = await RevocationList.decode({ encodedList });
        expect(decoded.isRevoked(7)).toBe(true);
        expect(decoded.isRevoked(8)).toBe(false);
        expect(decoded.length).toBe(1000 + (8 - (1000 % 8)) % 8);
      }
    });

    it('a gzip stream never starts with the multibase label, so the first character is enough to tell the formats apart', async () => {
      for (const length of [8, 1000, 131072]) {
        const legacy = await new RevocationList({ length }).encode();
        expect(legacy.startsWith('u')).toBe(false);
      }
    });

    it('a value with another multibase label is not decodable (the caller treats it as an unreadable list)', async () => {
      const legacy = await new RevocationList({ length: 64 }).encode();
      await expect(RevocationList.decode({ encodedList: 'z' + legacy })).rejects.toThrow();
    });
  });

  describe('IETF Token Status List, 2 bits (encodeStatusList2Bit)', () => {
    const bytesOf = (lst: string) => Array.from(inflateSync(Buffer.from(lst, 'base64url')));
    const valueAt = (bytes: number[], i: number) => (bytes[(i * 2) >> 3] >> ((i * 2) & 7)) & 3;

    it('writes 0 valid, 1 revoked, 2 suspended, LSB first, 2 bits per index', () => {
      const list = new RevocationList({ length: 16 });
      list.setRevoked(0, true);
      const bytes = bytesOf(list.encodeStatusList2Bit([1, 5]));
      expect(bytes.length).toBe(4);
      expect([0, 1, 2, 3, 4, 5, 6].map((i) => valueAt(bytes, i))).toEqual([1, 2, 0, 0, 0, 2, 0]);
    });

    it('revocation wins when an index is both revoked and suspended', () => {
      const list = new RevocationList({ length: 8 });
      list.setRevoked(3, true);
      expect(valueAt(bytesOf(list.encodeStatusList2Bit([3])), 3)).toBe(1);
    });

    it('ignores suspended indexes outside the list and round trips a large list', () => {
      const list = new RevocationList({ length: 131072 });
      list.setRevoked(131071, true);
      const bytes = bytesOf(list.encodeStatusList2Bit([0, 99999, 999999, -1]));
      expect(bytes.length).toBe(131072 / 4);
      expect([0, 99999, 131071, 5].map((i) => valueAt(bytes, i))).toEqual([2, 2, 1, 0]);
    });
  });
});
