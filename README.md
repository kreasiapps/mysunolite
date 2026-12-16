# Suno Player Lite

Pemutar web ringan untuk **satu playlist utama** dari lagu-lagu Suno publik.
Hanya pemutar audio — tanpa cache offline dan tanpa fitur tambahan, dengan
menu unduh dari judul lagu (M4A, MP3, WAV, FLAC).

## Menjalankan

```bash
npm start
# → http://localhost:3000
```

Tidak ada dependensi npm. Butuh Node.js 18 atau lebih baru. Untuk unduhan
MP3/WAV/FLAC, server membutuhkan `ffmpeg` di PATH; tanpa ffmpeg, ketiga
format itu tampil gelap dan tidak bisa diklik di menu unduh — hanya M4A yang
bisa diunduh.

```bash
PORT=4173 node server.js
ADMIN_PIN="pin-baru" npm start
SUNO_TOKEN="token-suno" npm start   # hanya untuk lagu privat
```

## Cara kerja

- `server.js` melayani halaman pemutar, satu playlist dari `playlist.json`,
  dan audio lewat `/api/audio/<id>`.
- Audio baru Suno terenkripsi AES-128-CTR (kunci dibungkus AES-256-GCM).
  Server meminta kunci ke endpoint rights Suno lalu mendekripsi saat
  streaming, dengan dukungan HTTP Range agar seek berfungsi. Audio tidak
  disimpan di disk maupun di cache browser (`Cache-Control: no-store`).
- Nama aplikasi & warna tema diatur di `config.json` (`appName`, `themeColor`).

## Fitur

- Satu playlist utama: daftar lagu, klik untuk putar.
- Kontrol standar: putar/jeda, berikutnya/sebelumnya, seek, volume + mute,
  acak, ulangi (semua/satu lagu).
- Klik judul lagu di player untuk mengunduh: M4A (audio asli), MP3, WAV, dan
  FLAC dikonversi via ffmpeg di server sambil mengalir (tanpa file perantara).
  Baris lagu menampilkan genre, bukan nama artis.
- Pintasan keyboard: `Space` putar/jeda, `←`/`→` geser 10 detik,
  `N`/`P` lagu berikutnya/sebelumnya, `M` mute, `S` acak, `R` ulangi.
- Tema gelap/terang (mengikuti sistem pada kunjungan pertama).
- Terakhir didengar (lagu, posisi, volume) disimpan di `localStorage`.
- Media Session: kontrol dari notifikasi/layar kunci HP.
- Penghitung pengunjung di atas footer: total pengunjung unik dan yang
  sedang online (heartbeat 30 detik; ID pengunjung di-hash sebelum disimpan).

## Screenshot

**Pemutar — lagu sedang diputar**

![Pemutar](public/screenshots/player.jpg)

**Menu unduh dari judul lagu (M4A, MP3, WAV, FLAC)**

![Menu unduh](public/screenshots/download-menu.jpg)

**Tema terang**

![Tema terang](public/screenshots/player-light.jpg)

**Panel admin**

![Panel admin](public/screenshots/admin.jpg)

**Daftar lagu di admin**

![Daftar lagu admin](public/screenshots/admin-tracks.jpg)

## Admin

Panel minimal di `/nugaduhna` (PIN dari `ADMIN_PIN`, default `123456`):

- Ubah nama & deskripsi playlist.
- Tambah lagu lewat URL Suno (`https://suno.com/song/<id>`).
- Hapus lagu dari playlist.
- Ganti PIN admin (4–10 digit) — tersimpan sebagai hash secara persisten
  (`admin-pins.json` di Node, KV di Workers; versi Workers butuh binding KV).

PIN yang sebelumnya pernah diganti dari panel versi penuh (file
`admin-pins.json`) tetap berlaku. File runtime lain dari versi penuh
(komentar, like, play-count, dan push) tidak dipakai lagi di versi Lite.

## File data

| File | Isi |
| --- | --- |
| `public/playlist.json` | Satu playlist utama: `name`, `description`, `image`, `tracks[]` |
| `config.json` | `appName`, `themeColor` |
| `admin-pins.json` | (opsional, gitignored) override PIN lama |
| `visitors.json` | (Node, gitignored) hash pengunjung unik + terakhir terlihat |

Setiap lagu di `public/playlist.json` berbentuk
`{ id, title, artist, genre, image, duration, audio, songUrl, addedAt }`
dengan `audio` = `/api/audio/<id>`.

## Deploy ke Cloudflare Workers

Versi Workers (`worker.js` + `wrangler.toml`) menjalankan aplikasi yang sama
di Cloudflare: halaman statis dari aset proyek, API di Worker, dan playlist
hasil edit admin di KV. Frontend yang sama persis dipakai; yang membedakannya
hanya tempat penyimpanan dan tidak adanya ffmpeg.

```bash
npm run deploy:workers                          # langsung bisa jalan
npx wrangler secret put ADMIN_PIN              # opsional, default 123456
npx wrangler secret put SESSION_SECRET         # disarankan
npx wrangler secret put SUNO_TOKEN             # opsional, hanya lagu privat
```

Catatan versi Workers:

- Binding KV bersifat opsional dan sengaja tidak diaktifkan di `wrangler.toml`
  agar deploy pertama langsung berhasil. Tanpa KV, playlist dibaca dari seed
  `public/playlist.json` dan perubahan dari panel admin dibalas 501. Untuk
  mengaktifkannya: buat namespace (`npx wrangler kv namespace create
  PLAYLIST_KV`), aktifkan blok `kv_namespaces` di `wrangler.toml` dengan id
  tersebut, lalu redeploy — setelah itu edit admin tersimpan di KV.
- Unduhan MP3/WAV/FLAC otomatis nonaktif (tampil gelap di menu) karena
  Workers tidak bisa menjalankan ffmpeg; M4A tetap bisa.
- Audio didekripsi per rentang byte dengan WebCrypto, jadi seek tetap jalan.
- Penghitung pengunjung hemat kuota KV: heartbeat memperbarui memori isolate
  dan hanya menulis ke KV maksimal tiap 5 menit per pengunjung (baca KV
  di-cache 60 detik per isolate) — tanpa throttle ini satu tab terbuka bisa
  menghabiskan kuota tulis gratis KV (1.000/hari) sendirian.

## Catatan

- Proyek tidak resmi, tidak berafiliasi dengan Suno. Hormati syarat layanan
  Suno dan hak para pencipta lagu.
- API/enkripsi Suno bisa berubah sewaktu-waktu; pemutaran mungkin rusak
  bila itu terjadi.
