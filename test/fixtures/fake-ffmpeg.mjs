#!/usr/bin/env node
// Pengganti ffmpeg untuk pengujian: menulis frame JPEG ke stdout sekitar 10 kali per detik.
// FAKE_JPEG=<berkas> memakai gambar sungguhan, bukan JPEG sintetis.
import { readFileSync } from 'node:fs';
import { makeJpeg } from '../helpers.mjs';

const fixed = process.env.FAKE_JPEG ? readFileSync(process.env.FAKE_JPEG) : null;
let n = 0;
const timer = setInterval(() => {
  const frame = fixed ?? makeJpeg({ width: 320, height: 240, size: 300, seed: n });
  n++;
  process.stdout.write(Buffer.concat([Buffer.from('--ffmpeg\r\n'), frame]));
}, 100);
process.on('SIGTERM', () => { clearInterval(timer); process.exit(0); });
process.stdout.on('error', () => process.exit(0));
