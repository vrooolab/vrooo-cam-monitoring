#!/usr/bin/env node
// Menyiapkan .env (dengan AGENT_TOKEN acak) dan folder data. Aman dijalankan ulang: tidak menimpa .env yang ada.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const envFile = join(root, '.env');

if (existsSync(envFile)) {
  console.log('.env sudah ada, tidak diubah.');
} else {
  const template = readFileSync(join(root, '.env.example'), 'utf8');
  const token = randomBytes(32).toString('base64url');
  writeFileSync(envFile, template.replace(/^AGENT_TOKEN=.*$/m, `AGENT_TOKEN=${token}`), { mode: 0o600 });
  console.log('.env dibuat dengan AGENT_TOKEN acak (mode 600).');
}
mkdirSync(join(root, 'data'), { recursive: true, mode: 0o700 });
console.log('Salin config/devices.example.json ke config/devices.json lalu isi host Pi Anda (berkas itu tidak ikut git).');
console.log('Langkah berikutnya:\n  1. npm run user:add -- <nama>    buat akun dashboard\n  2. npm run deploy -- pi-1 pi-3    pasang agent di Pi\n  3. npm start');
