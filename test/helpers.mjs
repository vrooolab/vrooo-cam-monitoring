// JPEG sintetis dengan struktur marker yang sah (SOI, APP0, SOF0, SOS, data entropi, EOI).
// Cukup untuk menguji pemisahan frame; bukan gambar yang dapat ditampilkan.
export function makeJpeg({ width = 64, height = 48, size = 200, seed = 0 } = {}) {
  const entropy = [];
  for (let i = 0; i < size; i++) entropy.push((i * 37 + seed) % 250); // tidak pernah 0xFF
  entropy.splice(Math.floor(size / 3), 0, 0xff, 0x00); // byte FF yang disisipi 00
  entropy.splice(Math.floor(size / 2), 0, 0xff, 0xd0); // marker restart di dalam data
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
    Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x01, 0x01, 0x11, 0x00]),
    Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]),
    Buffer.from(entropy),
    Buffer.from([0xff, 0xd9]),
  ]);
}
