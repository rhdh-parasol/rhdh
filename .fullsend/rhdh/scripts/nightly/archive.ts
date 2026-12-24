// Random-access ZIP browsing. Only the directory and explicitly selected file
// are requested. No paths from the archive are written to disk.
import { crc32, inflateRawSync } from 'node:zlib';

export const limit = 4 * 1024 * 1024;
export type Member = {
  name: string;
  bytes: number;
  compressed: number;
  offset: number;
  flags: number;
  method: number;
  crc: number;
};
type FetchRange = (start: number, length: number) => Buffer;
const max32 = 0xffffffff;
function check(ok: boolean) {
  if (!ok) throw Error('Invalid, split or unsupported ZIP archive');
}

function parseEntry(data: Buffer, start: number) {
  check(data.readUInt32LE(start) === 0x02014b50);
  const flags = data.readUInt16LE(start + 8),
    method = data.readUInt16LE(start + 10),
    crc = data.readUInt32LE(start + 16);
  let compressed = data.readUInt32LE(start + 20),
    bytes = data.readUInt32LE(start + 24),
    offset = data.readUInt32LE(start + 42);
  const filename = start + 46,
    extra = filename + data.readUInt16LE(start + 28),
    end = extra + data.readUInt16LE(start + 30);
  const next = end + data.readUInt16LE(start + 32);
  check(next <= data.length && data.readUInt16LE(start + 34) === 0);
  const name = data.toString('utf8', filename, extra);
  // ZIP64 stores only the values whose 32-bit fields overflowed, in this order.
  if ([bytes, compressed, offset].includes(max32)) {
    let found = false;
    for (let i = extra; i + 4 <= end; ) {
      const id = data.readUInt16LE(i),
        length = data.readUInt16LE(i + 2);
      i += 4;
      check(i + length <= end);
      if (id === 1) {
        const values = data.subarray(i, i + length);
        let index = 0;
        const read64 = () => Number(values.readBigUInt64LE(index++ * 8));
        if (bytes === max32) bytes = read64();
        if (compressed === max32) compressed = read64();
        if (offset === max32) offset = read64();
        found = true;
        break;
      }
      i += length;
    }
    check(found);
  }
  return {
    member: { name, flags, method, offset, crc, compressed, bytes },
    next,
  };
}

export class Archive {
  size: number;
  transferred = 0;
  fetch: FetchRange;
  constructor(size: number, fetch: FetchRange) {
    check(Number.isSafeInteger(size) && size >= 0);
    this.size = size;
    this.fetch = fetch;
  }
  read(start: number, length: number) {
    check(
      Number.isSafeInteger(start) &&
        Number.isSafeInteger(length) &&
        start >= 0 &&
        length >= 0 &&
        start + length <= this.size,
    );
    if (!length) return Buffer.alloc(0);
    if (length > limit || this.transferred + length > 2 * limit)
      throw Error('ZIP range budget exceeded');
    const data = this.fetch(start, length);
    check(data.length === length);
    this.transferred += length;
    return data;
  }
  list(): Member[] {
    // Most Playwright archives have no comment. Read the fixed trailer first.
    let tail = this.read(this.size - 22, 22);
    if (tail.readUInt32LE() !== 0x06054b50 || tail.readUInt16LE(20) !== 0) {
      const length = Math.min(65535 + 22, this.size);
      const all = this.read(this.size - length, length);
      let pos = length - 22;
      while (
        pos >= 0 &&
        (all.readUInt32LE(pos) !== 0x06054b50 ||
          pos + 22 + all.readUInt16LE(pos + 20) !== length)
      )
        pos--;
      check(pos >= 0);
      tail = all.subarray(pos);
    }
    check(
      tail.readUInt32LE(4) === 0 &&
        tail.readUInt16LE(8) === tail.readUInt16LE(10),
    );
    let count = tail.readUInt16LE(10),
      length = tail.readUInt32LE(12),
      start = tail.readUInt32LE(16);
    let end = this.size - tail.length;
    if (end >= 20) {
      const locator = this.read(end - 20, 20);
      if (locator.readUInt32LE() === 0x07064b50) {
        end = Number(locator.readBigUInt64LE(8));
        const record = this.read(end, 56);
        check(
          record.readUInt32LE() === 0x06064b50 &&
            record.readBigUInt64LE(16) === 0n &&
            record.readBigUInt64LE(24) === record.readBigUInt64LE(32),
        );
        count = Number(record.readBigUInt64LE(32));
        length = Number(record.readBigUInt64LE(40));
        start = Number(record.readBigUInt64LE(48));
      }
    }
    check(start + length === end && count <= length / 46);
    const data = this.read(start, length);
    const members: Member[] = [];
    let cursor = 0;
    for (let i = 0; i < count; i++) {
      const { member, next } = parseEntry(data, cursor);
      members.push(member);
      cursor = next;
    }
    check(cursor === length);
    return members;
  }
  open(member: Member, maxExpanded: number) {
    const { offset, flags, compressed, bytes, method, crc, name } = member;
    if (
      flags & 1 ||
      compressed > limit ||
      bytes > maxExpanded ||
      ![0, 8].includes(method)
    )
      throw Error('Unsupported, encrypted or oversized ZIP member');
    const header = this.read(offset, 30);
    check(
      header.readUInt32LE() === 0x04034b50 &&
        header.readUInt16LE(8) === method &&
        !(header.readUInt16LE(6) & 1),
    );
    const filename = this.read(offset + 30, header.readUInt16LE(26));
    check(filename.toString() === name);
    const data = this.read(
      offset + 30 + filename.length + header.readUInt16LE(28),
      compressed,
    );
    const result =
      method === 8
        ? inflateRawSync(data, { maxOutputLength: Math.max(1, bytes) })
        : data;
    check(result.length === bytes && crc32(result) === crc);
    return result;
  }
}
