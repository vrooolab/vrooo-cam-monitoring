// Memecah aliran byte berisi JPEG berurutan (keluaran ffmpeg `image2pipe` atau `mpjpeg`) menjadi frame utuh.
// Batas frame ditentukan dengan menelusuri struktur marker JPEG, bukan sekadar mencari byte FFD9,
// supaya tidak salah potong bila ada thumbnail atau data tersemat di dalam frame.

/**
 * Mencari akhir frame JPEG yang dimulai di `start` (posisi byte FF D8).
 * @returns {number} indeks tepat setelah EOI, -1 bila data belum lengkap, -2 bila struktur rusak.
 */
export function findJpegEnd(buf, start = 0) {
  const n = buf.length;
  let i = start + 2; // lewati SOI
  for (;;) {
    if (i + 1 >= n) return -1;
    if (buf[i] !== 0xff) return -2;
    let marker = buf[i + 1];
    while (marker === 0xff) { // byte pengisi
      i++;
      if (i + 1 >= n) return -1;
      marker = buf[i + 1];
    }
    if (marker === 0xd9) return i + 2; // EOI
    if (marker === 0x00 || (marker >= 0x02 && marker <= 0xbf)) return -2; // marker cadangan: bukan JPEG yang sah
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { // marker tanpa panjang (TEM, RSTn, SOI)
      i += 2;
      continue;
    }
    if (i + 3 >= n) return -1;
    const len = (buf[i + 2] << 8) | buf[i + 3];
    if (len < 2) return -2;
    i += 2 + len;
    if (marker !== 0xda) continue;
    // SOS: setelah header datang data entropi sampai marker sungguhan (bukan FF00 atau RSTn)
    for (;;) {
      const j = buf.indexOf(0xff, i);
      if (j === -1 || j + 1 >= n) return -1;
      const next = buf[j + 1];
      i = j;
      if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) { i = j + 2; continue; }
      if (next === 0xff) { i = j + 1; continue; }
      break;
    }
  }
}

/** Membaca lebar dan tinggi dari marker SOF. Mengembalikan null bila tidak ditemukan. */
export function jpegSize(buf) {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    if (marker === 0xff) { i++; continue; }
    if (marker === 0xda || marker === 0xd9) return null;
    const len = (buf[i + 2] << 8) | buf[i + 3];
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) return { height: (buf[i + 5] << 8) | buf[i + 6], width: (buf[i + 7] << 8) | buf[i + 8] };
    i += 2 + len;
  }
  return null;
}

const SOI_PREFIX = Buffer.from([0xff, 0xd8, 0xff]);

export class MjpegSplitter {
  /**
   * @param {(frame: Buffer) => void} onFrame
   * @param {{ maxBuffer?: number }} [opts]
   */
  constructor(onFrame, { maxBuffer = 8 * 1024 * 1024 } = {}) {
    this.onFrame = onFrame;
    this.maxBuffer = maxBuffer;
    this.buf = Buffer.alloc(0);
    this.dropped = 0;
    this.lastSize = 0;
  }

  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const s = this.buf.indexOf(SOI_PREFIX);
      if (s === -1) {
        // simpan ekor 2 byte, bisa jadi awal SOI yang terpotong di batas potongan data
        this.buf = this.buf.subarray(Math.max(0, this.buf.length - 2));
        return;
      }
      if (s > 0) this.buf = this.buf.subarray(s);
      const end = findJpegEnd(this.buf, 0);
      if (end === -1) {
        if (this.buf.length > this.maxBuffer) {
          this.buf = Buffer.alloc(0);
          this.dropped++;
          return;
        }
        // Frame tak kunjung selesai padahal sudah jauh lebih besar dari biasanya: anggap rusak, cari SOI berikutnya.
        if (this.buf.length > Math.max(1024 * 1024, this.lastSize * 8)) {
          this.buf = this.buf.subarray(2);
          this.dropped++;
          continue;
        }
        return;
      }
      if (end === -2) { // rusak: buang SOI ini dan cari yang berikutnya
        this.buf = this.buf.subarray(2);
        this.dropped++;
        continue;
      }
      this.lastSize = end;
      this.onFrame(Buffer.from(this.buf.subarray(0, end)));
      this.buf = this.buf.subarray(end);
    }
  }
}
