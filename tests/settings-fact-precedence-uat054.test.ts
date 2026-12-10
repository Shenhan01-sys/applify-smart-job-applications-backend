// Tes unit untuk services/extension-planner.ts, settings-fact-override, dan agent-run.service.ts (createProfileFact): nilai pengaturan pengguna menimpa jawaban tersimpan untuk gaji dan masa pemberitahuan.
// Jenis: unit dengan database ekstensi palsu dan model AI palsu; fixture JSON portal asli (tidak diubah). Jalankan: npx tsx --test dengan nama file tes ini.
// Padanan Laravel: tes prioritas sumber data (setting > jawaban tersimpan > AI) dengan data provider dan repository di-mock.
import test from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { readFileSync } from 'node:fs'  // baca fixture dari disk
import { ExtensionPlanner, invalidatePlannerContextCache } from '../services/extension-planner.js'  // perencana isian dan pembersih cache konteks
import { settingsFactConcept, settingsFactOverride } from '../services/settings-fact-precedence.js'  // pendeteksi konsep fakta dan penimpa dari pengaturan
import { createProfileFact } from '../services/agent-run.service.js'  // alat profile_fact milik agen
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // database ekstensi palsu dan ID pengguna tetap

// STATUS UAT-054: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/settings-fact-precedence-uat054.test.ts) | E2E BELUM
//
// UAT-054 (Dealls "QA Engineer Internship for Maternity", PT Artra Intra Teknologi, 3 Des 2026): kartu persetujuan (dari Pengaturan
// Otomasi) menampilkan 10000000 dan "Immediately", tetapi formulir terisi 6000000 dan "Bisa segera" dari jawaban tersimpan lama
// (`user_form_answers`). Nilai pengaturan SAAT INI harus menang untuk ekspektasi gaji, gaji saat ini, dan masa pemberitahuan;
// jawaban tersimpan hanya dipakai bila pengaturannya kosong. Jawaban tersimpan lain (tenur industri, pertanyaan bebas) tidak berubah.
// Bentuk kontrol, kunci jawaban, dan pengaturan di fixture diambil dari log produksi hari itu.

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/uat054-dealls-artra-salary-notice.json', import.meta.url), 'utf8'))  // fixture rekaman kontrol Dealls
const PAGE = 'https://dealls.com/loker/qa-engineer-internship-for-maternity~pt-artra-intra-teknologi'  // alamat halaman lowongan
const SALARY_LABEL = FIXTURE.salary.label as string  // label gaji asli
const NOTICE_LABEL = FIXTURE.notice.label as string  // label notice period asli

// Opsi pembantu plan(): pengaturan, jawaban tersimpan, dan aksi AI palsu.
interface PlanOpts {
  settings?: Record<string, unknown>
  answers?: Array<Record<string, unknown>>
  ai?: Array<{ controlId: string; value: string }>
}

// Pembantu: rencanakan isian dengan database dan model palsu; kembalikan hasil, peta aksi per controlId, dan pertanyaan tertunda.
async function plan(rawControls: unknown[], opts: PlanOpts = {}) {
  invalidatePlannerContextCache()  // kosongkan cache konteks
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: JSON.stringify({ actions: opts.ai ?? [] }) }))  // model palsu memilih aksi dari opsi
  const res = await planner.planForm({
    db: makeExtensionTestDb({  // database palsu: lowongan, profil, pengaturan, jawaban tersimpan
      jobs: [{ id: 'job-artra', title: 'QA Engineer Internship', company: 'PT Artra Intra Teknologi', description: '', location: 'Jakarta' }],
      profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', skills: [], location: 'Yogyakarta dan Sekitarnya' }],
      user_automation_settings: [{ user_id: USER_ID, email: 'hans@example.id', ...(opts.settings ?? FIXTURE.settings) }],
      user_form_answers: (opts.answers ?? FIXTURE.savedAnswers).map((a: Record<string, unknown>) => ({ user_id: USER_ID, ...a })),  // jawaban tersimpan default dari fixture
    }).db,
    userId: USER_ID,
    jobId: 'job-artra',
    pageUrl: PAGE,
    rawControls,
  })
  const byId = Object.fromEntries(res.actions.map((a: any) => [a.controlId, a]))  // peta aksi per controlId
  return { res, byId, asked: res.pendingQuestions.map((q: any) => q.label) }
}

// Pembantu: salin pengaturan fixture dengan sebagian nilai ditimpa.
const settings = (over: Record<string, unknown>) => ({ ...FIXTURE.settings, ...over })
// Pembantu: bangun kontrol teks dengan label tertentu.
const textControl = (label: string, over: Record<string, unknown> = {}) => ({ ...FIXTURE.salary, controlId: 'applify_c_5', label, ...over })
// Pembantu: bangun satu jawaban tersimpan dari label dan jawaban.
const saved = (label: string, answer: string) => ({
  question_key: label.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(),
  question_label: label,
  answer,
})

// Perilaku (langkah 2 Dealls asli): gaji dan masa pemberitahuan diambil dari pengaturan, bukan jawaban tersimpan lama.
test('UAT-054: langkah 2 Dealls asli: gaji dan masa pemberitahuan dari pengaturan, jawaban tersimpan lama tidak dipakai', async () => {
  const { res, byId, asked } = await plan([FIXTURE.salary, FIXTURE.notice, FIXTURE.financial])  // rencanakan tiga kontrol dari fixture
  assert.equal(byId.applify_c_0?.value, '10000000', JSON.stringify(res.actions))  // gaji dari pengaturan
  assert.equal(byId.applify_c_0?.source, 'fact')  // sumber fact
  // UAT-053: "Berapa lama" dengan notice_period 0 dijawab "0" (kolom teks yang hanya menerima angka), bukan "Bisa segera".
  assert.equal(byId.applify_c_1?.value, '0', JSON.stringify(res.actions))  // notice period 0
  assert.equal(byId.applify_c_1?.source, 'fact')  // sumber fact
  // Jawaban tersimpan milik pengguna untuk tenur industri tidak berubah.
  assert.equal(byId.rg_2?.value, '< 1 Year')  // pertanyaan industri dari jawaban tersimpan
  assert.equal(byId.rg_2?.source, 'saved')  // sumber saved
  assert.deepEqual(asked, [])  // tidak ada pertanyaan tertunda
  // Tidak ada nilai lama di aksi mana pun.
  const values = res.actions.map((a: any) => String(a.value))  // semua nilai aksi
  assert.ok(!values.includes('6000000') && !values.includes('Bisa segera'), values.join('|'))  // nilai lama dari jawaban tersimpan tidak dipakai
})

// Perilaku: pengaturan kosong: jawaban tersimpan dipakai seperti sebelumnya.
test('UAT-054: pengaturan kosong: jawaban tersimpan dipakai seperti sebelumnya (gaji null, 0, kosong; masa pemberitahuan null, kosong)', async () => {
  for (const desired_salary of [null, 0, '', '0']) {  // gaji kosong dalam empat bentuk
    const { byId } = await plan([FIXTURE.salary], { settings: settings({ desired_salary }) })
    assert.equal(byId.applify_c_0?.value, '6000000', String(desired_salary))  // jawaban tersimpan 6 juta
    assert.equal(byId.applify_c_0?.source, 'saved', String(desired_salary))  // sumber saved
  }
  for (const notice_period of [null, '', undefined]) {  // notice period kosong
    const { byId } = await plan([FIXTURE.notice], { settings: settings({ notice_period }) })
    // UAT-053 (4 Des 2026): jawaban tersimpan tetap yang dipakai (source saved) saat Pengaturan kosong, tetapi "Bisa segera" di kolom
    // "Berapa lama masa pemberitahuan" Dealls ditolak portal ("Please input in numbers/decimals only."), jadi dibaca sebagai 0 hari
    // dan diketik "0" (services/notice-saved-answer.ts). Dulu tes ini menetapkan "Bisa segera" apa adanya, bentuk yang gagal di Dealls.
    assert.equal(byId.applify_c_1?.value, '0', String(notice_period))
    assert.equal(byId.applify_c_1?.source, 'saved', String(notice_period))  // sumber saved
  }
})

// Perilaku: nilai pengaturan berubah, formulir ikut berubah.
test('UAT-054: nilai pengaturan berubah, formulir ikut berubah (gaji 12000000, masa pemberitahuan 30 hari)', async () => {
  const { byId } = await plan([FIXTURE.salary, FIXTURE.notice], { settings: settings({ desired_salary: 12000000, notice_period: 30 }) })  // gaji 12 juta dan notice 30 hari
  assert.equal(byId.applify_c_0?.value, '12000000')  // gaji mengikuti pengaturan
  // Hari positif memakai aturan satuan yang ada (services/notice-period.ts): label Indonesia tanpa satuan dijawab "<n> hari".
  assert.equal(byId.applify_c_1?.value, '30 hari')  // 30 hari
  assert.equal(byId.applify_c_1?.source, 'fact')  // sumber fact
})

// Perilaku: label gaji "Expected salary" dan padanannya tertimpa pengaturan; gaji saat ini memakai CTC.
test('UAT-054: label gaji "Expected salary" dan padanannya tertimpa pengaturan; kolom gaji saat ini memakai current_ctc', async () => {
  for (const label of ['Expected salary (IDR per month)', 'Ekspektasi gaji', 'Desired salary', 'Minimum salary you would consider']) {  // variasi label gaji harapan
    const { byId } = await plan([textControl(label)], { answers: [saved(label, '6000000')] })  // jawaban tersimpan berbeda
    assert.equal(byId.applify_c_5?.value, '10000000', label)  // nilai dari pengaturan
    assert.equal(byId.applify_c_5?.source, 'fact', label)  // sumber fact
  }
  const current = 'Gaji Anda saat ini'  // label gaji saat ini
  const withCtc = await plan([textControl(current)], { settings: settings({ current_ctc: 8000000 }), answers: [saved(current, '5000000')] })  // dengan CTC di pengaturan
  assert.equal(withCtc.byId.applify_c_5?.value, '8000000')  // memakai CTC
  // current_ctc kosong: jawaban tersimpan dipakai, dan nilai ekspektasi gaji tidak pernah masuk kolom gaji saat ini.
  const noCtc = await plan([textControl(current)], { settings: settings({ current_ctc: null }), answers: [saved(current, '5000000')] })  // tanpa CTC
  assert.equal(noCtc.byId.applify_c_5?.value, '5000000')  // jawaban tersimpan dipakai
  assert.equal(noCtc.byId.applify_c_5?.source, 'saved')  // sumber saved
})

// Perilaku: mata uang lain tidak ditimpa nilai rupiah, dan jawaban tersimpan lain tetap berlaku.
test('UAT-054: mata uang lain tidak ditimpa nilai rupiah, dan jawaban tersimpan selain konsep pengaturan tidak berubah', async () => {
  const usd = 'Expected salary in USD'  // gaji dalam dolar
  const dollars = await plan([textControl(usd)], { answers: [saved(usd, '80000')] })
  assert.equal(dollars.byId.applify_c_5?.value, '80000')  // nilai dolar tersimpan
  assert.equal(dollars.byId.applify_c_5?.source, 'saved')  // sumber saved

  const free = 'What is your favourite programming language?'  // pertanyaan bahasa pemrograman
  const other = await plan([textControl(free)], { answers: [saved(free, 'TypeScript')] })
  assert.equal(other.byId.applify_c_5?.value, 'TypeScript')  // jawaban tersimpan
  assert.equal(other.byId.applify_c_5?.source, 'saved')  // sumber saved

  // Pertanyaan gaji berbentuk pilihan (rentang, ya atau tidak) tetap memakai jawaban tersimpan.
  const range = 'Expected salary range'  // pilihan rentang gaji
  const options = ['Rp 5-8 juta', 'Rp 8-12 juta', 'Rp 12-20 juta']  // tiga rentang
  const radio = { ...FIXTURE.financial, controlId: 'rg_7', groupLabel: range, options }
  const picked = await plan([radio], { answers: [saved(range, 'Rp 8-12 juta')] })  // dipilih dari jawaban tersimpan
  assert.equal(picked.byId.rg_7?.value, 'Rp 8-12 juta')  // rentang kedua
  assert.equal(picked.byId.rg_7?.source, 'saved')  // sumber saved
})

// Perilaku: pertanyaan "How long" lain dan "kapan bisa mulai" tidak dianggap fakta pengaturan; label gaji dan notice dikenali.
test('UAT-054: pertanyaan "How long" lain (bukan masa pemberitahuan) dan "kapan bisa mulai" tidak ikut aturan pengaturan', async () => {
  for (const label of [  // label yang bukan fakta pengaturan
    'How long have you been working in Financial Services Industry?',
    'Berapa lama durasi magang yang Anda inginkan?',
    'When can you start working?',
    'Kapan Anda bisa mulai bekerja?',
    'Availability to start',
  ]) {
    assert.equal(settingsFactConcept(label), null, label)  // konsep null
  }
  for (const [label, concept] of [  // pasangan [label, konsep]
    [SALARY_LABEL, 'expected_salary'],
    ['Expected salary', 'expected_salary'],
    ['Gaji saat ini', 'current_salary'],
    ['Current CTC', 'current_salary'],
    [NOTICE_LABEL, 'notice_period'],
    ['How much notice are you required to give your current employer?', 'notice_period'],
  ] as const) {  // tiap pasangan dikenali
    assert.equal(settingsFactConcept(label), concept, label)
  }
})

// Perilaku: jawaban tersimpan "How much notice ..." ikut tertimpa notice_period.
test('UAT-054: jawaban tersimpan "How much notice ..." ikut tertimpa notice_period 0 (pilihan pilih "Immediately", teks "0")', async () => {
  const label = 'How much notice are you required to give your current employer?'  // label notice varian
  const text = await plan([textControl(label)], { answers: [saved(label, 'Less than 1 month')] })  // kolom teks
  assert.equal(text.byId.applify_c_5?.value, '0')  // nilai "0"
  const radio = { ...FIXTURE.financial, controlId: 'rg_8', groupLabel: label, options: ['Immediately', 'Less than 1 month', '1-2 months'] }  // radio dengan pilihan
  const picked = await plan([radio], { answers: [saved(label, 'Less than 1 month')] })  // dipilih
  assert.equal(picked.byId.rg_8?.value, 'Immediately')  // Immediately
  // Pengaturan menang tetapi tanpa pilihan "langsung": jawaban lama tidak dipakai, kolom menjadi pertanyaan untuk pengguna.
  const noMatch = { ...radio, options: ['15 days', '30 days', '60 days'] }  // pilihan tanpa padanan
  const asked = await plan([noMatch], { answers: [saved(label, '30 days')] })  // rencanakan
  assert.equal(asked.byId.rg_8?.value, undefined)  // tidak diisi
  assert.ok(asked.asked.includes(label), JSON.stringify(asked.asked))  // ditanyakan ke pengguna
})

// Perilaku: model yang memilih token {{saved_answer_N}} untuk gaji tetap tertimpa nilai pengaturan.
test('UAT-054: model yang memilih token {{saved_answer_N}} untuk gaji tetap tertimpa nilai pengaturan', async () => {
  // Label kolom tidak cocok dengan kunci tersimpan (langkah 1 tidak memakainya), jadi hanya model yang bisa memilih jawaban lama.
  const label = 'What compensation do you expect?'  // label gaji bebas
  const { byId } = await plan([textControl(label)], {  // rencanakan dengan token AI
    answers: [{ question_key: 'salary expectation', question_label: 'Salary expectation', answer: '6000000' }],
    ai: [{ controlId: 'applify_c_5', value: '{{saved_answer_1}}' }],
  })
  assert.equal(byId.applify_c_5?.value, '10000000')  // nilai dari pengaturan
  assert.equal(byId.applify_c_5?.source, 'fact')  // sumber fact
})

// Perilaku: settingsFactOverride langsung: kotak centang dan tanpa pengaturan tidak menimpa.
test('UAT-054: settingsFactOverride langsung (kotak centang, tanpa pengaturan, tanpa konsep)', () => {
  const ctl = { kind: 'text', inputType: 'text', options: [], label: SALARY_LABEL, groupLabel: '', name: '', placeholder: '' }  // kontrol teks gaji
  assert.deepEqual(settingsFactOverride(ctl, SALARY_LABEL, '6000000', FIXTURE.settings), { concept: 'expected_salary', value: '10000000' })  // menimpa dengan nilai pengaturan
  assert.equal(settingsFactOverride(ctl, SALARY_LABEL, '6000000', null), null)  // tanpa pengaturan: null
  assert.equal(settingsFactOverride({ ...ctl, kind: 'checkbox' }, NOTICE_LABEL, 'Ya', FIXTURE.settings), null)  // checkbox: null
  assert.equal(settingsFactOverride(ctl, 'Nama lengkap', 'Hans', FIXTURE.settings), null)  // label lain: null
  assert.equal(settingsFactOverride(ctl, SALARY_LABEL, '6000000', { desired_salary: 0 }), null)  // gaji 0: null
  // Jawaban tersimpan yang menyebut mata uang lain ("USD 80000") bukan fakta rupiah.
  assert.equal(settingsFactOverride(ctl, SALARY_LABEL, 'USD 80000', FIXTURE.settings), null)
})

// Perilaku: alat profile_fact agen memakai pengaturan lebih dulu untuk gaji dan masa pemberitahuan.
test('UAT-054: alat profile_fact agen: gaji dan masa pemberitahuan dari pengaturan menang atas jawaban tersimpan, tersimpan jadi cadangan', async () => {
  const answers = FIXTURE.savedAnswers.map((a: Record<string, unknown>) => ({ user_id: USER_ID, ...a }))  // jawaban tersimpan dari fixture
  const withSettings = createProfileFact(  // alat dengan pengaturan terisi
    makeExtensionTestDb({ user_automation_settings: [{ user_id: USER_ID, ...FIXTURE.settings }], user_form_answers: [{ user_id: USER_ID, question_key: 'expected salary', answer: '6000000' }, { user_id: USER_ID, question_key: 'notice period', answer: 'Bisa segera' }, ...answers] }).db,
    USER_ID
  )
  assert.equal(await withSettings('expected_salary'), '10000000')  // gaji dari pengaturan
  assert.equal(await withSettings('notice_period'), '0 days (can start immediately)')  // notice period dari pengaturan
  // Fakta pribadi lain tetap hanya dari jawaban tersimpan.
  assert.equal(await withSettings('citizenship'), null)  // konsep lain: null

  const days = createProfileFact(makeExtensionTestDb({ user_automation_settings: [{ user_id: USER_ID, desired_salary: 12000000, notice_period: 30 }] }).db, USER_ID)  // alat dengan notice 30 hari
  assert.equal(await days('notice_period'), '30 days')  // 30 hari

  // Pengaturan kosong: jawaban tersimpan dipakai seperti sebelumnya.
  const emptySettings = createProfileFact(  // pengaturan kosong: jawaban tersimpan dipakai
    makeExtensionTestDb({
      user_automation_settings: [{ user_id: USER_ID, desired_salary: 0, notice_period: null }],
      user_form_answers: [{ user_id: USER_ID, question_key: 'expected salary', answer: '8 juta' }, { user_id: USER_ID, question_key: 'notice period', answer: 'Bisa segera' }],
    }).db,
    USER_ID
  )
  assert.equal(await emptySettings('expected_salary'), '8 juta')  // gaji dari jawaban tersimpan
  assert.equal(await emptySettings('notice_period'), 'Bisa segera')  // notice dari jawaban tersimpan
  const noRow = createProfileFact(makeExtensionTestDb({ user_form_answers: [{ user_id: USER_ID, question_key: 'expected salary', answer: '8 juta' }] }).db, USER_ID)  // tanpa baris pengaturan sama sekali
  assert.equal(await noRow('expected_salary'), '8 juta')  // gaji dari jawaban tersimpan
})
