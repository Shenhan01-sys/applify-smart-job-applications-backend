// Tes unit untuk services/rate-limit.service.ts: batas lamaran harian per pengguna (Free 10, Pro 20) dihitung dari tabel application_logs.
// Jenis: unit dengan database palsu (FakeDb di tests/helpers/fakeDb.ts, penyimpan baris di memori). Jalankan: npx tsx --test tests/rate-limit.test.ts
// Padanan Laravel: feature test dengan RefreshDatabase + factory, atau RateLimiter yang diuji dengan data tabel tiruan.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeDb } from './helpers/fakeDb.ts'  // FakeDb: pengganti klien Supabase yang menyimpan baris di array (tidak ada koneksi nyata)
import { RateLimitService, DAILY_APPLY_LIMIT, startOfUtcDay } from '../services/rate-limit.service.ts'  // layanan yang diuji, tabel batas per paket, dan pencari awal hari UTC

// ---- rate limit: one definition of "a submission" ---------------------------------------------------

const NOW = new Date('2026-11-18T10:00:00.000Z')  // "sekarang" dibekukan supaya hasil tes tidak berubah menurut jam mesin
// Pabrik baris log: satu lamaran sukses hari ini; field bisa ditimpa (seperti factory()->state([...]) di Laravel).
const logRow = (over: Record<string, any> = {}) => ({
  user_id: 'u1', action: 'apply', status: 'success', platform: 'greenhouse',
  created_at: '2026-11-18T08:00:00.000Z', ...over,
})
// Pembuat n baris log sekaligus.
const rows = (n: number, over: Record<string, any> = {}) => Array.from({ length: n }, () => logRow(over))

// Perilaku: yang dihitung hanya action apply/email_apply berstatus success, hari ini, milik user itu. Mencegah kuota terhitung salah.
test('checkUserQuota menghitung apply dan email_apply berstatus success, bukan action "submit"', async () => {
  // Data: 3 apply + 2 email_apply sah (=5), sisanya pengganggu yang tidak boleh dihitung.
  const db = new FakeDb({
    application_logs: [
      ...rows(3),
      ...rows(2, { action: 'email_apply' }),
      ...rows(5, { action: 'submit' }),  // action submit bukan lamaran: tidak dihitung
      ...rows(5, { status: 'ready' }),  // status ready belum sukses: tidak dihitung
      ...rows(5, { created_at: '2026-11-17T23:59:00.000Z' }),  // kemarin (sebelum 00.00 UTC): tidak dihitung
      ...rows(5, { user_id: 'u2' }),  // milik user lain: tidak dihitung
    ],
  })
  const q = await new RateLimitService(db as any).checkUserQuota('u1', NOW)  // hitung kuota u1 pada waktu beku
  assert.equal(q.used, 5)  // hanya 5 yang sah
  assert.equal(q.limit, 10)  // paket Free = 10
  assert.equal(q.remaining, 5)  // sisa 10 - 5
  assert.equal(q.allowed, true)  // masih boleh melamar
  assert.equal(q.tier, 'free')  // tanpa baris subscriptions, paket bawaan free
  assert.equal(q.resetsAt.toISOString(), '2026-11-19T00:00:00.000Z')  // kuota reset tengah malam UTC berikutnya
})

// Perilaku: paket diambil dari subscriptions.ai_model_tier; Pro batasnya 20.
test('checkUserQuota membaca paket dari subscriptions.ai_model_tier (pro = 20)', async () => {
  const db = new FakeDb({
    subscriptions: [{ user_id: 'u1', ai_model_tier: 'pro' }],  // u1 berlangganan pro
    application_logs: rows(15),  // 15 lamaran sukses
  })
  const q = await new RateLimitService(db as any).checkUserQuota('u1', NOW)
  assert.equal(q.tier, 'pro')  // paket terbaca pro
  assert.equal(q.limit, DAILY_APPLY_LIMIT.pro)  // batas = nilai konstanta Pro
  assert.equal(q.used, 15)
  assert.equal(q.allowed, true)  // 15 dari 20: masih boleh
})

// Perilaku: tepat di batas (10 dari 10) tidak diizinkan lagi.
test('checkUserQuota: tepat di batas harian = tidak diizinkan', async () => {
  const db = new FakeDb({ application_logs: rows(10) })
  const q = await new RateLimitService(db as any).checkUserQuota('u1', NOW)
  assert.equal(q.allowed, false)  // tidak diizinkan
  assert.equal(q.remaining, 0)  // sisa 0
})

// Perilaku: awal hari UTC memotong jam, menit, dan detik.
test('startOfUtcDay', () => {
  assert.equal(startOfUtcDay(new Date('2026-11-18T23:59:59.000Z')).toISOString(), '2026-11-18T00:00:00.000Z')
})

