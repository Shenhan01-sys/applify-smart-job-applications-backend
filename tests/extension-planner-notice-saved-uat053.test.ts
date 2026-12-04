import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runPlanner } from './helpers/plannerHarness.ts'

// STATUS UAT-053: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-planner-notice-saved-uat053.test.ts) | E2E BELUM
//
// UAT-053 dibuka lagi. Pengguna tanpa `notice_period` di Pengaturan (responden UAT yang menjawab di kartu) hanya punya jawaban tersimpan.
// Jawaban tersimpan "Bisa segera" (baris `user_form_answers` produksi 3 Des 2026 03:16 dan 03:19 UTC, label ESB radio dan Dealls teks)
// dulu diketik apa adanya di kolom Dealls yang hanya menerima angka, dan tidak cocok dengan pilihan radio ESB.

const DEALLS = JSON.parse(readFileSync(new URL('./fixtures/uat053-dealls-artra-notice-period.json', import.meta.url), 'utf8'))
const PROD = JSON.parse(readFileSync(new URL('./fixtures/uat029-030-saved-answers-production.json', import.meta.url), 'utf8'))
const S = PROD.saved
const N = PROD.notice
const PAGE = 'https://dealls.com/loker/qa-engineer-internship-for-maternity~pt-artra-intra-teknologi'
const JOB = { title: 'QA Engineer Internship', company: 'PT Artra Intra Teknologi', location: 'Jakarta' }
const dealls = DEALLS.notice

const run = (opts: Record<string, unknown>) => runPlanner({ pageUrl: PAGE, job: JOB, skills: [], ai: { actions: [] }, ...opts } as any)

test('UAT-053: Pengaturan kosong, jawaban tersimpan "Bisa segera": kolom teks Dealls diisi "0" (bukan kata) dan tidak ditanyakan', async () => {
  for (const notice_period of [null, undefined]) {
    const { byId, asked } = await run({ controls: [dealls], answers: [S.noticeDealls], settings: { notice_period } })
    assert.equal(byId.applify_c_1?.value, '0', String(notice_period))
    assert.equal(byId.applify_c_1?.source, 'saved')
    assert.ok(!asked.includes(dealls.label), JSON.stringify(asked))
  }
})

test('UAT-053: jawaban tersimpan dari radio ESB ("Bisa segera") ikut terbaca di kolom teks Dealls lewat pencocokan label', async () => {
  const { byId } = await run({ controls: [dealls], answers: [S.noticeEsb] })
  assert.equal(byId.applify_c_1?.value, '0')
})

test('UAT-053: radio ESB "How long is your notice period?" memilih "Can join ASAP" dari jawaban tersimpan "Bisa segera"', async () => {
  const { byId, asked } = await run({ controls: [N.esbRadio], answers: [S.noticeEsb] })
  assert.equal(byId.rg_9?.value, 'Can join ASAP')
  assert.equal(byId.rg_9?.source, 'saved')
  assert.ok(!asked.includes('How long is your notice period?'), JSON.stringify(asked))
})

test('UAT-053: Pengaturan terisi tetap menang atas jawaban tersimpan (UAT-054 tidak berubah)', async () => {
  const zero = await run({ controls: [dealls], answers: [S.noticeDealls], settings: { notice_period: 0 } })
  assert.equal(zero.byId.applify_c_1?.value, '0')
  assert.equal(zero.byId.applify_c_1?.source, 'fact')
  const thirty = await run({ controls: [N.esbRadio], answers: [S.noticeEsb], settings: { notice_period: 30 } })
  assert.equal(thirty.byId.rg_9?.value, '1 Month')
  assert.equal(thirty.byId.rg_9?.source, 'fact')
})

test('UAT-053: kolom "kapan bisa mulai" (Lever) tetap memakai kata-kata pengguna dari jawaban tersimpan', async () => {
  const { byId } = await run({ controls: [N.leverText], answers: [S.noticeLever] })
  assert.equal(byId.applify_c_3?.value, 'Immediately')
  assert.equal(byId.applify_c_3?.source, 'saved')
})

test('UAT-053: radio JobStreet yang jawaban tersimpannya sudah cocok dengan pilihan tidak diubah', async () => {
  const { byId } = await run({ controls: [N.jobstreetRadio], answers: [S.noticeJobstreet] })
  assert.equal(byId.rg_4?.value, 'Less than 1 month')
  assert.equal(byId.rg_4?.source, 'saved')
})

test('UAT-053: jawaban tersimpan yang tidak terbaca di kolom berangka tidak diketik; kolom menjadi pertanyaan', async () => {
  const numeric = { ...dealls, inputType: 'number' }
  const odd = { question_key: S.noticeDealls.question_key, question_label: S.noticeDealls.question_label, answer: 'Tergantung kontrak saya' }
  const { byId, asked } = await run({ controls: [numeric], answers: [odd] })
  assert.equal(byId.applify_c_1, undefined)
  assert.ok(asked.includes(dealls.label), JSON.stringify(asked))
})

test('UAT-053: putaran ulang sesudah portal menolak "Bisa segera" ("numbers/decimals only"): model memilih token jawaban tersimpan, hasilnya "0"', async () => {
  // Putaran kedua melewati langkah 1 dan 2; satu-satunya jalan jawaban tersimpan adalah token {{saved_answer_N}} pilihan model.
  const rejected = { ...dealls, currentValue: 'Bisa segera', errorText: 'Please input in numbers/decimals only.' }
  const { byId } = await run({
    controls: [rejected],
    answers: [S.noticeDealls],
    ai: { actions: [{ controlId: 'applify_c_1', value: '{{saved_answer_1}}' }] },
    extra: { retryHints: [{ controlId: 'applify_c_1', reasons: ['value_mismatch'] }] },
  })
  assert.equal(byId.applify_c_1?.value, '0')
  assert.equal(byId.applify_c_1?.source, 'saved')
})

test('UAT-053: pertanyaan "industri" dan pertanyaan lain tidak terpengaruh', async () => {
  const { byId, asked } = await run({ controls: [DEALLS.financial, dealls], answers: [S.noticeDealls] })
  assert.equal(byId.rg_4, undefined, 'tenur industri tetap ditanyakan ke pengguna')
  assert.ok(asked.includes('How long have you been working in Financial Services Industry?'), JSON.stringify(asked))
  assert.equal(byId.applify_c_1?.value, '0')
})
