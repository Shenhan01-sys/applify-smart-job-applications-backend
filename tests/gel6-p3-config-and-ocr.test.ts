// Tes unit: menjaga dua pengaturan kecil yang gampang salah, yaitu peringatan konfigurasi deploy dan pesan error OCR PDF.
// Sumber yang diuji: services/deploy-config.ts, positiveEnvMs di services/ai-providers.ts, dan LinkedInImportService di services/linkedin-import.service.ts.
// Cara jalan: `npx tsx --test tests/gel6-p3-config-and-ocr.test.ts` (atau semua sekaligus lewat `npx tsx --test "tests/*.test.ts"`).
// Konsep: `node:test` adalah test runner bawaan Node (padanan PHPUnit/Pest di Laravel). `test(nama, fungsi)` = satu method test.
// `assert` strict (padanan `assertEquals`/`assertTrue`): tes gagal bila hasil tidak persis sama (===), tidak ada konversi tipe diam-diam.
// Pertanyaan penguji: "kenapa ada tes yang membaca .env.example?" Jawab: supaya variabel wajib tidak terlupa didokumentasikan saat deploy.
import test from 'node:test'  // test = membuat satu kasus uji; dipanggil sebagai test('nama', fungsi)
import assert from 'node:assert/strict'  // assert strict: perbandingan memakai ===, deepEqual membandingkan isi objek/array
import { readFileSync } from 'node:fs'  // readFileSync membaca file sebagai teks (dipakai untuk memeriksa .env.example)
import { deployConfigWarnings } from '../services/deploy-config.js'  // fungsi yang menghasilkan daftar peringatan konfigurasi saat server production dinyalakan
import { positiveEnvMs } from '../services/ai-providers.js'  // positiveEnvMs: mengubah env menjadi milidetik, menolak nilai tidak valid
import { LinkedInImportService } from '../services/linkedin-import.service.js'  // service impor profil dari PDF LinkedIn/CV (di sini diberi dependensi palsu)
import { LinkedInImportError, OCR_NOT_CONFIGURED_MESSAGE, OCR_UNAVAILABLE_MESSAGE } from '../services/linkedin-pdf.js'  // kelas error + dua pesan standar saat OCR tidak tersedia

// Perilaku: .env.example harus mendokumentasikan secret notifikasi internal, dan deployConfigWarnings harus memperingatkan bila secret itu kosong padahal notifikasi aktif.
// Dicegah: server production jalan dengan endpoint notifikasi internal tanpa kunci pengaman.
test('48.5 J5-04: backend .env.example mendokumentasikan INTERNAL_NOTIFY_SECRET dan deployConfigWarnings memperingatkan bila kosong saat aktif', () => {
  // Baca .env.example dari folder backend (path relatif terhadap file tes ini) sebagai teks.
  const envExample = readFileSync(new URL('../.env.example', import.meta.url), 'utf8')
  assert.match(envExample, /INTERNAL_NOTIFY_SECRET=/)  // assert.match: teks harus mengandung pola regex ini (variabel secret notifikasi internal terdokumentasi)
  assert.match(envExample, /BACKEND_URL/)  // BACKEND_URL juga harus didokumentasikan
  assert.match(envExample, /OAUTH_TOKEN_ENCRYPTION_KEY_PREVIOUS=/)  // kunci lama enkripsi OAuth (rotasi kunci) harus didokumentasikan

  // Input: lingkungan production dengan notifikasi aktif tetapi tanpa INTERNAL_NOTIFY_SECRET.
  const warn = deployConfigWarnings({
    NODE_ENV: 'production',
    FRONTEND_URL: 'https://app.example',
    NOTIFICATIONS_ENABLED: 'true',
  })
  assert.ok(warn.some((w) => w.includes('INTERNAL_NOTIFY_SECRET')))  // harapan: ada minimal satu peringatan yang menyebut INTERNAL_NOTIFY_SECRET

  // Input kedua: konfigurasi yang sama, tetapi secret sudah diisi.
  const ok = deployConfigWarnings({
    NODE_ENV: 'production',
    FRONTEND_URL: 'https://app.example',
    NOTIFICATIONS_ENABLED: 'true',
    INTERNAL_NOTIFY_SECRET: 'secret-panjang-123',
  })
  assert.deepEqual(ok, [])  // harapan: daftar peringatan kosong (deepEqual membandingkan isi array, bukan referensinya)
})

// Perilaku: positiveEnvMs hanya menerima angka positif; selain itu dipakai nilai cadangan (25 detik).
// Dicegah: env timeout salah ketik ('abc', '0', negatif) membuat timeout NaN atau 0 sehingga panggilan AI langsung gagal atau menggantung.
test('48.5 J5-16: positiveEnvMs menolak NaN, nol, dan negatif ke nilai cadangan', () => {
  assert.equal(positiveEnvMs(undefined, 25_000), 25_000)  // env tidak diset -> nilai cadangan
  assert.equal(positiveEnvMs('', 25_000), 25_000)  // string kosong -> nilai cadangan
  assert.equal(positiveEnvMs('abc', 25_000), 25_000)  // bukan angka (NaN) -> nilai cadangan
  assert.equal(positiveEnvMs('0', 25_000), 25_000)  // nol -> nilai cadangan (timeout 0 tidak masuk akal)
  assert.equal(positiveEnvMs('-500', 25_000), 25_000)  // negatif -> nilai cadangan
  assert.equal(positiveEnvMs('15000', 25_000), 15_000)  // angka valid '15000' dipakai apa adanya
})

// Perilaku: bila OCR gagal, pesan error membedakan "API key belum dikonfigurasi" dari "layanan OCR sedang gagal".
// Dicegah: pengguna dikirim pesan yang sama untuk dua masalah berbeda (admin lupa isi key vs gangguan sementara) sehingga sulit ditelusuri.
test('47.1 P3-4: pesan ocr_unavailable membedakan GEMINI_API_KEY kosong vs layanan gagal sementara', async () => {
  // Simpan nilai GEMINI_API_KEY asli supaya bisa dipulihkan di bagian finally.
  const prev = process.env.GEMINI_API_KEY
  // Hapus env agar skenario "key kosong" benar-benar terjadi.
  delete process.env.GEMINI_API_KEY
  // try/finally: env dipulihkan walau assert di dalam gagal (tes lain tidak ikut terpengaruh).
  try {
    // Skenario 1: service dibuat dengan extractPages palsu (stub) tanpa ocrPages; PDF dianggap tidak punya teks.
    const svcNoKey = new LinkedInImportService({
      extractPages: async () => {  // stub extractPages: melempar error 'pdf_no_text' seolah PDF hanya gambar
        throw new LinkedInImportError(422, 'pdf_no_text', 'no text')  // error 422 kode pdf_no_text, memicu jalur OCR
      },
    })
    // assert.rejects: promise harus ditolak (reject) dan error-nya lolos pemeriksaan fungsi di argumen kedua.
    await assert.rejects(
      () => svcNoKey.importFromPdf(Buffer.from('%PDF-1.4\nbody')),  // Buffer berisi header PDF palsu; isinya tidak dibaca karena extractPages sudah di-stub
      (e: unknown) => e instanceof LinkedInImportError && e.code === 'ocr_unavailable' && e.message === OCR_NOT_CONFIGURED_MESSAGE  // harapan: kode ocr_unavailable + pesan "OCR belum dikonfigurasi" (key kosong)
    )

    // Skenario 2: ocrPages ada tetapi mengembalikan null (layanan OCR gagal).
    const svcFailed = new LinkedInImportService({
      extractPages: async () => {
        throw new LinkedInImportError(422, 'pdf_no_text', 'no text')
      },
      ocrPages: async () => null,  // stub ocrPages: null = layanan OCR gagal
    })
    await assert.rejects(
      () => svcFailed.importFromPdf(Buffer.from('%PDF-1.4\nbody')),
      (e: unknown) => e instanceof LinkedInImportError && e.code === 'ocr_unavailable' && e.message === OCR_UNAVAILABLE_MESSAGE  // harapan: kode sama, tetapi pesan "OCR sedang tidak tersedia" (bukan masalah konfigurasi)
    )
  // finally: selalu jalan, dipakai untuk membersihkan perubahan lingkungan.
  } finally {
    if (prev !== undefined) process.env.GEMINI_API_KEY = prev  // kembalikan key asli hanya jika sebelumnya ada
  }
})
