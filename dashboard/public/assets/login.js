const messages = {
  1: 'Nama pengguna atau kata sandi salah.',
  2: 'Terlalu banyak percobaan gagal. Coba lagi beberapa menit lagi.',
};
const code = new URLSearchParams(location.search).get('e');
const box = document.getElementById('login-error');
if (code && messages[code]) {
  box.textContent = messages[code];
  box.hidden = false;
}
