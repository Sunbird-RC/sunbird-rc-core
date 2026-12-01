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
      expect(multibase.startsWith('uH4sI')).toBe(true); // 'u' + gzip magic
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

  describe('IETF Token Status List encoding (encodeStatusList)', () => {
    const bytesOf = (lst: string) => Array.from(inflateSync(Buffer.from(lst, 'base64url')));

    it('packs the least significant bit first: index 0 is 0x01, index 7 is 0x80, index 8 starts the second byte', () => {
      const list = new RevocationList({ length: 16 });
      list.setRevoked(0, true);
      list.setRevoked(7, true);
      list.setRevoked(8, true);
      expect(bytesOf(list.encodeStatusList())).toEqual([0x81, 0x01]);
      // the W3C encoding of the same bits is the other way round: index 0 is the left-most bit
      const w3c = new RevocationList({ length: 16 });
      w3c.setRevoked(0, true);
      expect(Array.from(w3c['bitstring'].bits)).toEqual([0x80, 0x00]);
    });

    it('matches the example in the IETF draft (1 bit per entry, statuses 1,0,0,1,1,1,0,1,1,1,0,0,0,1,0,1)', () => {
      // the draft's own lst value; deflate output differs between compressors, so compare the decoded bytes
      expect(bytesOf('eNrbuRgAAhcBXQ')).toEqual([0xb9, 0xa3]);
      const list = new RevocationList({ length: 16 });
      [1, 0, 0, 1, 1, 1, 0, 1, 1, 1, 0, 0, 0, 1, 0, 1].forEach((v, i) => list.setRevoked(i, v === 1));
      expect(bytesOf(list.encodeStatusList())).toEqual([0xb9, 0xa3]);
    });

    it('round trips: reading the encoded bytes LSB-first gives back every bit of a large list', () => {
      const list = new RevocationList({ length: 131072 });
      const set = [0, 1, 7, 8, 100, 4097, 65535, 131071];
      set.forEach((i) => list.setRevoked(i, true));
      const bytes = bytesOf(list.encodeStatusList());
      expect(bytes.length).toBe(131072 / 8);
      for (let i = 0; i < 131072; i++) {
        const bit = (bytes[i >> 3] >> (i & 7)) & 1;
        expect(bit === 1).toBe(set.includes(i));
      }
    });

    it('is base64url without padding and zlib (not gzip) compressed', () => {
      const lst = new RevocationList({ length: 64 }).encodeStatusList();
      expect(lst).not.toMatch(/[+/=]/);
      const raw = Buffer.from(lst, 'base64url');
      expect(raw[0]).toBe(0x78); // zlib header, not the gzip 1f 8b
    });

    it('does not change the stored list', () => {
      const list = new RevocationList({ length: 16 });
      list.setRevoked(3, true);
      list.encodeStatusList();
      expect(list.isRevoked(3)).toBe(true);
      expect(list.isRevoked(4)).toBe(false);
    });
  });
});

// The IETF Token Status List encoding (draft-ietf-oauth-status-list) reads
// bit `idx` from byte `idx >> 3`, bit `idx & 7`, counting from the LEAST
// significant bit — the opposite order from the RevocationList2020
// bitstring this class wraps. These tests pin the conversion down.
const ietfBitAt = (lst: string, idx: number): number => {
  const bytes = inflateSync(Buffer.from(lst, 'base64url'));
  return (bytes[idx >> 3] >> (idx & 7)) & 1;
};

describe('RevocationList — encodeStatusList (IETF Token Status List)', () => {
  it('sets exactly the revoked indices, LSB-first', () => {
    const list = new RevocationList({ length: 32 });
    list.setRevoked(0, true);
    list.setRevoked(5, true);
    list.setRevoked(9, true);
    list.setRevoked(31, true);

    const lst = list.encodeStatusList();

    for (const idx of [0, 5, 9, 31]) {
      expect(ietfBitAt(lst, idx)).toBe(1);
    }
    for (const idx of [1, 4, 6, 8, 10, 30]) {
      expect(ietfBitAt(lst, idx)).toBe(0);
    }
  });

  it('encodes an untouched list as all zeroes', () => {
    const list = new RevocationList({ length: 16 });
    const bytes = inflateSync(Buffer.from(list.encodeStatusList(), 'base64url'));
    expect(Array.from(bytes)).toEqual([0, 0]);
  });

  it('agrees with isRevoked at every index after a W3C encode/decode round-trip', async () => {
    const list = new RevocationList({ length: 64 });
    for (const idx of [3, 7, 8, 15, 16, 63]) {
      list.setRevoked(idx, true);
    }
    const decoded = await RevocationList.decode({
      encodedList: await list.encode(),
    });

    const lst = decoded.encodeStatusList();

    for (let idx = 0; idx < 64; idx++) {
      expect(ietfBitAt(lst, idx)).toBe(decoded.isRevoked(idx) ? 1 : 0);
    }
  });

  it('is not the W3C byte order: bit 0 lands on a different position', async () => {
    const list = new RevocationList({ length: 16 });
    list.setRevoked(0, true);

    // W3C RevocationList2020: MSB-first, so bit 0 is 0x80 in byte 0.
    const decoded = (await RevocationList.decode({
      encodedList: await list.encode(),
    })) as any;
    expect(decoded.bitstring.bits[0]).toBe(0x80);

    // IETF: LSB-first, so bit 0 is 0x01 in byte 0.
    const ietfBytes = inflateSync(
      Buffer.from(list.encodeStatusList(), 'base64url')
    );
    expect(ietfBytes[0]).toBe(0x01);
  });
});
