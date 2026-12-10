// Tes unit untuk batas waktu ExtensionPlanner.planForm (services/extension-planner.ts): bila model AI lambat atau menggantung, rencana deterministik tetap dikembalikan tepat waktu; bila database menggantung, permintaan gagal 504 plan_timeout.
// Konsep: AI tidak dipercaya selesai tepat waktu. Anggaran bawaan LLM 20 detik dan seluruh permintaan 35 detik, di bawah batas tunggu ekstensi 45 detik. Model dipalsukan dengan Promise yang tidak pernah selesai atau selesai terlambat. Padanan Laravel: Http::timeout dan fake respons lambat. Jalankan dengan npx tsx --test pada berkas tes ini.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import {  // Impor planner dan konstanta batas waktu
  EXT_PLAN_LLM_TIMEOUT_MS,  // Impor EXT_PLAN_LLM_TIMEOUT_MS
  EXT_PLAN_REQUEST_TIMEOUT_MS,  // Impor EXT_PLAN_REQUEST_TIMEOUT_MS
  ExtensionPlanner,  // Impor ExtensionPlanner
  ExtensionPlanTimeoutError,  // Impor ExtensionPlanTimeoutError
  invalidatePlannerContextCache,  // Impor invalidatePlannerContextCache
} from '../services/extension-planner.js'  // Sumber impor: ../services/extension-planner.js
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor makeExtensionTestDb, USER_ID dari ./extension-test-db.js

/**
 * Batas waktu seluruh permintaan: anggaran LLM 20 detik, seluruh permintaan 35 detik (ekstensi menunggu 45 detik).
 * Bila LLM habis waktu, server mengembalikan rencana deterministik plus pertanyaan, bukan permintaan yang menggantung.
 */

const CONTROLS = [  // Daftar kontrol formulir uji
  { controlId: 'first', kind: 'text', label: 'First Name', required: true },
  { controlId: 'why', kind: 'textarea', label: 'Why do you want to work here?', required: true },
]

const seedDb = () =>  // Pembuat database dengan data minimal
  makeExtensionTestDb({
    jobs: [{ id: 'job-dl', title: 'Engineer', company: 'Acme', description: '', location: 'Remote' }],
    profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', location: 'Yogyakarta, Indonesia' }],
  }).db

const planWith = (planner: ExtensionPlanner, db: any = seedDb()) => {  // Pembantu: jalankan planForm dengan planner dan database tertentu
  invalidatePlannerContextCache()
  return planner.planForm({ db, userId: USER_ID, jobId: 'job-dl', pageUrl: 'https://job-boards.greenhouse.io/acme/jobs/1', rawControls: CONTROLS })
}

// Tes: batas bawaan LLM 20 detik, seluruh permintaan 35 detik, di bawah 45 detik tunggu ekstensi
test('batas bawaan: LLM 20 detik, seluruh permintaan 35 detik, di bawah 45 detik tunggu ekstensi', () => {
  assert.equal(EXT_PLAN_LLM_TIMEOUT_MS, 20_000)  // Cek: EXT_PLAN_LLM_TIMEOUT_MS sama dengan 20_000
  assert.equal(EXT_PLAN_REQUEST_TIMEOUT_MS, 35_000)  // Cek: EXT_PLAN_REQUEST_TIMEOUT_MS sama dengan 35_000
  assert.ok(EXT_PLAN_REQUEST_TIMEOUT_MS < 45_000 && EXT_PLAN_REQUEST_TIMEOUT_MS > EXT_PLAN_LLM_TIMEOUT_MS)
})

// Tes: LLM tiruan yang tidak pernah selesai; rencana deterministik kembali tepat waktu
test('LLM tiruan yang tidak pernah selesai: rencana deterministik kembali tepat waktu dengan pertanyaan dan aiError', async () => {
  let called = 0  // Penghitung panggilan
  const planner = new ExtensionPlanner(  // Planner dengan LLM yang tidak pernah selesai
    () => {
      called++
      return new Promise(() => undefined)
    },
    Date.now,
    80,
    5_000
  )
  const t0 = Date.now()  // Catat waktu mulai
  const res = await planWith(planner)  // Minta rencana
  const elapsed = Date.now() - t0  // Waktu yang terpakai
  assert.equal(called, 1)  // Cek: called sama dengan 1
  assert.ok(elapsed < 1_000, `kembali dalam ${elapsed} ms`)  // Cek: elapsed < 1_000 bernilai benar
  assert.equal(res.aiError, 'ai_failed')  // Cek: res.aiError sama dengan 'ai_failed'
  assert.equal(res.blocked, null)  // Cek: res.blocked sama dengan null
  assert.equal(res.actions.find((a) => a.controlId === 'first')?.value, 'Hans')  // Cek: res.actions.find((a) => a.controlId === 'first')?.value sama dengan 'Hans'
  assert.equal(res.actions.find((a) => a.controlId === 'why'), undefined)  // Cek: res.actions.find((a) => a.controlId === 'why') sama dengan undefined
  assert.deepEqual(res.pendingQuestions.map((q) => q.label), ['Why do you want to work here?'])
})

// Tes: LLM lambat yang selesai sesudah anggaran; hasilnya tidak dipakai dan tidak ada galat
test('LLM tiruan lambat yang selesai sesudah anggaran: hasilnya tidak dipakai dan tidak ada penolakan tak tertangani', async () => {
  const late = JSON.stringify({ actions: [{ controlId: 'why', value: 'Jawaban terlambat' }] })  // Balasan terlambat
  const planner = new ExtensionPlanner(  // Planner dengan LLM lambat
    () => new Promise((resolve) => setTimeout(() => resolve({ model: 'm', text: late }), 250)),
    Date.now,
    60,
    5_000
  )
  const res = await planWith(planner)  // Minta rencana
  assert.equal(res.aiError, 'ai_failed')  // Cek: res.aiError sama dengan 'ai_failed'
  assert.equal(res.actions.find((a) => a.controlId === 'why'), undefined)  // Cek: res.actions.find((a) => a.controlId === 'why') sama dengan undefined
  await new Promise((r) => setTimeout(r, 300))  // Tunggu sampai balasan terlambat tiba
})

// Tes: LLM yang menolak setelah anggaran habis tidak menjadi penolakan tak tertangani
test('LLM tiruan yang menolak setelah anggaran habis tidak menjadi penolakan tak tertangani', async () => {
  const planner = new ExtensionPlanner(  // Planner dengan LLM yang menolak terlambat
    () => new Promise((_, reject) => setTimeout(() => reject(new Error('provider down')), 200)),
    Date.now,
    50,
    5_000
  )
  const res = await planWith(planner)  // Minta rencana
  assert.equal(res.aiError, 'ai_failed')  // Cek: res.aiError sama dengan 'ai_failed'
  await new Promise((r) => setTimeout(r, 250))  // Tunggu sampai penolakan terjadi
})

// Tes: sisa waktu permintaan lebih kecil dari anggaran LLM; LLM dipangkas, hasil tetap rencana deterministik
test('sisa waktu permintaan lebih kecil dari anggaran LLM: LLM dipangkas, hasil tetap rencana deterministik (bukan 504)', async () => {
  const planner = new ExtensionPlanner(() => new Promise(() => undefined), Date.now, 10_000, 1_000)  // Planner dengan LLM yang menggantung
  const t0 = Date.now()  // Catat waktu mulai
  const res = await planWith(planner)  // Minta rencana
  const elapsed = Date.now() - t0  // Waktu yang terpakai
  assert.ok(elapsed < 1_000, `kembali dalam ${elapsed} ms, sebelum batas permintaan`)  // Cek: elapsed < 1_000 bernilai benar
  assert.equal(res.aiError, 'ai_failed')  // Cek: res.aiError sama dengan 'ai_failed'
  assert.equal(res.actions.find((a) => a.controlId === 'first')?.value, 'Hans')  // Cek: res.actions.find((a) => a.controlId === 'first')?.value sama dengan 'Hans'
})

// Tes: LLM cepat; tidak ada galat dan jawaban dipakai (kasus normal tidak berubah)
test('LLM cepat: tidak ada galat dan jawaban dipakai (kasus normal tidak berubah)', async () => {
  const answer = 'Saya ingin belajar dan berkontribusi di tim engineering.'  // Jawaban model
  const planner = new ExtensionPlanner(  // Planner dengan LLM cepat
    async () => ({ model: 'm', text: JSON.stringify({ actions: [{ controlId: 'why', value: answer }] }) }),
    Date.now,
    80,
    5_000
  )
  const res = await planWith(planner)  // Minta rencana
  assert.equal(res.aiError, null)  // Cek: res.aiError sama dengan null
  assert.equal(res.actions.find((a) => a.controlId === 'why')?.value, answer)  // Cek: res.actions.find((a) => a.controlId === 'why')?.value sama dengan answer
})

// Tes: database yang menggantung; permintaan gagal 504 plan_timeout tepat waktu
test('database yang menggantung: permintaan gagal dengan 504 plan_timeout tepat waktu, bukan menggantung', async () => {
  const never = { then: () => undefined } as any  // Janji yang tidak pernah selesai
  const builder: any = new Proxy(  // Pembangun query palsu (Proxy) yang menggantung
    {},
    {
      get: (_t, prop) => (prop === 'then' ? never.then : () => builder),
    }
  )
  const hangingDb = { from: () => builder } as any  // Database yang menggantung
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: '{"actions":[]}' }), Date.now, 50, 150)  // Planner dengan model palsu
  const t0 = Date.now()  // Catat waktu mulai
  await assert.rejects(planWith(planner, hangingDb), (err: any) => {  // Harus ditolak dengan galat plan_timeout
    assert.ok(err instanceof ExtensionPlanTimeoutError)  // Cek: err instanceof ExtensionPlanTimeoutError bernilai benar
    assert.equal(err.statusCode, 504)  // Cek: err.statusCode sama dengan 504
    assert.equal(err.code, 'plan_timeout')  // Cek: err.code sama dengan 'plan_timeout'
    return true
  })
  assert.ok(Date.now() - t0 < 1_000)  // Cek: Date.now() - t0 < 1_000 bernilai benar
})
