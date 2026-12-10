// Tes unit + pembaca teks untuk services/quota-status.ts: kuota draf AI bulanan Free 10 dan Pro 100.
// Jenis: unit murni, ditambah pembacaan file Edge Function dan draf SQL sebagai teks. Jalankan: npx tsx --test tests/pro-monthly-quota.test.ts
// Padanan Laravel: tes konfigurasi batas paket (config/plans.php) + tes bahwa file migrasi memuat angka yang sama (assertStringContainsString).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'  // baca file sebagai teks
import path from 'node:path'
// Yang diimpor: konstanta kuota dan dua fungsi pembaca kuota.
import {
  DEFAULT_MONTHLY_QUOTA,
  FREE_MONTHLY_QUOTA,
  PRO_MONTHLY_QUOTA,
  monthlyQuotaForTier,
  parseQuotaStatus,
} from '../services/quota-status.ts'

// Catatan: batas sebenarnya tersimpan di kolom subscriptions.monthly_quota di database; backend hanya membaca hasilnya.
/**
 * Keputusan Hans 26 November 2026: kuota draf AI bulanan Pro 100, Free tetap 10.
 * Batas yang berlaku ada di kolom subscriptions.monthly_quota (dibaca get_quota_status / consume_monthly_apply);
 * backend hanya membaca hasilnya lewat parseQuotaStatus, jadi kuota Pro 100 harus terbaca apa adanya.
 */

const ROOT = path.resolve(import.meta.dirname, '../..')  // akar monorepo (dua tingkat di atas folder backend)

// Perilaku: Free 10, Pro 100; paket lain (kampus, kosong) dianggap Free.
test('konstanta kuota bulanan: Free 10, Pro 100, selain Pro dianggap Free', () => {
  assert.equal(FREE_MONTHLY_QUOTA, 10)  // Free 10
  assert.equal(PRO_MONTHLY_QUOTA, 100)  // Pro 100
  assert.equal(DEFAULT_MONTHLY_QUOTA, FREE_MONTHLY_QUOTA)  // bawaan = Free
  assert.equal(monthlyQuotaForTier('pro'), 100)  // pro huruf kecil
  assert.equal(monthlyQuotaForTier(' Pro '), 100)  // spasi dan huruf besar dinormalkan
  assert.equal(monthlyQuotaForTier('free'), 10)  // free 10
  assert.equal(monthlyQuotaForTier('kampus'), 10)  // paket tak dikenal: 10
  assert.equal(monthlyQuotaForTier(undefined), 10)  // undefined: 10
  assert.equal(monthlyQuotaForTier(null), 10)  // null: 10
})

// Perilaku: kuota Pro 100 terbaca apa adanya dari hasil get_quota_status, bukan jatuh ke bawaan 10.
test('parseQuotaStatus membaca kuota Pro 100 dari hasil get_quota_status, bukan bawaan 10', () => {
  const pro = parseQuotaStatus({ allowed: true, used: 37, quota: 100, limit_qty: 100, remaining: 63, tier: 'pro', period: '2026-11' })  // hasil RPC tiruan: pengguna Pro sudah memakai 37
  assert.deepEqual(pro, { quota: 100, used: 37, remaining: 63, allowed: true })  // hasil terurai: quota 100, sisa 63
  const proFull = parseQuotaStatus({ allowed: false, used: 100, quota: 100, limit_qty: 100, remaining: 0 })
  assert.equal(proFull.allowed, false)  // Pro habis: tidak diizinkan
  assert.equal(proFull.remaining, 0)  // sisa 0
  // Baris Free tetap 10.
  assert.equal(parseQuotaStatus({ used: 3, limit_qty: 10, remaining: 7 }).quota, 10)  // tanpa field quota, dipakai limit_qty (10)
  // Tanpa baris (akun baru) = kuota Free.
  assert.deepEqual(parseQuotaStatus(null), { quota: 10, used: 0, remaining: 10, allowed: true })  // null: bawaan Free 10 dan boleh
})

// Perilaku: konstanta backend identik dengan salinan di Edge Function frontend (bila repo frontend ada).
test('salinan konstanta backend sama dengan Edge Function frontend', (t) => {
  const edge = path.join(ROOT, 'applify-smart-job-applications/supabase/functions/_shared/quota.ts')  // lokasi file Edge Function kuota
  if (!existsSync(edge)) return t.skip('repo frontend tidak ada di samping backend')  // repo frontend tidak ada: tes dilewati (skip), bukan gagal
  const src = readFileSync(edge, 'utf8')
  assert.match(src, /FREE_MONTHLY_QUOTA = 10/)  // Edge Function memuat Free 10
  assert.match(src, /PRO_MONTHLY_QUOTA = 100/)  // Edge Function memuat Pro 100
})

// Perilaku: draf migrasi SQL memakai angka yang sama dan tidak berisi perintah yang merusak data.
test('draf SQL kuota Pro 100 memakai angka yang sama dan tidak merusak data', (t) => {
  const file = path.join(ROOT, 'database/migrations/DRAFT_2026-11-26_pro_monthly_quota_100.sql')
  if (!existsSync(file)) return t.skip('folder database/migrations tidak tersedia di samping backend')  // file migrasi tidak ada: dilewati
  const sql = readFileSync(file, 'utf8')  // baca SQL dan buang baris komentar (--) supaya komentar tidak ikut diperiksa
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
  assert.match(sql, new RegExp(`CASE WHEN v_is_pro THEN ${PRO_MONTHLY_QUOTA} ELSE ${FREE_MONTHLY_QUOTA} END`))  // ada CASE yang memilih 100 untuk Pro dan 10 untuk Free
  assert.match(sql, new RegExp(`SET monthly_quota = ${PRO_MONTHLY_QUOTA}`))  // ada UPDATE yang menyetel kuota Pro yang sudah ada
  assert.match(sql, /BEFORE INSERT OR UPDATE OF ai_model_tier ON public\.subscriptions/)  // ada trigger saat tier berubah
  assert.doesNotMatch(sql, /DROP TABLE|DROP COLUMN|TRUNCATE|DELETE\s+FROM/i)  // tidak ada DROP/TRUNCATE/DELETE
})
