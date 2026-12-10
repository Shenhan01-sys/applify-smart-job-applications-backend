// Tes unit untuk services/application-status.service.ts: penyamaran judul dan perusahaan pada pesan Telegram.
// Jenis: unit murni, tanpa jaringan dan tanpa database. Jalankan: npx tsx --test tests/telegram-metadata-redaction.test.ts
// Padanan Laravel: PHPUnit/Pest. test(...) = satu method test, assert.equal = assertEquals, assert.match = assertMatchesRegularExpression.
// node:test adalah pelari tes bawaan Node.js (tanpa Jest), cukup import dan panggil test(nama, fungsi).
import test from 'node:test'
import assert from 'node:assert/strict'  // assert versi strict: equal memakai === (bukan ==), gagal melempar AssertionError
import { shouldRedactTelegramMetadata, statusMessage } from '../services/application-status.service.js'  // fungsi yang diuji: pengatur penyamaran dan pembuat teks pesan status

// Perilaku: produksi menyamarkan metadata secara bawaan; variabel env bisa membalik di kedua arah. Mencegah judul/perusahaan bocor ke Telegram.
test('U5-P1-02: shouldRedactTelegramMetadata menyamarkan metadata di produksi secara default dan mendukung opt-in/opt-out', () => {
  assert.equal(shouldRedactTelegramMetadata({ NODE_ENV: 'production' }), true)  // produksi tanpa opsi: disamarkan (true)
  assert.equal(shouldRedactTelegramMetadata({ NODE_ENV: 'production', TELEGRAM_INCLUDE_JOB_METADATA: 'true' }), false)  // opt-in eksplisit di produksi: tidak disamarkan
  assert.equal(shouldRedactTelegramMetadata({ NODE_ENV: 'development' }), false)  // development: tidak disamarkan
  assert.equal(shouldRedactTelegramMetadata({ NODE_ENV: 'development', TELEGRAM_REDACT_JOB_METADATA: 'true' }), true)  // opt-out terbalik: development dipaksa menyamarkan
})

// Perilaku: pesan status yang disamarkan tidak boleh memuat judul/perusahaan, tetapi tanggal tindak lanjut tetap tampil.
test('U5-P1-02: statusMessage dengan redactMetadata: true tidak membocorkan judul atau perusahaan', () => {
  // Fixture: satu lowongan buatan dengan nama perusahaan fiktif (data sintetis, bukan data pengguna).
  const msg = statusMessage({
    status: 'submitted',
    title: 'Senior Security Engineer',
    company: 'PT Rahasia Nusantara',
    followUpAt: '2026-11-30T00:00:00.000Z',
    redactMetadata: true,  // minta penyamaran aktif
  })
  assert.match(msg, /disamarkan/)  // teks pesan memuat kata "disamarkan" sebagai pengganti
  assert.doesNotMatch(msg, /Senior Security Engineer/)  // judul asli tidak boleh muncul
  assert.doesNotMatch(msg, /PT Rahasia Nusantara/)  // nama perusahaan asli tidak boleh muncul
  assert.match(msg, /2026-11-30/)  // tanggal follow-up tetap ada
})
