// Minimal ZIP writer. Files are stored without compression: photos and
// videos are already compressed, so this is fast and the size is the same.

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const year = Math.max(1980, date.getFullYear());
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return [time, day];
}

const encoder = new TextEncoder();

export class ZipWriter {
  constructor(date = new Date()) {
    this.chunks = [];
    this.central = [];
    this.offset = 0;
    this.count = 0;
    this.names = new Set();
    [this.time, this.date] = dosDateTime(date);
  }

  /** Bytes written so far (the finished zip is slightly larger). */
  get size() {
    return this.offset;
  }

  uniqueName(name) {
    if (!this.names.has(name)) {
      this.names.add(name);
      return name;
    }
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    for (let i = 2; ; i++) {
      const candidate = `${stem} (${i})${ext}`;
      if (!this.names.has(candidate)) {
        this.names.add(candidate);
        return candidate;
      }
    }
  }

  /** Add a file. data is a Uint8Array. Returns the name used. */
  add(name, data) {
    if (this.count >= 65535 || this.offset + data.length > 0xfffffff0) {
      throw new Error("This zip is full; start a new one.");
    }
    const finalName = this.uniqueName(name);
    const nameBytes = encoder.encode(finalName);
    const crc = crc32(data);

    const local = new Uint8Array(30 + nameBytes.length);
    const l = new DataView(local.buffer);
    l.setUint32(0, 0x04034b50, true); // local file header
    l.setUint16(4, 20, true); // version needed
    l.setUint16(6, 0x0800, true); // UTF-8 names
    l.setUint16(8, 0, true); // stored
    l.setUint16(10, this.time, true);
    l.setUint16(12, this.date, true);
    l.setUint32(14, crc, true);
    l.setUint32(18, data.length, true);
    l.setUint32(22, data.length, true);
    l.setUint16(26, nameBytes.length, true);
    l.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    const entry = new Uint8Array(46 + nameBytes.length);
    const c = new DataView(entry.buffer);
    c.setUint32(0, 0x02014b50, true); // central directory header
    c.setUint16(4, 20, true);
    c.setUint16(6, 20, true);
    c.setUint16(8, 0x0800, true);
    c.setUint16(10, 0, true);
    c.setUint16(12, this.time, true);
    c.setUint16(14, this.date, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, data.length, true);
    c.setUint32(24, data.length, true);
    c.setUint16(28, nameBytes.length, true);
    c.setUint32(42, this.offset, true); // where the local header starts
    entry.set(nameBytes, 46);

    this.chunks.push(local, data);
    this.central.push(entry);
    this.offset += local.length + data.length;
    this.count++;
    return finalName;
  }

  /** The finished zip as a Blob. */
  finish() {
    const centralSize = this.central.reduce((sum, b) => sum + b.length, 0);
    const end = new Uint8Array(22);
    const e = new DataView(end.buffer);
    e.setUint32(0, 0x06054b50, true); // end of central directory
    e.setUint16(8, this.count, true);
    e.setUint16(10, this.count, true);
    e.setUint32(12, centralSize, true);
    e.setUint32(16, this.offset, true);
    return new Blob([...this.chunks, ...this.central, end], { type: "application/zip" });
  }
}
