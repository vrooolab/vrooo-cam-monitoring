import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MjpegSplitter, findJpegEnd, jpegSize } from '../agent/mjpeg-parser.mjs';
import { makeJpeg } from './helpers.mjs';

function collect(chunks) {
  const frames = [];
  const splitter = new MjpegSplitter((f) => frames.push(f));
  for (const c of chunks) splitter.push(c);
  return { frames, splitter };
}

test('findJpegEnd menemukan EOI dan melewati FF00 serta marker restart', () => {
  const jpeg = makeJpeg({ size: 500 });
  assert.equal(findJpegEnd(jpeg, 0), jpeg.length);
});

test('findJpegEnd: data belum lengkap mengembalikan -1', () => {
  const jpeg = makeJpeg({ size: 500 });
  for (const cut of [3, 20, 40, jpeg.length - 3, jpeg.length - 1]) {
    assert.equal(findJpegEnd(jpeg.subarray(0, cut), 0), -1, `dipotong di ${cut}`);
  }
});

test('jpegSize membaca lebar dan tinggi dari SOF', () => {
  assert.deepEqual(jpegSize(makeJpeg({ width: 640, height: 480 })), { width: 640, height: 480 });
});

test('memisahkan frame berurutan yang datang utuh', () => {
  const a = makeJpeg({ seed: 1 });
  const b = makeJpeg({ seed: 2, size: 900 });
  const { frames } = collect([Buffer.concat([a, b])]);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0], a);
  assert.deepEqual(frames[1], b);
});

test('hasil sama untuk pemotongan data sekecil satu byte', () => {
  const list = [makeJpeg({ seed: 1 }), makeJpeg({ seed: 2, size: 700 }), makeJpeg({ seed: 3, size: 50 })];
  const stream = Buffer.concat(list);
  for (const step of [1, 2, 7, 64, 1000]) {
    const chunks = [];
    for (let i = 0; i < stream.length; i += step) chunks.push(stream.subarray(i, i + step));
    const { frames } = collect(chunks);
    assert.equal(frames.length, list.length, `langkah ${step}`);
    frames.forEach((f, i) => assert.deepEqual(f, list[i]));
  }
});

test('mengabaikan header mpjpeg di antara frame', () => {
  const a = makeJpeg({ seed: 1 });
  const b = makeJpeg({ seed: 2 });
  const part = (jpeg) => Buffer.concat([
    Buffer.from(`--ffmpeg\r\nContent-type: image/jpeg\r\nContent-length: ${jpeg.length}\r\n\r\n`),
    jpeg,
    Buffer.from('\r\n'),
  ]);
  const { frames } = collect([Buffer.concat([part(a), part(b)])]);
  assert.deepEqual(frames, [a, b]);
});

test('pulih dari sampah di depan dan frame rusak di tengah', () => {
  const a = makeJpeg({ seed: 1 });
  const b = makeJpeg({ seed: 2 });
  const broken = Buffer.from([0xff, 0xd8, 0xff, 0x12, 0x34, 0x56]); // SOI diikuti marker tanpa panjang yang sah
  const { frames, splitter } = collect([Buffer.concat([Buffer.from('sampah'), a, broken, b])]);
  assert.deepEqual(frames, [a, b]);
  assert.ok(splitter.dropped >= 1);
});

test('buffer dibatasi bila frame tidak pernah selesai', () => {
  const frames = [];
  const splitter = new MjpegSplitter((f) => frames.push(f), { maxBuffer: 1024 });
  const head = makeJpeg().subarray(0, 40);
  splitter.push(head);
  splitter.push(Buffer.alloc(2000, 0x11));
  assert.equal(splitter.buf.length, 0);
  assert.equal(splitter.dropped, 1);
  const ok = makeJpeg({ seed: 9 });
  splitter.push(ok);
  assert.deepEqual(frames, [ok]);
});
