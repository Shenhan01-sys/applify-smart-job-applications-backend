// Tes integrasi untuk ExtensionPlanner pada pertanyaan notice period dengan jawaban tersimpan: kolom teks, radio, dan kolom berangka dijawab dari Pengaturan atau dari jawaban tersimpan pengguna.
// Aturan: Pengaturan yang terisi menang atas jawaban tersimpan; jawaban tersimpan yang tidak terbaca di kolom berangka tidak diketik dan ditanyakan; dan putaran ulang setelah portal menolak teks bebas memakai angka. Data dari fixture JSON nyata (tidak diubah). Jalankan dengan npx tsx --test pada berkas tes ini.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { readFileSync } from 'node:fs'  // Impor readFileSync dari node:fs
import { runPlanner } from './helpers/plannerHarness.ts'  // Impor runPlanner dari ./helpers/plannerHarness.ts

// STATUS UAT-053: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-planner-notice-saved-uat053.test.ts) | E2E BELUM
//
// UAT-053 dibuka lagi. Pengguna tanpa `notice_period` di Pengaturan (responden UAT yang menjawab di kartu) hanya punya jawaban tersimpan.
// Jawaban tersimpan "Bisa segera" (baris `user_form_answers` produksi 3 Des 2026 03:16 dan 03:19 UTC, label ESB radio dan Dealls teks)
// dulu diketik apa adanya di kolom Dealls yang hanya menerima angka, dan tidak cocok dengan pilihan radio ESB.

const DEALLS = JSON.parse(readFileSync(new URL('./fixtures/uat053-dealls-artra-notice-period.json', import.meta.url), 'utf8'))  // Baca fixture kontrol notice period Dealls
const PROD = JSON.parse(readFileSync(new URL('./fixtures/uat029-030-saved-answers-production.json', import.meta.url), 'utf8'))  // Baca fixture jawaban tersimpan produksi
const S = PROD.saved  // Bagian jawaban tersimpan
const N = PROD.notice  // Bagian kontrol notice
const PAGE = 'https://dealls.com/loker/qa-engineer-internship-for-maternity~pt-artra-intra-teknologi'  // Konstanta data uji PAGE
const JOB = { title: 'QA Engineer Internship', company: 'PT Artra Intra Teknologi', location: 'Jakarta' }  // Lowongan uji
const dealls = DEALLS.notice  // Kontrol notice period Dealls

const run = (opts: Record<string, unknown>) => runPlanner({ pageUrl: PAGE, job: JOB, skills: [], ai: { actions: [] }, ...opts } as any)  // Pembantu: jalankan planner dengan opsi

// Tes: Pengaturan kosong dan jawaban tersimpan Bisa segera; kolom teks Dealls diisi jawaban itu
test('UAT-053: Pengaturan kosong, jawaban tersimpan "Bisa segera": kolom teks Dealls diisi "0" (bukan kata) dan tidak ditanyakan', async () => {
  for (const notice_period of [null, undefined]) {  // Untuk dua nilai kosong
    const { byId, asked } = await run({ controls: [dealls], answers: [S.noticeDealls], settings: { notice_period } })  // Jalankan
    assert.equal(byId.applify_c_1?.value, '0', String(notice_period))  // Cek: byId.applify_c_1?.value sama dengan '0'
    assert.equal(byId.applify_c_1?.source, 'saved')  // Cek: byId.applify_c_1?.source sama dengan 'saved'
    assert.ok(!asked.includes(dealls.label), JSON.stringify(asked))  // Cek: asked.includes(dealls.label) bernilai salah
  }
})

// Tes: jawaban tersimpan dari radio ikut terbaca di kolom teks
test('UAT-053: jawaban tersimpan dari radio ESB ("Bisa segera") ikut terbaca di kolom teks Dealls lewat pencocokan label', async () => {
  const { byId } = await run({ controls: [dealls], answers: [S.noticeEsb] })  // Jalankan
  assert.equal(byId.applify_c_1?.value, '0')  // Cek: byId.applify_c_1?.value sama dengan '0'
})

// Tes: radio ESB How long is your notice period memilih Can join ASAP dari jawaban tersimpan
test('UAT-053: radio ESB "How long is your notice period?" memilih "Can join ASAP" dari jawaban tersimpan "Bisa segera"', async () => {
  const { byId, asked } = await run({ controls: [N.esbRadio], answers: [S.noticeEsb] })  // Jalankan
  assert.equal(byId.rg_9?.value, 'Can join ASAP')  // Cek: byId.rg_9?.value sama dengan 'Can join ASAP'
  assert.equal(byId.rg_9?.source, 'saved')  // Cek: byId.rg_9?.source sama dengan 'saved'
  assert.ok(!asked.includes('How long is your notice period?'), JSON.stringify(asked))  // Cek: asked.includes('How long is your notice period?') bernilai salah
})

// Tes: Pengaturan terisi tetap menang atas jawaban tersimpan
test('UAT-053: Pengaturan terisi tetap menang atas jawaban tersimpan (UAT-054 tidak berubah)', async () => {
  const zero = await run({ controls: [dealls], answers: [S.noticeDealls], settings: { notice_period: 0 } })  // Pengaturan nol
  assert.equal(zero.byId.applify_c_1?.value, '0')  // Cek: zero.byId.applify_c_1?.value sama dengan '0'
  assert.equal(zero.byId.applify_c_1?.source, 'fact')  // Cek: zero.byId.applify_c_1?.source sama dengan 'fact'
  const thirty = await run({ controls: [N.esbRadio], answers: [S.noticeEsb], settings: { notice_period: 30 } })  // Pengaturan 30
  assert.equal(thirty.byId.rg_9?.value, '1 Month')  // Cek: thirty.byId.rg_9?.value sama dengan '1 Month'
  assert.equal(thirty.byId.rg_9?.source, 'fact')  // Cek: thirty.byId.rg_9?.source sama dengan 'fact'
})

// Tes: kolom kapan bisa mulai (Lever) tetap memakai kata-kata pengguna dari jawaban tersimpan
test('UAT-053: kolom "kapan bisa mulai" (Lever) tetap memakai kata-kata pengguna dari jawaban tersimpan', async () => {
  const { byId } = await run({ controls: [N.leverText], answers: [S.noticeLever] })  // Jalankan
  assert.equal(byId.applify_c_3?.value, 'Immediately')  // Cek: byId.applify_c_3?.value sama dengan 'Immediately'
  assert.equal(byId.applify_c_3?.source, 'saved')  // Cek: byId.applify_c_3?.source sama dengan 'saved'
})

// Tes: radio JobStreet yang jawaban tersimpannya sudah cocok dengan pilihan
test('UAT-053: radio JobStreet yang jawaban tersimpannya sudah cocok dengan pilihan tidak diubah', async () => {
  const { byId } = await run({ controls: [N.jobstreetRadio], answers: [S.noticeJobstreet] })  // Jalankan
  assert.equal(byId.rg_4?.value, 'Less than 1 month')  // Cek: byId.rg_4?.value sama dengan 'Less than 1 month'
  assert.equal(byId.rg_4?.source, 'saved')  // Cek: byId.rg_4?.source sama dengan 'saved'
})

// Tes: jawaban tersimpan yang tidak terbaca di kolom berangka tidak diketik
test('UAT-053: jawaban tersimpan yang tidak terbaca di kolom berangka tidak diketik; kolom menjadi pertanyaan', async () => {
  const numeric = { ...dealls, inputType: 'number' }  // Kolom berangka
  const odd = { question_key: S.noticeDealls.question_key, question_label: S.noticeDealls.question_label, answer: 'Tergantung kontrak saya' }  // Jawaban tersimpan yang aneh
  const { byId, asked } = await run({ controls: [numeric], answers: [odd] })  // Jalankan
  assert.equal(byId.applify_c_1, undefined)  // Cek: byId.applify_c_1 sama dengan undefined
  assert.ok(asked.includes(dealls.label), JSON.stringify(asked))  // Cek: asked.includes(dealls.label) bernilai benar
})

// Tes: putaran ulang sesudah portal menolak Bisa segera memakai angka
test('UAT-053: putaran ulang sesudah portal menolak "Bisa segera" ("numbers/decimals only"): model memilih token jawaban tersimpan, hasilnya "0"', async () => {
  // Putaran kedua melewati langkah 1 dan 2; satu-satunya jalan jawaban tersimpan adalah token {{saved_answer_N}} pilihan model.
  const rejected = { ...dealls, currentValue: 'Bisa segera', errorText: 'Please input in numbers/decimals only.' }
  const { byId } = await run({  // Jalankan
    controls: [rejected],
    answers: [S.noticeDealls],
    ai: { actions: [{ controlId: 'applify_c_1', value: '{{saved_answer_1}}' }] },
    extra: { retryHints: [{ controlId: 'applify_c_1', reasons: ['value_mismatch'] }] },
  })
  assert.equal(byId.applify_c_1?.value, '0')  // Cek: byId.applify_c_1?.value sama dengan '0'
  assert.equal(byId.applify_c_1?.source, 'saved')  // Cek: byId.applify_c_1?.source sama dengan 'saved'
})

// Tes: pertanyaan industri dan pertanyaan lain tidak terpengaruh
test('UAT-053: pertanyaan "industri" dan pertanyaan lain tidak terpengaruh', async () => {
  const { byId, asked } = await run({ controls: [DEALLS.financial, dealls], answers: [S.noticeDealls] })  // Jalankan
  assert.equal(byId.rg_4, undefined, 'tenur industri tetap ditanyakan ke pengguna')  // Cek: byId.rg_4 sama dengan undefined (tenur industri tetap ditanyakan ke pengguna)
  assert.ok(asked.includes('How long have you been working in Financial Services Industry?'), JSON.stringify(asked))
  assert.equal(byId.applify_c_1?.value, '0')  // Cek: byId.applify_c_1?.value sama dengan '0'
})
