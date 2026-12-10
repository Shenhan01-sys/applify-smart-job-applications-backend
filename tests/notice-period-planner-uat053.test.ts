// Tes unit untuk services/extension-planner.ts (ExtensionPlanner.planForm), notice-period, dan form-autofill.service.ts: rencana isian kolom masa pemberitahuan pada formulir Dealls.
// Jenis: unit dengan database ekstensi palsu dan model AI palsu; fixture JSON dari kontrol portal asli (tidak diubah). Jalankan: npx tsx --test dengan nama file tes ini.
// Padanan Laravel: tes service perencana isian formulir dengan data provider, repository di-mock, dan klien LLM di-fake.
import test from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { readFileSync } from 'node:fs'  // baca fixture dari disk
import { ExtensionPlanner, invalidatePlannerContextCache, isIndustryTenureQuestion } from '../services/extension-planner.js'  // perencana isian, pembersih cache konteks, dan pendeteksi pertanyaan lama bekerja di industri
import { isNoticePeriodQuestion, noticePeriodAnswer, noticePeriodDays } from '../services/notice-period.js'  // aturan bersama: pendeteksi pertanyaan notice period, pembuat jawaban, dan pembaca hari
import { formAutofillService, noticePeriodDays as reExportedDays } from '../services/form-autofill.service.js'  // pengisi formulir server (membagikan aturan yang sama)
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // database palsu khusus ekstensi dan ID pengguna tetap

// STATUS UAT-053: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/notice-period-planner-uat053.test.ts) | E2E BELUM
//
// UAT-053 (Dealls "QA Engineer Internship for Maternity", PT Artra Intra Teknologi, 3 Des 2026 15:58 UTC, persetujuan disetujui ~16:05): ekstensi
// berhenti "Terisi, kirim otomatis berhenti" (auto_submit_code needs_input) karena dua pertanyaan wajib tak terjawab:
//   1. radio "How long have you been working in Financial Services Industry?" (Tidak menguasai, < 1 Year, 1-3 Years, 3-5 Years, 5+ Years);
//   2. teks "Berapa lama masa pemberitahuan (notice period) Anda di perusahaan saat ini?" padahal notice_period tersimpan 0 (bisa langsung, UAT-051).
// Perencana ekstensi tidak punya aturan masa pemberitahuan (pertanyaan itu fakta pribadi, jawaban model dibuang), jadi tidak ada yang mengisinya.
// Pertanyaan 1 harus tetap tidak terjawab. Bentuk pertanyaan di fixture diambil dari log produksi (details.questions run 6cd75f71).

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/uat053-dealls-artra-notice-period.json', import.meta.url), 'utf8'))  // fixture hasil rekaman kontrol Dealls
const PAGE = 'https://dealls.com/loker/qa-engineer-internship-for-maternity~pt-artra-intra-teknologi'  // alamat halaman lowongan Dealls
const NOTICE_LABEL = FIXTURE.notice.label as string  // label asli pertanyaan notice period

// Opsi pembantu plan(): pengaturan, jawaban tersimpan, dan aksi yang "dikarang" AI palsu.
interface PlanOpts {
  settings?: Record<string, unknown>
  answers?: Array<Record<string, unknown>>
  ai?: Array<{ controlId: string; value: string }>
}

// Pembantu: jalankan perencana dengan database dan AI palsu; kembalikan hasil, peta aksi per controlId, dan daftar pertanyaan yang menunggu pengguna.
async function plan(rawControls: unknown[], opts: PlanOpts = {}) {
  invalidatePlannerContextCache()  // kosongkan cache konteks agar tiap tes bersih
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: JSON.stringify({ actions: opts.ai ?? [] }) }))  // AI palsu mengembalikan aksi dari opsi
  const res = await planner.planForm({  // rencanakan isian halaman
    db: makeExtensionTestDb({  // database palsu berisi lowongan, profil, pengaturan, dan jawaban tersimpan
      jobs: [{ id: 'job-artra', title: 'QA Engineer Internship', company: 'PT Artra Intra Teknologi', description: '', location: 'Jakarta' }],
      profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', skills: [], location: 'Yogyakarta dan Sekitarnya' }],
      user_automation_settings: [{ user_id: USER_ID, email: 'hans@example.id', ...(opts.settings ?? FIXTURE.user.settings) }],
      user_form_answers: (opts.answers ?? []).map((a) => ({ user_id: USER_ID, ...a })),
    }).db,
    userId: USER_ID,  // pengguna tetap
    jobId: 'job-artra',
    pageUrl: PAGE,
    rawControls,
  })
  const byId = Object.fromEntries(res.actions.map((a: any) => [a.controlId, a]))  // peta aksi per controlId
  return { res, byId, asked: res.pendingQuestions.map((q: any) => q.label) }  // hasil lengkap dan label pertanyaan yang tertunda
}

// Pembantu: salin kontrol notice period dengan sebagian field ditimpa.
const notice = (over: Record<string, unknown> = {}) => ({ ...FIXTURE.notice, ...over })
// Pembantu: bangun kontrol radio notice period dengan pilihan tertentu.
const radioNotice = (options: string[], label = 'How long is your notice period?') => ({
  controlId: 'rg_9',
  kind: 'radio',
  label: '',
  groupLabel: label,
  name: '',
  placeholder: '',
  inputType: 'radio',
  required: true,
  options,
  currentValue: '',
})
// Pilihan radio gaya ESB yang dipakai berulang.
const ESB_OPTIONS = ['< 1 Month', '1 Month', '> 1 Month', 'Can join ASAP']

// Perilaku: kontrol asli (teks, label Indonesia) dengan notice_period 0 dijawab "0" oleh fakta, tidak ditanyakan.
test('UAT-053: kontrol asli (teks, label Indonesia) dengan notice_period 0 dijawab "0" dan tidak ditanyakan', async () => {
  const { res, byId, asked } = await plan([FIXTURE.financial, FIXTURE.notice])  // rencanakan dua kontrol dari fixture
  const a = byId.applify_c_1  // aksi untuk kolom notice period
  assert.ok(a, `masa pemberitahuan harus terisi: ${JSON.stringify(res.actions)} / ${JSON.stringify(asked)}`)
  // STATUS UAT-053: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/notice-period-numeric-uat053.test.ts) | E2E BELUM
  // Dealls menolak "Bisa segera" ("Please input in numbers/decimals only."): "Berapa lama" dijawab angka "0", sah untuk teks bebas maupun kolom berangka.
  assert.equal(a.value, '0')  // nilai "0"
  assert.equal(a.kind, 'text')  // jenis teks
  assert.equal(a.source, 'fact')  // sumber fact (fakta pengaturan)
  assert.ok(!asked.includes(NOTICE_LABEL), JSON.stringify(asked))  // tidak ada di daftar pertanyaan tertunda
})

// Perilaku: pertanyaan "berapa lama bekerja di industri" bukan notice period dan tidak ditebak AI.
test('UAT-053: "How long have you been working in Financial Services Industry?" tetap tidak terjawab (fakta pribadi, tidak ditebak model)', async () => {
  // Tanpa model yang menjawab: tetap ditanyakan.
  const base = await plan([FIXTURE.financial, FIXTURE.notice])  // dasar: tanpa tebakan
  assert.equal(base.byId.rg_4, undefined)  // tidak diisi
  assert.ok(base.asked.includes('How long have you been working in Financial Services Industry?'), JSON.stringify(base.asked))  // ditanyakan ke pengguna
  // Model yang menebak "3-5 Years" ditolak (sebelum perbaikan jawaban model diterima, source ai): kolom tetap pertanyaan untuk pengguna.
  for (const guess of ['3-5 Years', '5+ Years', 'Tidak menguasai', '< 1 Year']) {  // empat tebakan AI
    const guessed = await plan([FIXTURE.financial, FIXTURE.notice], { ai: [{ controlId: 'rg_4', value: guess }] })  // rencanakan dengan tebakan
    assert.equal(guessed.byId.rg_4, undefined, guess)  // tebakan ditolak
    assert.ok(guessed.asked.includes('How long have you been working in Financial Services Industry?'), guess)  // tetap ditanyakan
  }
  assert.equal(isIndustryTenureQuestion('How long have you been working in Financial Services Industry?'), true)  // deteksi pertanyaan lama bekerja di industri
  assert.equal(isIndustryTenureQuestion('Berapa lama Anda bekerja di industri perbankan?'), true)
  // Pertanyaan lama pakai teknologi tertentu bukan tenur industri: tidak ikut diblokir.
  assert.equal(isIndustryTenureQuestion('How long have you been working with Python?'), false)  // pertanyaan "bekerja dengan Python" bukan industri
  assert.equal(isIndustryTenureQuestion('Berapa lama masa pemberitahuan (notice period) Anda di perusahaan saat ini?'), false)  // notice period bukan pertanyaan industri
})

// Perilaku: jawaban tersimpan milik pengguna untuk pertanyaan industri tetap dipakai.
test('UAT-053: jawaban tersimpan milik pengguna untuk pertanyaan industri tetap dipakai (hanya tebakan model yang dibuang)', async () => {
  const { byId } = await plan([FIXTURE.financial], {  // jawaban tersimpan "1-3 Years"
    answers: [
      {
        question_key: 'how long have you been working in financial services industry',
        question_label: 'How long have you been working in Financial Services Industry?',
        answer: '1-3 Years',
      },
    ],
  })
  assert.equal(byId.rg_4?.value, '1-3 Years')  // nilai dari jawaban tersimpan
  assert.equal(byId.rg_4?.source, 'saved')  // sumber saved
})

// Perilaku: notice_period kosong atau null tidak diisi dan ditanyakan ke pengguna.
test('UAT-053: notice_period kosong atau null: tidak diisi dan ditanyakan ke pengguna', async () => {
  for (const notice_period of [null, '', undefined]) {  // tiga bentuk kosong
    const { byId, asked } = await plan([FIXTURE.notice], { settings: { current_city: 'Yogyakarta', country: 'Indonesia', notice_period } })  // rencanakan tanpa nilai
    assert.equal(byId.applify_c_1, undefined, String(notice_period))  // tidak diisi
    assert.ok(asked.includes(NOTICE_LABEL), String(notice_period))  // ditanyakan
  }
})

// Perilaku: jawaban AI {{notice_period_days}} untuk pertanyaan masa pemberitahuan tanpa nilai dibuang.
test('UAT-053: jawaban model {{notice_period_days}} untuk pertanyaan masa pemberitahuan tidak dipakai (fakta pribadi)', async () => {
  const { byId } = await plan([FIXTURE.notice], {  // notice_period null
    settings: { current_city: 'Yogyakarta', country: 'Indonesia', notice_period: null },
    ai: [{ controlId: 'applify_c_1', value: '{{notice_period_days}}' }],  // AI memakai placeholder
  })
  assert.equal(byId.applify_c_1, undefined)  // aksi dibuang
})

// Perilaku: hari positif di kolom teks memakai satuan dari label atau kata satuan.
test('UAT-053: hari positif pada kolom teks: satuan dari label, atau kata satuan bila label tanpa satuan', async () => {
  const text = async (label: string, notice_period: number, type = 'text') => {  // pembantu: rencanakan satu kontrol dan ambil nilainya
    const { byId } = await plan([notice({ label, inputType: type })], { settings: { country: 'Indonesia', notice_period } })
    return byId.applify_c_1?.value
  }
  assert.equal(await text(NOTICE_LABEL, 30), '30 hari')  // 30 hari: "30 hari" untuk label Indonesia
  assert.equal(await text('What is your notice period?', 30), '30 days')  // label Inggris: "30 days"
  assert.equal(await text('Notice period (days)', 30), '30')  // satuan hari di label: "30"
  assert.equal(await text('Notice period in months', 60), '2')  // 60 hari = 2 bulan
  assert.equal(await text('Notice period in weeks', 14), '2')  // 14 hari = 2 minggu
  assert.equal(await text('Notice period in months', 14), undefined, 'satuan yang jadi 0 dibiarkan untuk pengguna')  // 14 hari tidak bulat dalam bulan: tidak diisi
  assert.equal(await text('Notice period', 0, 'number'), '0')  // 0 pada kolom number
  assert.equal(await text('Notice period (hari)', 0), '0')  // 0 dengan satuan hari
})

// Perilaku: kolom angka (spinbutton, type number, inputmode numeric) diisi "0".
test('UAT-053: kolom angka (spinbutton ant-input-number, type number, inputmode numeric) dijawab "0", bukan kata', async () => {
  for (const extra of [{ role: 'spinbutton' }, { inputType: 'number' }, { inputMode: 'numeric' }]) {  // tiga penanda kolom angka
    const { byId } = await plan([notice(extra)])  // rencanakan
    assert.equal(byId.applify_c_1?.value, '0', JSON.stringify(extra))  // nilai "0"
  }
})

// Perilaku: radio masa pemberitahuan memilih pilihan yang sesuai dengan hari pengguna.
test('UAT-053: radio masa pemberitahuan (Dealls ESB): 0 hari memilih "Can join ASAP", hari positif memilih pilihan yang memuatnya', async () => {
  const pick = async (notice_period: number, options = ESB_OPTIONS) => {  // pembantu: pilih opsi untuk jumlah hari tertentu
    const { byId, asked } = await plan([radioNotice(options)], { settings: { country: 'Indonesia', notice_period } })
    return { value: byId.rg_9?.value, asked }
  }
  assert.equal((await pick(0)).value, 'Can join ASAP')  // 0 hari: Can join ASAP
  assert.equal((await pick(10)).value, '< 1 Month')  // 10 hari: kurang dari 1 bulan
  assert.equal((await pick(30)).value, '1 Month')  // 30 hari: 1 bulan
  assert.equal((await pick(45)).value, '> 1 Month')  // 45 hari: lebih dari 1 bulan
  assert.equal((await pick(90)).value, '> 1 Month')  // 90 hari: lebih dari 1 bulan
  // Tanpa pilihan langsung, 0 hari memilih satu-satunya batas bawah.
  assert.equal((await pick(0, ['< 1 bulan', '1-3 bulan', '> 3 bulan'])).value, '< 1 bulan')  // pilihan berbahasa Indonesia
  assert.equal((await pick(0, ['Bisa segera', '1 bulan', '2 bulan'])).value, 'Bisa segera')  // "Bisa segera"
  assert.equal((await pick(0, ['Immediately', '15 days', '30 days'])).value, 'Immediately')  // "Immediately"
  // Tanpa padanan: dibiarkan untuk pengguna.
  const none = await pick(0, ['15 days', '30 days', '60 days'])  // tanpa pilihan yang padan
  assert.equal(none.value, undefined)  // tidak diisi
  assert.ok(none.asked.includes('How long is your notice period?'), JSON.stringify(none.asked))  // ditanyakan ke pengguna
})

// Perilaku: jawaban tersimpan untuk masa pemberitahuan hanya dipakai bila fakta pengaturan kosong.
test('UAT-053/UAT-054: jawaban tersimpan untuk masa pemberitahuan hanya dipakai bila notice_period kosong; yang terisi menang', async () => {
  const answers = [{ question_key: 'how long is your notice period', question_label: 'How long is your notice period?', answer: '1 Month' }]  // jawaban tersimpan "1 Month"
  // STATUS UAT-054: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/settings-fact-precedence-uat054.test.ts) | E2E BELUM
  // Dulu jawaban tersimpan menang ("1 Month"); sekarang nilai pengaturan saat ini (0 = langsung) menang, supaya formulir sama dengan kartu persetujuan.
  const filled = await plan([radioNotice(ESB_OPTIONS)], { settings: { country: 'Indonesia', notice_period: 0 }, answers })  // fakta ada: fakta menang
  assert.equal(filled.byId.rg_9?.value, 'Can join ASAP')  // Can join ASAP
  assert.equal(filled.byId.rg_9?.source, 'fact')  // sumber fact
  const empty = await plan([radioNotice(ESB_OPTIONS)], { settings: { country: 'Indonesia', notice_period: null }, answers })  // fakta kosong: jawaban tersimpan dipakai
  assert.equal(empty.byId.rg_9?.value, '1 Month')  // "1 Month"
  assert.equal(empty.byId.rg_9?.source, 'saved')  // sumber saved
})

// Perilaku: pertanyaan lain yang memuat kata "notice" atau tanggal mulai bukan pertanyaan notice period.
test('UAT-053: pertanyaan lain yang menyebut kata "notice" atau tanggal mulai tidak ikut aturan', async () => {
  for (const label of ['Please read the privacy notice', 'When is the earliest you can start?', 'Availability to start', 'Berapa lama durasi magang yang Anda inginkan?']) {  // label yang bukan
    assert.equal(isNoticePeriodQuestion(label), false, label)  // harus false
  }
  for (const label of [NOTICE_LABEL, 'Notice period', 'What is your notice period?', 'Masa pemberitahuan', 'Periode pemberitahuan Anda']) {  // label yang memang notice period
    assert.equal(isNoticePeriodQuestion(label), true, label)  // harus true
  }
})

// Perilaku: aturan bersama dengan form-autofill (satu sumber).
test('UAT-053: aturan bersama dengan form-autofill (noticePeriodDays, jawaban pengisi formulir server tidak berubah)', async () => {
  assert.equal(reExportedDays, noticePeriodDays)  // fungsi yang sama dipakai di dua tempat
  assert.deepEqual(noticePeriodAnswer('Notice period', 0), { value: 'Immediately', confidence: 0.9 })  // 0 hari: Immediately
  assert.deepEqual(noticePeriodAnswer('Notice period', null), { value: '', confidence: 0 })  // null: kosong keyakinan 0
  const res = await formAutofillService.fillField(  // isi lewat pengisi formulir server
    { type: 'radio', label: 'How long is your notice period?', options: ESB_OPTIONS },
    { jobTitle: 'T', company: 'C', jobDescription: '', userSettings: { notice_period: 0 }, userProfile: {} } as any
  )
  assert.equal(res.value, 'Can join ASAP')  // hasil sama: Can join ASAP
})
