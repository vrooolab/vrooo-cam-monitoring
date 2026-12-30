#!/usr/bin/env node
// Pengganti ffmpeg yang selalu gagal, untuk menguji pelaporan galat kamera.
process.stderr.write('Simulasi galat: kamera tidak bisa dibuka\n');
process.exit(1);
