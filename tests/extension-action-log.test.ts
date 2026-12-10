// Tes integrasi untuk sanitizeActionLog dan route report-run ekstensi (services/extension-action-log, api/routes/extension): log aksi pengisian formulir dari ekstensi disaring sebelum disimpan.
// Yang dijamin: hanya daftar kunci tertutup yang disalin (nilai isian dan label tidak pernah masuk), jumlah dan panjang dibatasi, klien lama tanpa log tetap diterima. Database dengan makeExtensionTestDb. Padanan Laravel: feature test dengan sanitasi input. Jalankan: npx tsx --test tests/extension-action-log.test.ts
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { MAX_ACTION_LOG, sanitizeActionLog } from '../services/extension-runner.js'  // Impor MAX_ACTION_LOG, sanitizeActionLog dari ../services/extension-runner.js
import { buildApp, issueToken, makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor buildApp, issueToken, makeExtensionTestDb, USER_ID dari ./extension-test-db.js

const NOW = new Date('2026-11-24T05:00:00Z')  // Waktu acuan tetap
const FUTURE = '2026-11-24T12:00:00Z'  // Konstanta data uji FUTURE
const APPROVAL = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'  // Konstanta data uji APPROVAL
const PAGE_URL = 'https://www.kalibrr.com/c/acme/jobs/1/apply'  // Konstanta data uji PAGE_URL

// Menyiapkan database, aplikasi, token, dan pelapor report-run
async function setup() {
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    approval_requests: [{ id: APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: FUTURE, job_title: 'Backend', company: 'Acme' }],
    jobs: [{ id: 'job-1', platform_source: 'kalibrr', title: 'Backend Engineer', company: 'Acme', external_url: 'https://www.kalibrr.com/c/acme/jobs/1' }],
    ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' }],
    subscriptions: [{ user_id: USER_ID, ai_model_tier: 'free' }],
  })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })  // Aplikasi ekstensi uji dengan jam tetap
  const token = await issueToken(app)  // Token ekstensi
  const report = (payload: Record<string, unknown>) =>  // Pembantu: kirim laporan run
    app.inject({  // Permintaan palsu
      method: 'POST',
      url: '/api/extension/report-run',
      headers: { authorization: `Bearer ${token}` },
      payload: { approvalId: APPROVAL, jobId: 'job-1', pageUrl: PAGE_URL, ...payload },
    })
  return { store, report }  // Kembalikan database dan pelapor
}

// Tes: daftar tertutup; kunci asing (nilai, label) tidak disalin, ref dan alasan dibatasi
test('sanitizeActionLog: daftar tertutup, kunci asing (nilai, label) tidak disalin, ref dan alasan dibersihkan', () => {
  const out = sanitizeActionLog([  // Masukan campur
    { step: 1, ref: 'c1', kind: 'text', action: 'set', result: 'verified', value: 'Budi Santoso', label: 'Nama lengkap', text: 'isi halaman' },  // Baris data uji
    { step: 2, ref: 'c2 <x>', kind: 'weird', action: 'select', result: 'unverified', reason: 'option_ambiguous' },  // Baris data uji
    { step: 3, ref: 'c3', kind: 'file', action: 'attach', result: 'missing', reason: 'Jl. Merdeka 5' },  // Baris data uji
    { ref: 'c4', kind: 'text', action: 'hack', result: 'verified' },  // Baris data uji
    { ref: 'c5', kind: 'text', action: 'set', result: 'ok' },  // Baris data uji
    'bukan objek',
    null,  // Entri bukan objek
    ['larik'],
  ])
  assert.deepEqual(out, [
    { step: 1, ref: 'c1', kind: 'text', action: 'set', result: 'verified' },
    { step: 2, ref: 'c2x', kind: 'other', action: 'select', result: 'unverified', reason: 'option_ambiguous' },
    { step: 3, ref: 'c3', kind: 'file', action: 'attach', result: 'missing' },
  ])
  const json = JSON.stringify(out)  // Serialisasi untuk mencari kebocoran
  for (const leak of ['Budi', 'Nama lengkap', 'isi halaman', 'Merdeka']) assert.ok(!json.includes(leak), leak)  // Ulangi untuk setiap data: cek: json.includes(leak) bernilai salah
})

// Tes: bukan larik menjadi kosong; jumlah dan nomor langkah dibatasi
test('sanitizeActionLog: bukan larik menjadi kosong, jumlah dan nomor langkah dibatasi', () => {
  for (const bad of [undefined, null, 'x', 7, {}, { 0: { action: 'set', result: 'verified' } }]) assert.deepEqual(sanitizeActionLog(bad), [], String(bad))  // Ulangi untuk setiap data: cek: sanitizeActionLog(bad) berisi sama persis dengan []
  const many = Array.from({ length: MAX_ACTION_LOG + 100 }, (_, i) => ({ step: i % 50, ref: `c${i}`, kind: 'text', action: 'set', result: 'verified' }))  // Entri sebanyak batas ditambah 100
  const out = sanitizeActionLog(many)  // Saring
  assert.equal(out.length, MAX_ACTION_LOG)  // Cek: out.length sama dengan MAX_ACTION_LOG
  assert.ok(out.every((e) => e.step >= 1 && e.step <= 20))  // Cek: out.every((e) => e.step >= 1 && e.step <= 20) bernilai benar
  assert.equal(sanitizeActionLog([{ ref: 'x'.repeat(300), action: 'skip', result: 'skipped' }])[0].ref.length, 64)
})

// Tes: report-run menyaring actionLog dan menyimpan ke details.action_log; nilai isian tidak pernah masuk
test('report-run: actionLog disaring dan disimpan ke details.action_log; nilai isian tidak pernah masuk database', async () => {
  const { store, report } = await setup()  // Siapkan
  const res = await report({  // Kirim laporan
    outcome: 'incomplete',
    filledCount: 1,
    // Kunci tak dikenal di tingkat atas tetap diterima (tidak ada validator yang menolak), hanya diabaikan.
    unknownTopLevel: { anything: true },
    actionLog: [
      { step: 1, ref: 'c1', kind: 'text', action: 'set', result: 'verified', value: 'NILAI-RAHASIA-123' },
      { step: 1, ref: 'c2', kind: 'radio', action: 'check', result: 'unverified', reason: 'option_ambiguous' },
      { step: 2, ref: 'next_step', kind: 'button', action: 'click', result: 'unverified', reason: 'page_unchanged' },
    ],
  })
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.deepEqual(store.tables.application_logs[0].details.action_log, [  // Log tersimpan
    { step: 1, ref: 'c1', kind: 'text', action: 'set', result: 'verified' },
    { step: 1, ref: 'c2', kind: 'radio', action: 'check', result: 'unverified', reason: 'option_ambiguous' },
    { step: 2, ref: 'next_step', kind: 'button', action: 'click', result: 'unverified', reason: 'page_unchanged' },
  ])
  assert.ok(!JSON.stringify(store.tables).includes('NILAI-RAHASIA-123'))  // Cek: JSON.stringify(store.tables).includes('NILAI-RAHASIA-123') bernilai salah
})

// Tes: tanpa actionLog (klien lama) atau kosong, kunci action_log tidak ditulis; laporan tetap diterima
test('report-run: tanpa actionLog (klien lama) atau actionLog kosong, kunci action_log tidak ditulis; 300 entri dipotong jadi 200', async () => {
  const { store, report } = await setup()  // Siapkan
  assert.equal((await report({ outcome: 'ready', filledCount: 1 })).statusCode, 200)  // Cek: (await report({ outcome: 'ready', filledCount: 1 })).statusCode sama dengan 200
  assert.equal('action_log' in store.tables.application_logs[0].details, false)  // Cek: 'action_log' in store.tables.application_logs[0].details sama dengan false
  assert.equal((await report({ outcome: 'ready', filledCount: 1, actionLog: [] })).statusCode, 200)
  assert.equal('action_log' in store.tables.application_logs[1].details, false)  // Cek: 'action_log' in store.tables.application_logs[1].details sama dengan false
  assert.equal((await report({ outcome: 'ready', filledCount: 1, actionLog: 'bukan larik' })).statusCode, 200)
  assert.equal('action_log' in store.tables.application_logs[2].details, false)  // Cek: 'action_log' in store.tables.application_logs[2].details sama dengan false

  const many = Array.from({ length: 300 }, (_, i) => ({ step: 1, ref: `c${i}`, kind: 'text', action: 'set', result: 'verified' }))  // 300 entri
  assert.equal((await report({ outcome: 'incomplete', filledCount: 1, actionLog: many })).statusCode, 200)
  assert.equal(store.tables.application_logs[3].details.action_log.length, MAX_ACTION_LOG)  // Cek: store.tables.application_logs[3].details.action_log.length sama dengan MAX_ACTION_LOG
})
