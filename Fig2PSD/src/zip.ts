// File names and a minimal ZIP writer (stored, no compression), shared with the tests.

export function safeName(name: string, used: Set<string>, extension = ".psd"): string {
  // eslint-disable-next-line no-control-regex
  const base = (name || "").replace(/[\\/:*?"<>|\x00-\x1f]+/g, "-").trim().slice(0, 150).replace(/^\.+|[. ]+$/g, "") || "export";
  let out = base;
  for (let i = 2; used.has(out.toLowerCase()); i++) out = `${base}-${i}`;
  used.add(out.toLowerCase());
  return out + extension;
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let j = 0; j < 8; j++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  return c;
});

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ bytes[i]!) & 0xff]!;
  return (c ^ 0xffffffff) >>> 0;
}

/** Returned in pieces, so a big export is not copied once more before it is saved. */
export function buildZip(files: { name: string; data: Uint8Array }[]): Uint8Array[] {
  const enc = new TextEncoder();
  const body: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name), crc = crc32(f.data), size = f.data.length;
    const local = new Uint8Array(30 + name.length), l = new DataView(local.buffer);
    l.setUint32(0, 0x04034b50, true);
    l.setUint16(4, 20, true);
    l.setUint16(6, 0x0800, true); // UTF-8 names
    l.setUint32(14, crc, true);
    l.setUint32(18, size, true);
    l.setUint32(22, size, true);
    l.setUint16(26, name.length, true);
    local.set(name, 30);
    const central = new Uint8Array(46 + name.length), c = new DataView(central.buffer);
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, 20, true);
    c.setUint16(6, 20, true);
    c.setUint16(8, 0x0800, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, size, true);
    c.setUint32(24, size, true);
    c.setUint16(28, name.length, true);
    c.setUint32(42, offset, true);
    central.set(name, 46);
    body.push(local, f.data);
    directory.push(central);
    offset += local.length + size;
  }
  const end = new Uint8Array(22), e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, files.length, true);
  e.setUint16(10, files.length, true);
  e.setUint32(12, directory.reduce((s, d) => s + d.length, 0), true);
  e.setUint32(16, offset, true);
  return [...body, ...directory, end];
}
