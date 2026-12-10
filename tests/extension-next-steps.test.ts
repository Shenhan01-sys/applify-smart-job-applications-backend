// Tes unit dan integrasi untuk sanitizeNextSteps dan route report-run ekstensi: langkah lanjutan (misalnya next_page) yang dilaporkan ekstensi disaring sebelum disimpan di details.next_steps.
// Aturan: hanya jenis yang dikenal, label dibersihkan dan dibatasi, duplikat dan kunci asing dibuang, dan klien lama tanpa nextSteps tidak menambah kunci. Padanan Laravel: unit test sanitasi dan feature test. Database dengan makeExtensionTestDb. Jalankan dengan npx tsx --test pada berkas tes ini.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { MAX_NEXT_STEPS, sanitizeNextSteps } from '../services/extension-runner.js'  // Impor MAX_NEXT_STEPS, sanitizeNextSteps dari ../services/extension-runner.js
import { buildApp, issueToken, makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor buildApp, issueToken, makeExtensionTestDb, USER_ID dari ./extension-test-db.js

// Uji live 26 November 2026 (JobStreet, QA Tester Intern): ekstensi berhenti di editor Riwayat karier tanpa tombol
// kirim akhir. Laporannya membawa `nextSteps` supaya kartu Persetujuan bisa menunjukkan langkah berikutnya.

const NOW = new Date('2026-11-26T05:00:00Z')  // Waktu acuan tetap
const FUTURE = '2026-11-27T12:00:00Z'  // Konstanta data uji FUTURE
const APPROVAL = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'  // Konstanta data uji APPROVAL
const PAGE_URL = 'https://id.jobstreet.com/id/job/1/apply/profile'  // Konstanta data uji PAGE_URL

// Menyiapkan database, aplikasi, token, dan pelapor report-run
async function setup() {
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    approval_requests: [{ id: APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: FUTURE, job_title: 'QA Tester Intern', company: 'Acme' }],
    jobs: [{ id: 'job-1', platform_source: 'jobstreet', title: 'QA Tester Intern', company: 'Acme', external_url: 'https://id.jobstreet.com/id/job/1' }],
    ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' }],
    subscriptions: [{ user_id: USER_ID, ai_model_tier: 'free' }],
  })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })  // Aplikasi ekstensi uji
  const token = await issueToken(app)  // Token ekstensi
  const report = (payload: Record<string, unknown>) =>  // Pembantu: kirim laporan run
    app.inject({
      method: 'POST',
      url: '/api/extension/report-run',
      headers: { authorization: `Bearer ${token}` },
      payload: { approvalId: APPROVAL, jobId: 'job-1', pageUrl: PAGE_URL, ...payload },
    })
  return { store, report }
}

// Tes: sanitizeNextSteps menerima jenis dikenal saja; label dibersihkan, duplikat dan kunci asing dibuang
test('sanitizeNextSteps: jenis dikenal saja, label dibersihkan, duplikat dan kunci asing dibuang', () => {
  const out = sanitizeNextSteps([  // Masukan campur
    { kind: 'subform_save', label: '  Simpan jabatan  ', value: 'rahasia' },  // Baris data uji
    { kind: 'next_page', label: 'Review dan kirim' },  // Baris data uji
    { kind: 'next_page', label: 'Review dan kirim' },  // Baris data uji
    { kind: 'upload_file', label: 'Unggah CV\nsecara manual' },  // Baris data uji
    { kind: 'answer_required', label: 'Jawab 2 pertanyaan wajib' },  // Baris data uji
    { kind: 'login', label: 'Masuk ke akunmu' },  // Baris data uji
    { kind: 'hack', label: 'Tidak dikenal' },  // Baris data uji
    { kind: 'next_page', label: '' },  // Baris data uji
    { kind: 'next_page' },  // Baris data uji
    'bukan objek',
    null,
  ])
  assert.deepEqual(out, [
    { kind: 'subform_save', label: 'Simpan jabatan' },  // Baris data uji
    { kind: 'next_page', label: 'Review dan kirim' },  // Baris data uji
    { kind: 'upload_file', label: 'Unggah CV secara manual' },  // Baris data uji
    { kind: 'answer_required', label: 'Jawab 2 pertanyaan wajib' },  // Baris data uji
    { kind: 'login', label: 'Masuk ke akunmu' },
  ])
  assert.ok(!JSON.stringify(out).includes('rahasia'))  // Cek: JSON.stringify(out).includes('rahasia') bernilai salah
})

// Tes: bukan larik menjadi kosong; jumlah dan panjang label dibatasi
test('sanitizeNextSteps: bukan larik menjadi kosong, jumlah dan panjang label dibatasi', () => {
  for (const bad of [undefined, null, 'x', 7, {}]) assert.deepEqual(sanitizeNextSteps(bad), [], String(bad))  // Ulangi untuk setiap data: cek: sanitizeNextSteps(bad) berisi sama persis dengan []
  const many = Array.from({ length: 20 }, (_, i) => ({ kind: 'next_page', label: `Langkah ${i}` }))  // Dua puluh langkah
  assert.equal(sanitizeNextSteps(many).length, MAX_NEXT_STEPS)  // Cek: sanitizeNextSteps(many).length sama dengan MAX_NEXT_STEPS
  assert.equal(sanitizeNextSteps([{ kind: 'next_page', label: 'x'.repeat(400) }])[0].label.length, 120)
})

// Tes: report-run menyaring nextSteps dan menyimpan ke details.next_steps tanpa perubahan skema
test('report-run: nextSteps disaring dan disimpan ke details.next_steps tanpa perubahan skema', async () => {
  const { store, report } = await setup()  // Siapkan
  const res = await report({  // Kirim laporan
    outcome: 'incomplete',
    filledCount: 12,
    nextSteps: [
      { kind: 'subform_save', label: 'Simpan jabatan' },
      { kind: 'next_page', label: 'Review dan kirim' },
      { kind: 'bukan_jenis', label: 'dibuang' },
    ],
  })
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.deepEqual(store.tables.application_logs[0].details.next_steps, [
    { kind: 'subform_save', label: 'Simpan jabatan' },
    { kind: 'next_page', label: 'Review dan kirim' },
  ])
})

// Tes: tanpa nextSteps (klien lama) atau kosong, kunci next_steps tidak ditulis
test('report-run: tanpa nextSteps (klien lama) atau kosong, kunci next_steps tidak ditulis', async () => {
  const { store, report } = await setup()  // Siapkan
  assert.equal((await report({ outcome: 'incomplete', filledCount: 1 })).statusCode, 200)  // Cek: (await report({ outcome: 'incomplete', filledCount: 1 })).statusCode sama dengan 200
  assert.equal('next_steps' in store.tables.application_logs[0].details, false)  // Cek: 'next_steps' in store.tables.application_logs[0].details sama dengan false
  assert.equal((await report({ outcome: 'incomplete', filledCount: 1, nextSteps: [] })).statusCode, 200)
  assert.equal('next_steps' in store.tables.application_logs[1].details, false)  // Cek: 'next_steps' in store.tables.application_logs[1].details sama dengan false
  assert.equal((await report({ outcome: 'incomplete', filledCount: 1, nextSteps: 'bukan larik' })).statusCode, 200)
  assert.equal('next_steps' in store.tables.application_logs[2].details, false)  // Cek: 'next_steps' in store.tables.application_logs[2].details sama dengan false
})
