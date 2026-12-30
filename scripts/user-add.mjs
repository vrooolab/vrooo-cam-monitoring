#!/usr/bin/env node
// Membuat atau mengganti akun dashboard.
//   npm run user:add -- <nama>                 (kata sandi ditanyakan, tidak ditampilkan)
//   PASSWORD='...' npm run user:add -- <nama>  (non-interaktif)
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UserStore, hashPassword, USERNAME_PATTERN, MIN_PASSWORD_LENGTH } from '../dashboard/auth.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.env.DATA_DIR ?? join(root, 'data');

function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    if (!stdin.isTTY) return reject(new Error("Butuh terminal interaktif. Alternatif: PASSWORD='...' npm run user:add -- <nama>"));
    stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          stdout.write('\n');
          return resolve(value);
        }
        if (ch === '\u0003') { stdin.setRawMode(false); process.exit(130); }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

const username = process.argv[2];
if (!username || !USERNAME_PATTERN.test(username)) {
  console.error('Pemakaian: npm run user:add -- <nama>   (1-32 karakter: huruf, angka, titik, garis bawah, strip)');
  process.exit(1);
}

let password = process.env.PASSWORD;
if (password === undefined) {
  password = await readHidden(`Kata sandi untuk ${username}: `);
  const again = await readHidden('Ulangi kata sandi: ');
  if (password !== again) {
    console.error('Kata sandi tidak sama.');
    process.exit(1);
  }
}
if (password.length < MIN_PASSWORD_LENGTH) {
  console.error(`Kata sandi minimal ${MIN_PASSWORD_LENGTH} karakter.`);
  process.exit(1);
}

await new UserStore(join(dataDir, 'users.json')).set(username, await hashPassword(password));
console.log(`Akun "${username}" disimpan di ${join(dataDir, 'users.json')}. Tidak perlu memulai ulang dashboard.`);
