// Tes unit untuk services/byok-crypto.ts (encryptByokKey, decryptByokKey): enkripsi AES-256-GCM untuk API key milik pengguna (BYOK, bring your own key).
// Yang dijamin: kunci tersimpan terenkripsi, terikat ke pengguna dan penyedia (AAD), gagal tertutup bila rahasia hilang, dan galat tidak pernah memuat kunci atau rahasia.
// Rahasia enkripsi memakai variabel lingkungan yang diatur di beforeEach dan dipulihkan di afterEach (hook tes, padanan setUp/tearDown PHPUnit). Padanan Laravel: Crypt::encryptString, tetapi di sini dengan AAD. Jalankan: npx tsx --test tests/byok-crypto.test.ts
import { test, beforeEach, afterEach } from 'node:test'  // Impor test, beforeEach, afterEach dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import crypto from 'node:crypto'  // Impor crypto dari node:crypto
import { byokEncryptionReady, decryptByokKey, encryptByokKey } from '../services/byok-crypto.ts'  // Impor byokEncryptionReady, decryptByokKey, encryptByokKey dari ../services/byok-crypto.ts

const SECRET = 'byok-test-secret-0123456789-abcdefghijklmnop'  // Konstanta data uji SECRET
const KEY = 'sk-ant-test-' + 'A1b2C3d4E5'.repeat(4)  // Konstanta data uji KEY
const BIND = { userId: 'user-a', provider: 'anthropic' }  // Pengikat enkripsi: pengguna dan penyedia ikut menjadi data tambahan terautentikasi (AAD)

let keepSecret: string | undefined  // Menyimpan rahasia env asli untuk dipulihkan
beforeEach(() => {  // Dijalankan sebelum setiap tes
  keepSecret = process.env.BYOK_ENCRYPTION_KEY
  process.env.BYOK_ENCRYPTION_KEY = SECRET  // Pasang rahasia uji
})
afterEach(() => {  // Dijalankan sesudah setiap tes
  if (keepSecret === undefined) delete process.env.BYOK_ENCRYPTION_KEY  // Pulihkan: hapus bila semula tidak ada
  else process.env.BYOK_ENCRYPTION_KEY = keepSecret  // Atau kembalikan nilai semula
})

// Tes: enkripsi lalu dekripsi mengembalikan kunci asli
test('round trip returns the original key', () => {
  const enc = encryptByokKey(KEY, BIND)  // Enkripsi kunci uji
  assert.equal(decryptByokKey(enc, BIND), KEY)  // Cek: decryptByokKey(enc, BIND) sama dengan KEY
})

// Tes: hasil enkripsi berupa base64, menyembunyikan teks asli, dan berbeda tiap panggilan (IV acak)
test('ciphertext is base64, hides the plaintext and differs on every call (random iv)', () => {
  const a = encryptByokKey(KEY, BIND)  // Enkripsi pertama
  const b = encryptByokKey(KEY, BIND)  // Enkripsi kedua dari kunci yang sama
  assert.notEqual(a, b)  // Cek: a tidak sama dengan b
  assert.equal(a.includes(KEY), false)  // Cek: a.includes(KEY) sama dengan false
  assert.equal(Buffer.from(a, 'base64').toString('utf8').includes(KEY), false)  // Cek: Buffer.from(a, 'base64').toString('utf8').includes(KEY) sama dengan false
  assert.match(a, /^[A-Za-z0-9+/]+=*$/)  // Format base64 saja
})

// Tes: tata letak base64(iv 12 byte, tag 16 byte, ciphertext); kunci sha256(rahasia); AAD terikat pengguna dan penyedia
test('layout is base64(iv[12] | tag[16] | ciphertext), key sha256(secret), AAD applify-byok:v1:user:provider', () => {
  const enc = encryptByokKey(KEY, BIND)  // Enkripsi
  const buf = Buffer.from(enc, 'base64')  // Decode ke byte
  assert.equal(buf.length, 12 + 16 + Buffer.byteLength(KEY, 'utf8'))  // Cek: buf.length sama dengan 12 + 16 + Buffer.byteLength(KEY, 'utf8')
  // Decrypt by hand, the way the edge function does it.
  const decipher = crypto.createDecipheriv('aes-256-gcm', crypto.createHash('sha256').update(SECRET).digest(), buf.subarray(0, 12))
  decipher.setAAD(Buffer.from('applify-byok:v1:user-a:anthropic', 'utf8'))  // AAD disusun manual sesuai dokumentasi
  decipher.setAuthTag(buf.subarray(12, 28))  // Tag otentikasi byte 12 sampai 28
  const plain = Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8')  // Dekripsi manual harus menghasilkan kunci asli
  assert.equal(plain, KEY)  // Cek: plain sama dengan KEY
})

// Tes: ciphertext buatan tangan dengan tata letak terdokumentasi bisa didekripsi (kontrak format stabil)
test('a ciphertext made by hand with the documented layout decrypts', () => {
  const iv = crypto.randomBytes(12)  // IV acak 12 byte
  const cipher = crypto.createCipheriv('aes-256-gcm', crypto.createHash('sha256').update(SECRET).digest(), iv)  // Cipher AES-256-GCM dengan kunci sha256 rahasia
  cipher.setAAD(Buffer.from('applify-byok:v1:user-a:openai', 'utf8'))  // AAD untuk pengguna dan penyedia openai
  const ct = Buffer.concat([cipher.update('sk-hand-made-key-0123456789', 'utf8'), cipher.final()])  // Enkripsi kunci uji
  const b64 = Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64')  // Susun iv, tag, lalu ciphertext
  assert.equal(decryptByokKey(b64, { userId: 'user-a', provider: 'openai' }), 'sk-hand-made-key-0123456789')  // Dekripsi harus mengembalikan kunci asli
})

// Tes: AAD mengikat ciphertext ke pengguna dan penyedia; salah satu berbeda gagal
test('AAD binds the ciphertext to its user and provider', () => {
  const enc = encryptByokKey(KEY, BIND)  // Enkripsi untuk user-a dan anthropic
  assert.throws(() => decryptByokKey(enc, { userId: 'user-b', provider: 'anthropic' }), /decryption failed/)  // Pengguna lain gagal
  assert.throws(() => decryptByokKey(enc, { userId: 'user-a', provider: 'openai' }), /decryption failed/)  // Penyedia lain gagal
})

// Tes: rahasia berbeda tidak bisa mendekripsi
test('a different secret does not decrypt', () => {
  const enc = encryptByokKey(KEY, BIND)  // Enkripsi dengan rahasia asli
  process.env.BYOK_ENCRYPTION_KEY = SECRET + '-changed'  // Ganti rahasia
  assert.throws(() => decryptByokKey(enc, BIND), /decryption failed/)  // Gagal dekripsi
})

// Tes: ciphertext, tag, atau IV yang diubah satu bit gagal; input terpotong atau kosong gagal
test('a tampered ciphertext, tag or iv fails; truncated or empty input fails', () => {
  const buf = Buffer.from(encryptByokKey(KEY, BIND), 'base64')  // Decode ke byte
  for (const index of [0, 13, 30]) {  // Ubah satu byte di IV, tag, dan ciphertext
    const copy = Buffer.from(buf)  // Salin lalu balik satu bit
    copy[index] ^= 0x01
    assert.throws(() => decryptByokKey(copy.toString('base64'), BIND), /decryption failed/, `byte ${index}`)  // Setiap perubahan harus gagal
  }
  assert.throws(() => decryptByokKey(buf.subarray(0, 20).toString('base64'), BIND), /malformed/)  // Terpotong: malformed
  assert.throws(() => decryptByokKey('', BIND), /malformed/)  // Kosong: malformed
})

// Tes: rahasia hilang atau terlalu pendek melempar galat (gagal tertutup), untuk enkripsi dan dekripsi
test('missing or short secret throws (fail closed), for encrypt and decrypt', () => {
  const enc = encryptByokKey(KEY, BIND)  // Enkripsi dengan rahasia sah
  delete process.env.BYOK_ENCRYPTION_KEY  // Hapus rahasia
  assert.equal(byokEncryptionReady(), false)  // Cek: byokEncryptionReady() sama dengan false
  assert.throws(() => encryptByokKey(KEY, BIND), /BYOK_ENCRYPTION_KEY/)  // Enkripsi gagal
  assert.throws(() => decryptByokKey(enc, BIND), /BYOK_ENCRYPTION_KEY/)  // Dekripsi gagal

  process.env.BYOK_ENCRYPTION_KEY = 'x'.repeat(31)  // Rahasia 31 karakter (terlalu pendek)
  assert.equal(byokEncryptionReady(), false)  // Cek: byokEncryptionReady() sama dengan false
  assert.throws(() => encryptByokKey(KEY, BIND), /BYOK_ENCRYPTION_KEY/)  // Enkripsi gagal
  assert.throws(() => decryptByokKey(enc, BIND), /BYOK_ENCRYPTION_KEY/)  // Dekripsi gagal

  process.env.BYOK_ENCRYPTION_KEY = 'x'.repeat(32)  // Rahasia 32 karakter (batas minimum)
  assert.equal(byokEncryptionReady(), true)  // Cek: byokEncryptionReady() sama dengan true
  assert.doesNotThrow(() => encryptByokKey(KEY, BIND))  // Tidak melempar galat
})

// Tes: rahasia enkripsi lain (OAuth dan sesi) tidak dipakai sebagai cadangan
test('the other encryption secrets are not a fallback', () => {
  const keepOauth = process.env.OAUTH_TOKEN_ENCRYPTION_KEY  // Simpan rahasia OAuth asli
  const keepSession = process.env.SESSION_ENCRYPTION_KEY  // Simpan rahasia sesi asli
  process.env.OAUTH_TOKEN_ENCRYPTION_KEY = 'o'.repeat(40)  // Isi rahasia OAuth
  process.env.SESSION_ENCRYPTION_KEY = 's'.repeat(40)  // Isi rahasia sesi
  delete process.env.BYOK_ENCRYPTION_KEY  // Hapus rahasia BYOK
  try {  // Blok try agar env dipulihkan
    assert.throws(() => encryptByokKey(KEY, BIND), /BYOK_ENCRYPTION_KEY/)  // Tetap gagal karena rahasia BYOK tidak ada
  } finally {  // Pulihkan env
    if (keepOauth === undefined) delete process.env.OAUTH_TOKEN_ENCRYPTION_KEY
    else process.env.OAUTH_TOKEN_ENCRYPTION_KEY = keepOauth
    if (keepSession === undefined) delete process.env.SESSION_ENCRYPTION_KEY
    else process.env.SESSION_ENCRYPTION_KEY = keepSession
  }
})

// Tes: pesan galat tidak pernah memuat teks asli, ciphertext, atau rahasia
test('errors never contain the plaintext, the ciphertext or the secret', () => {
  const enc = encryptByokKey(KEY, BIND)  // Enkripsi
  const messages: string[] = []  // Kumpulan pesan galat
  const grab = (fn: () => unknown) => {  // Pembantu: jalankan fungsi dan simpan pesan galatnya
    try {  // Blok try agar pembersihan di finally tetap jalan
      fn()
    } catch (e: any) {
      messages.push(String(e?.message))
    }
  }
  grab(() => decryptByokKey(enc, { userId: 'user-b', provider: 'anthropic' }))  // Dekripsi salah pengguna
  grab(() => decryptByokKey('not-valid', BIND))  // Dekripsi masukan rusak
  process.env.BYOK_ENCRYPTION_KEY = 'short'  // Rahasia terlalu pendek
  grab(() => encryptByokKey(KEY, BIND))  // Enkripsi dengan rahasia pendek
  const all = messages.join('\n')  // Gabungkan semua pesan
  assert.ok(messages.length === 3)  // Cek: messages.length === 3 bernilai benar
  assert.equal(all.includes(KEY), false)  // Cek: all.includes(KEY) sama dengan false
  assert.equal(all.includes(enc), false)  // Cek: all.includes(enc) sama dengan false
  assert.equal(all.includes(SECRET), false)  // Cek: all.includes(SECRET) sama dengan false
})

// Tes: userId dan provider wajib diisi
test('userId and provider are required', () => {
  assert.throws(() => encryptByokKey(KEY, { userId: '', provider: 'anthropic' }), /userId/)  // userId kosong ditolak
  assert.throws(() => encryptByokKey(KEY, { userId: 'u', provider: '' }), /provider/)  // provider kosong ditolak
})

// Tes: karakter unicode dan masukan panjang tetap bolak-balik utuh
test('unicode and long input round trip', () => {
  const plain = 'kunci-ü-日本-' + 'z'.repeat(280)  // Kunci dengan karakter non-Latin dan 280 huruf
  assert.equal(decryptByokKey(encryptByokKey(plain, BIND), BIND), plain)  // Cek: decryptByokKey(encryptByokKey(plain, BIND), BIND) sama dengan plain
})
