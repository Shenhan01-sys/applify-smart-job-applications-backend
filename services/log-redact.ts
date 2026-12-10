/**
 * Penyamaran query string rahasia di log permintaan Fastify (temuan H-01, audit 26 Nov 2026).
 *
 * Fastify mencatat `req.url` lengkap pada baris "incoming request". Alamat OAuth membawa kredensial di query string:
 * `?ticket=` (api/routes/oauth.ts, berlaku 120 detik), `?code=` dan `?state=` di callback Google, dan token ekstensi.
 * Log produksi dibaca siapa pun yang punya akses log Railway, jadi nilai-nilai itu diganti `[REDACTED]` sebelum
 * ditulis. Nama parameter dan sisa alamat tetap utuh supaya log masih berguna untuk penelusuran.
 *
 * ============================================================================
 * KOMENTAR DOKUMENTASI TAMBAHAN (untuk sidang)
 * ============================================================================
 *
 * PERAN FILE
 * Fastify memakai pino sebagai pencatat log, dan pino menulis satu baris log untuk setiap permintaan masuk
 * lengkap dengan URL-nya. Beberapa URL Applify membawa kredensial di query string (mis.
 * `/api/oauth/google/callback?code=...&state=...`). File ini memberi "serializer" (fungsi pengubah bentuk data
 * log) yang mengganti nilai parameter rahasia dengan `[REDACTED]` dan juga menyamarkan alamat IP klien, sebelum
 * baris log ditulis. Tujuannya: orang yang membaca log produksi (Railway) tidak bisa mencuri token dari log.
 *
 * POSISI DI ALUR APPLIFY
 * Dipakai satu kali di api/index.ts: `Fastify({ logger: { serializers: requestLogSerializers, ... } })`.
 * Jadi berlaku untuk semua permintaan ke semua endpoint, bukan satu rute tertentu. Yang paling terbantu adalah
 * `GET /api/oauth/google/start?ticket=...` dan `GET /api/oauth/google/callback?code=...&state=...`
 * (api/routes/oauth.ts). File ini tidak memanggil modul lain.
 *
 * ANALOGI LARAVEL
 * Mirip memasang "processor" Monolog di `config/logging.php` yang membersihkan data sensitif sebelum log disimpan.
 *
 * DAFTAR ISI
 * - REDACTED : teks pengganti '[REDACTED]'
 * - SENSITIVE_QUERY_KEYS : kumpulan nama parameter rahasia
 * - decodeKey(raw) : normalkan nama parameter (decode URL, huruf kecil)
 * - redactUrlForLog(url) : samarkan nilai parameter rahasia pada URL
 * - serializeRequestForLog(req) : bentuk objek `req` yang ditulis ke log
 * - requestLogSerializers : objek yang dipasang ke konfigurasi logger
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * T: Kenapa disamarkan di log, bukan cukup tidak mencatat URL?
 * J: URL (path, metode, status) tetap berguna untuk melacak galat. Hanya NILAI parameter rahasia yang diganti;
 *    nama parameter dan sisa alamat tetap utuh.
 * T: Bagaimana kalau penyerang menulis `?%43ode=...` (huruf C di-encode) supaya lolos?
 * J: `decodeKey` men-decode nama parameter (`decodeURIComponent`) dan mengubahnya ke huruf kecil sebelum dicek,
 *    jadi `%43ode`, `Code`, dan `code` dikenali sama. Tes yang mirip ada di tests/log-redact.test.ts
 *    (memakai `%74oken` untuk `token`).
 * T: Apakah bagian `#fragment` ikut dicatat?
 * J: Tidak, dibuang. Fragment tidak dikirim browser ke server, tetapi jika ada, ia dipotong dulu.
 */

/** Teks pengganti untuk nilai yang dirahasiakan di log. */
export const REDACTED = '[REDACTED]'

/**
 * Nama parameter query (huruf kecil) yang nilainya tidak boleh masuk log.
 * `Set` = kumpulan nilai unik dengan pencarian cepat lewat `.has(...)`.
 * Kalau diubah: menambah nama parameter baru yang membawa rahasia (mis. 'password') memperluas penyamaran;
 * nama yang tidak ada di daftar ini TIDAK disamarkan.
 */
const SENSITIVE_QUERY_KEYS = new Set([
  'code',
  'state',
  'ticket',
  'token',
  'access_token',
  'refresh_token',
  'id_token',
])

/**
 * Normalkan nama parameter query: ubah `+` menjadi spasi, decode %XX, jadikan huruf kecil.
 * Regex `/\+/g` = semua tanda plus literal (`\+` = plus yang di-escape, flag `g` = semua kemunculan).
 * Bila `decodeURIComponent` gagal (mis. "%E0%A4%A" rusak) ia melempar galat; `catch` jatuh ke cadangan: hanya huruf kecil.
 */
function decodeKey(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' ')).toLowerCase()
  } catch {
    return raw.toLowerCase()
  }
}

/**
 * Mengganti nilai parameter sensitif pada `url` (path + query) dengan `[REDACTED]`. Bagian `#fragment` dibuang.
 *
 * Parameter : `url` string path + query dari Fastify (mis. "/api/oauth/google/callback?code=abc&state=xyz").
 * Kembali   : URL dengan nilai rahasia diganti, mis. "/api/oauth/google/callback?code=[REDACTED]&state=[REDACTED]".
 *             Bila `url` bukan string, dikembalikan apa adanya.
 * Langkah   : 1) potong sebelum `#` (buang fragment);
 *             2) cari `?`; tanpa query -> kembalikan path saja;
 *             3) pecah query dengan `&` menjadi pasangan "kunci=nilai";
 *             4) tiap pasangan: ambil kunci mentah (sebelum `=`; tanpa `=` seluruh pasangan dianggap kunci);
 *                bila kunci (setelah decodeKey) ada di SENSITIVE_QUERY_KEYS ganti nilainya dengan [REDACTED],
 *                kalau tidak biarkan pasangan apa adanya;
 *             5) gabung lagi dengan `&` dan pasang kembali di belakang path.
 * Kasus tepi : `?` tanpa isi menghasilkan "path?" (query kosong tetap dipertahankan); kunci yang dienkode
 *             (`%63ode`) tetap dikenali; pasangan tanpa `=` ("?token") dibiarkan karena tidak ada nilai.
 * Efek samping: tidak ada (fungsi murni).
 * Kalau diubah: bila `SENSITIVE_QUERY_KEYS.has(...)` selalu false, token kembali tampil di log produksi.
 */
export function redactUrlForLog(url: string): string {
  if (typeof url !== 'string') return url
  const hash = url.indexOf('#')
  const noHash = hash === -1 ? url : url.slice(0, hash)
  const q = noHash.indexOf('?')
  if (q === -1) return noHash
  const path = noHash.slice(0, q)
  // Rantai: ambil teks sesudah '?', pecah per '&', ubah tiap pasangan, gabungkan lagi.
  const query = noHash
    .slice(q + 1)
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=')
      const rawKey = eq === -1 ? pair : pair.slice(0, eq)
      return SENSITIVE_QUERY_KEYS.has(decodeKey(rawKey)) ? `${rawKey}=${REDACTED}` : pair
    })
    .join('&')
  return `${path}?${query}`
}

/**
 * Bentuk sama dengan serializer `req` bawaan Fastify 5, dengan `url` dan `remoteAddress` (H-16) disamarkan.
 *
 * Parameter : `req` objek permintaan Fastify (bertipe `any` agar tes bisa memberi objek palsu sederhana).
 * Kembali   : objek yang akan ditulis pino pada kunci `req` di tiap baris log:
 *             `{ method, url (tersamar), version, host, remoteAddress ('[REDACTED]' atau undefined), remotePort }`.
 * Catatan   : `req.headers && req.headers['accept-version']` = ambil header hanya bila `headers` ada.
 *             `remoteAddress` selalu disamarkan bila IP ada, jadi log tidak memuat IP pengguna.
 *             Dengan `trustProxy` aktif (services/security-headers.ts), `req.ip` berisi IP klien asli.
 * Kalau diubah: mengganti `remoteAddress` ke `req.ip` apa adanya membuat IP pengguna tercatat di log.
 */
export function serializeRequestForLog(req: any) {
  return {
    method: req.method,
    url: redactUrlForLog(req.url),
    version: req.headers && req.headers['accept-version'],
    host: req.host,
    remoteAddress: req.ip ? REDACTED : undefined,
    remotePort: req.socket ? req.socket.remotePort : undefined,
  }
}

/**
 * Dipasang di `logger.serializers` pada Fastify (api/index.ts).
 * Bentuk `{ req: fungsi }` yang dikenali pino: setiap kali objek di kunci `req` dicatat, fungsi ini dipanggil dulu.
 * Kalau diubah: bila tidak dipasang, Fastify memakai serializer bawaan dan URL penuh (termasuk token) tertulis di log.
 */
export const requestLogSerializers = { req: serializeRequestForLog }
