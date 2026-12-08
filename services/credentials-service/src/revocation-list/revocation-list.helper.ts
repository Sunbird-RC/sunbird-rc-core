// @ts-ignore
import { Bitstring } from '@techsavvyash/bitstring';
import { gzipSync, gunzipSync, deflateSync } from 'zlib';

const MULTIBASE_BASE64URL = 'u';

type BitstringConstructorParam = {
  length?: number;
  buffer?: Uint8Array;
};

export class RevocationList {
  private bitstring: any;
  constructor({ length, buffer }: BitstringConstructorParam = {}) {
    this.bitstring = buffer
      ? new Bitstring({ buffer })
      : new Bitstring({ length: length ?? 100000 });
  }

  setRevoked(index, revoked) {
    if (typeof revoked !== 'boolean') {
      throw new TypeError('revoked must be a boolean.');
    }

    return this.bitstring.set(index, revoked);
  }

  isRevoked(index) {
    return this.bitstring.get(index);
  }

  get length(): number {
    return this.bitstring.length;
  }

  async encode() {
    return gzipSync(Buffer.from(this.bitstring.bits)).toString('base64url');
  }

  encodeStatusList() {
    const length = this.bitstring.length;
    const bytes = new Uint8Array(Math.ceil(length / 8));
    for (let i = 0; i < length; i++) {
      if (this.bitstring.get(i)) {
        bytes[i >> 3] |= 1 << (i & 7);
      }
    }
    return deflateSync(Buffer.from(bytes)).toString('base64url');
  }

  encodeStatusList2Bit(suspended: Iterable<number> = []) {
    const length = this.bitstring.length;
    const bytes = new Uint8Array(Math.ceil((length * 2) / 8));
    const put = (i: number, v: number) => {
      bytes[(i * 2) >> 3] |= v << ((i * 2) & 7);
    };
    for (const i of suspended) if (i >= 0 && i < length) put(i, 2);
    for (let i = 0; i < length; i++) {
      if (this.bitstring.get(i)) {
        bytes[(i * 2) >> 3] &= ~(3 << ((i * 2) & 7));
        put(i, 1);
      }
    }
    return deflateSync(Buffer.from(bytes)).toString('base64url');
  }

  async encodeMultibase() {
    return MULTIBASE_BASE64URL + (await this.encode());
  }

  static async decode({ encodedList }) {
    const raw = encodedList.startsWith(MULTIBASE_BASE64URL) ? encodedList.slice(1) : encodedList;
    const buffer = new Uint8Array(gunzipSync(Buffer.from(raw, 'base64url')));
    return new RevocationList({ buffer });
  }
}
