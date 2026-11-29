import test from 'node:test'
import assert from 'node:assert/strict'
import {
  EXT_PLAN_LLM_TIMEOUT_MS,
  EXT_PLAN_REQUEST_TIMEOUT_MS,
  ExtensionPlanner,
  ExtensionPlanTimeoutError,
  invalidatePlannerContextCache,
} from '../services/extension-planner.js'
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'

/**
 * Batas waktu seluruh permintaan: anggaran LLM 20 detik, seluruh permintaan 35 detik (ekstensi menunggu 45 detik).
 * Bila LLM habis waktu, server mengembalikan rencana deterministik plus pertanyaan, bukan permintaan yang menggantung.
 */

const CONTROLS = [
  { controlId: 'first', kind: 'text', label: 'First Name', required: true },
  { controlId: 'why', kind: 'textarea', label: 'Why do you want to work here?', required: true },
]

const seedDb = () =>
  makeExtensionTestDb({
    jobs: [{ id: 'job-dl', title: 'Engineer', company: 'Acme', description: '', location: 'Remote' }],
    profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', location: 'Yogyakarta, Indonesia' }],
  }).db

const planWith = (planner: ExtensionPlanner, db: any = seedDb()) => {
  invalidatePlannerContextCache()
  return planner.planForm({ db, userId: USER_ID, jobId: 'job-dl', pageUrl: 'https://job-boards.greenhouse.io/acme/jobs/1', rawControls: CONTROLS })
}

test('batas bawaan: LLM 20 detik, seluruh permintaan 35 detik, di bawah 45 detik tunggu ekstensi', () => {
  assert.equal(EXT_PLAN_LLM_TIMEOUT_MS, 20_000)
  assert.equal(EXT_PLAN_REQUEST_TIMEOUT_MS, 35_000)
  assert.ok(EXT_PLAN_REQUEST_TIMEOUT_MS < 45_000 && EXT_PLAN_REQUEST_TIMEOUT_MS > EXT_PLAN_LLM_TIMEOUT_MS)
})

test('LLM tiruan yang tidak pernah selesai: rencana deterministik kembali tepat waktu dengan pertanyaan dan aiError', async () => {
  let called = 0
  const planner = new ExtensionPlanner(
    () => {
      called++
      return new Promise(() => undefined)
    },
    Date.now,
    80,
    5_000
  )
  const t0 = Date.now()
  const res = await planWith(planner)
  const elapsed = Date.now() - t0
  assert.equal(called, 1)
  assert.ok(elapsed < 1_000, `kembali dalam ${elapsed} ms`)
  assert.equal(res.aiError, 'ai_failed')
  assert.equal(res.blocked, null)
  assert.equal(res.actions.find((a) => a.controlId === 'first')?.value, 'Hans')
  assert.equal(res.actions.find((a) => a.controlId === 'why'), undefined)
  assert.deepEqual(res.pendingQuestions.map((q) => q.label), ['Why do you want to work here?'])
})

test('LLM tiruan lambat yang selesai sesudah anggaran: hasilnya tidak dipakai dan tidak ada penolakan tak tertangani', async () => {
  const late = JSON.stringify({ actions: [{ controlId: 'why', value: 'Jawaban terlambat' }] })
  const planner = new ExtensionPlanner(
    () => new Promise((resolve) => setTimeout(() => resolve({ model: 'm', text: late }), 250)),
    Date.now,
    60,
    5_000
  )
  const res = await planWith(planner)
  assert.equal(res.aiError, 'ai_failed')
  assert.equal(res.actions.find((a) => a.controlId === 'why'), undefined)
  await new Promise((r) => setTimeout(r, 300))
})

test('LLM tiruan yang menolak setelah anggaran habis tidak menjadi penolakan tak tertangani', async () => {
  const planner = new ExtensionPlanner(
    () => new Promise((_, reject) => setTimeout(() => reject(new Error('provider down')), 200)),
    Date.now,
    50,
    5_000
  )
  const res = await planWith(planner)
  assert.equal(res.aiError, 'ai_failed')
  await new Promise((r) => setTimeout(r, 250))
})

test('sisa waktu permintaan lebih kecil dari anggaran LLM: LLM dipangkas, hasil tetap rencana deterministik (bukan 504)', async () => {
  const planner = new ExtensionPlanner(() => new Promise(() => undefined), Date.now, 10_000, 1_000)
  const t0 = Date.now()
  const res = await planWith(planner)
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 1_000, `kembali dalam ${elapsed} ms, sebelum batas permintaan`)
  assert.equal(res.aiError, 'ai_failed')
  assert.equal(res.actions.find((a) => a.controlId === 'first')?.value, 'Hans')
})

test('LLM cepat: tidak ada galat dan jawaban dipakai (kasus normal tidak berubah)', async () => {
  const answer = 'Saya ingin belajar dan berkontribusi di tim engineering.'
  const planner = new ExtensionPlanner(
    async () => ({ model: 'm', text: JSON.stringify({ actions: [{ controlId: 'why', value: answer }] }) }),
    Date.now,
    80,
    5_000
  )
  const res = await planWith(planner)
  assert.equal(res.aiError, null)
  assert.equal(res.actions.find((a) => a.controlId === 'why')?.value, answer)
})

test('database yang menggantung: permintaan gagal dengan 504 plan_timeout tepat waktu, bukan menggantung', async () => {
  const never = { then: () => undefined } as any
  const builder: any = new Proxy(
    {},
    {
      get: (_t, prop) => (prop === 'then' ? never.then : () => builder),
    }
  )
  const hangingDb = { from: () => builder } as any
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: '{"actions":[]}' }), Date.now, 50, 150)
  const t0 = Date.now()
  await assert.rejects(planWith(planner, hangingDb), (err: any) => {
    assert.ok(err instanceof ExtensionPlanTimeoutError)
    assert.equal(err.statusCode, 504)
    assert.equal(err.code, 'plan_timeout')
    return true
  })
  assert.ok(Date.now() - t0 < 1_000)
})
