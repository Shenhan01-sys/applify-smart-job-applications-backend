// Tes unit untuk services/form-autofill.service.ts, approval-answers.service.ts, dan automation-settings.ts: masa pemberitahuan (notice period) bernilai 0 berarti bisa mulai langsung.
// Jenis: unit dengan layanan AI diblokir (error bila dipanggil), tanpa jaringan. Jalankan: npx tsx --test tests/notice-period-zero.test.ts
// Latar: 0 dulu dianggap kosong; sekarang 0 yang tersimpan berarti "Immediately" sedangkan gaji 0 tetap kosong. Padanan Laravel: tes cast atribut (0 bukan null) pada model pengaturan.
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { aiPipelineService } from '../services/ai-pipeline.service.ts'  // layanan AI (dipalsukan agar tidak ada panggilan nyata)
import { formAutofillService, noticePeriodDays } from '../services/form-autofill.service.ts'  // pengisi formulir server dan pembaca nilai notice period menjadi hari
import { buildApprovalAnswers } from '../services/approval-answers.service.ts'  // pembuat baris jawaban kartu persetujuan
import { coerceNoticePeriod, sanitizeSettingsPatch } from '../services/automation-settings.ts'  // coerceNoticePeriod: ubah masukan jadi hari atau null; sanitizeSettingsPatch: bersihkan isian pengaturan

/**
 * UAT-051 (3 Desember 2026): hint di /profile berbunyi "Isi 0 bila bisa langsung" untuk Masa pemberitahuan, tetapi
 * backend memperlakukan 0 sebagai kosong. Aturan baru: notice_period yang tersimpan 0 (bukan null dan bukan teks kosong)
 * berarti bisa mulai langsung. Kartu persetujuan menjawab "Immediately"; isian formulir teks bebas "Immediately",
 * isian berangka atau bersatuan "0". Gaji 0 tetap kosong.
 */

// Mock: jawaban AI diganti fungsi yang melempar galat; bila terpanggil berarti tes salah jalur. Dipulihkan sesudah tiap tes.
const blockAi = async () => {
  throw new Error('real AI call blocked in tests')
}
;(aiPipelineService as any).generateAnswer = blockAi  // ganti generateAnswer dengan pemblokir
afterEach(() => {
  ;(aiPipelineService as any).generateAnswer = blockAi
})

// Pembantu: konteks isi formulir palsu dengan pengaturan pengguna tertentu.
const ctx = (userSettings: Record<string, unknown>) => ({ jobTitle: 'T', company: 'C', jobDescription: '', userSettings, userProfile: {} }) as any
// Pembantu: isi satu field formulir (default tipe teks) dengan pengaturan tertentu.
const fill = (field: Record<string, unknown>, settings: Record<string, unknown>) =>
  formAutofillService.fillField({ type: 'text', ...field } as any, ctx(settings))

// Perilaku: noticePeriodDays menerima 0 sebagai sah; kosong, null, teks bukan angka, negatif, atau tipe lain menghasilkan null.
test('noticePeriodDays: 0 sah; kosong, null, teks kosong, bukan angka, negatif, bukan string atau angka = null', () => {
  assert.equal(noticePeriodDays(0), 0)  // angka 0
  assert.equal(noticePeriodDays('0'), 0)  // teks "0"
  assert.equal(noticePeriodDays(' 0 '), 0)  // spasi dipangkas
  assert.equal(noticePeriodDays(30), 30)  // 30 hari
  assert.equal(noticePeriodDays('14'), 14)
  for (const v of [null, undefined, '', '  ', 'abc', -1, '-5', Number.NaN, Infinity, true, false, [], {}]) {  // berbagai masukan tak sah
    assert.equal(noticePeriodDays(v), null, String(v))  // semuanya null
  }
})

// Perilaku: isian teks bebas dengan notice_period 0 dijawab "Immediately", keyakinan tinggi, tanpa perlu dicek.
test('isian teks bebas: notice_period 0 dijawab "Immediately" dengan keyakinan tinggi dan tanpa tanda cek', async () => {
  // "Notice period" lewat jalur fakta pribadi, "Availability to start" lewat aturan label; keduanya memakai satu fungsi.
  for (const label of ['Notice period', 'What is your notice period?', 'Masa pemberitahuan', 'Availability to start']) {  // label dalam dua bahasa
    for (const type of ['text', 'textarea']) {  // kolom teks dan textarea
      const res = await fill({ label, type }, { notice_period: 0 })  // isi field dengan pengaturan 0
      assert.equal(res.value, 'Immediately', `${label} (${type})`)  // jawaban Immediately
      assert.equal(res.confidence, 0.9, `${label} (${type})`)  // keyakinan 0,9
      assert.equal(res.source, 'rule', `${label} (${type})`)  // sumber aturan (bukan AI)
      assert.equal(res.needsReview, false, `${label} (${type})`)  // tidak perlu ditinjau
    }
  }
})

// Perilaku: isian berangka atau bersatuan (hari, minggu, bulan) dijawab "0".
test('isian berangka atau bersatuan: notice_period 0 dijawab "0"', async () => {
  for (const label of ['Notice period (days)', 'Notice period in weeks', 'Notice period in months', 'Masa pemberitahuan (hari)', 'Notice period - number of days']) {  // label bersatuan
    const res = await fill({ label }, { notice_period: 0 })  // isi dengan 0
    assert.equal(res.value, '0', label)  // jawaban "0"
    assert.equal(res.confidence, 0.9, label)
    assert.equal(res.needsReview, false, label)  // tidak perlu ditinjau
  }
  // Kolom bertipe angka: tanpa satuan di label pun jawabannya angka.
  const numeric = await fill({ label: 'Notice period', type: 'number' }, { notice_period: 0 })  // kolom type number
  assert.equal(numeric.value, '0')  // jawaban "0"
})

// Perilaku: select atau radio memilih opsi yang padan; tanpa padanan dikosongkan dan pengguna diminta memeriksa.
test('select atau radio: notice_period 0 memilih opsi yang padan, tanpa padanan dikosongkan dan pengguna ditanya', async () => {
  const immediate = await fill({ label: 'Notice period', type: 'select', options: ['Immediate', '15 days', '30 days', '60 days'] }, { notice_period: 0 })  // opsi "Immediate" dipilih
  assert.equal(immediate.value, 'Immediate')
  assert.equal(immediate.confidence, 0.9)  // keyakinan 0,9

  const segera = await fill({ label: 'Masa pemberitahuan', type: 'radio', options: ['Segera', '1 bulan', '2 bulan'] }, { notice_period: 0 })  // versi Indonesia: "Segera"
  assert.equal(segera.value, 'Segera')

  const zeroDays = await fill({ label: 'Notice period', type: 'select', options: ['0 days', '15 days', '30 days'] }, { notice_period: 0 })  // opsi "0 days" dipilih
  assert.equal(zeroDays.value, '0 days')

  const none = await fill({ label: 'Notice period', type: 'select', options: ['15 days', '30 days', '60 days'] }, { notice_period: 0 })  // tanpa opsi yang padan
  assert.equal(none.value, '')  // dikosongkan
  assert.equal(none.confidence, 0)  // keyakinan 0
  assert.equal(none.needsReview, true)  // wajib ditinjau
})

// Perilaku: notice_period null, kosong, atau tidak ada tetap kosong berkeyakinan 0; nilai positif tidak berubah.
test('notice_period null, kosong, atau tidak ada tetap kosong berkeyakinan 0; nilai positif tidak berubah', async () => {
  for (const settings of [{}, { notice_period: null }, { notice_period: '' }, { notice_period: Number.NaN }]) {  // lima bentuk "tidak diisi"
    for (const label of ['Notice period', 'Notice period (days)', 'Availability to start']) {  // tiga jenis label
      const res = await fill({ label }, settings)  // isi field
      assert.equal(res.value, '', `${label} ${JSON.stringify(settings)}`)  // tetap kosong
      assert.equal(res.confidence, 0, `${label} ${JSON.stringify(settings)}`)  // keyakinan 0
    }
  }
  const days = await fill({ label: 'Notice period (days)' }, { notice_period: 30 })  // 30 hari
  assert.deepEqual([days.value, days.confidence], ['30', 0.9])  // hasil "30" dengan keyakinan 0,9
  const months = await fill({ label: 'Notice period in months' }, { notice_period: 60 })  // 60 hari berlabel bulan
  assert.deepEqual([months.value, months.confidence], ['2', 0.9])  // hasil "2"
})

// Perilaku: gaji 0 tetap kosong walau notice_period 0 dijawab.
test('gaji 0 tetap kosong walau notice_period 0 dijawab', async () => {
  const salary = await fill({ label: 'Expected salary' }, { desired_salary: 0, notice_period: 0 })  // gaji harapan 0
  assert.equal(salary.value, '')  // kosong
  assert.equal(salary.confidence, 0)
  const ctc = await fill({ label: 'Current CTC' }, { current_ctc: 0, notice_period: 0 })  // CTC saat ini 0
  assert.equal(ctc.value, '')  // kosong
  assert.equal(ctc.confidence, 0)
})

// Perilaku (kartu persetujuan): 0 = "Immediately" (aturan, keyakinan tinggi); null = kosong dan wajib dicek; gaji 0 tetap kosong.
test('kartu persetujuan: notice_period 0 = "Immediately" (aturan, tinggi); null = kosong dan wajib dicek; gaji 0 tetap kosong', async () => {
  const job = { title: 'Backend Engineer', company: 'Contoh PT', description: 'Bangun API.' }  // lowongan fiktif
  const base = {  // profil dan pengaturan dasar fiktif
    first_name: 'Budi', last_name: 'Uji', phone_number: '+628111111111', current_city: 'Yogyakarta',
    years_of_experience: '3', require_visa: 'no', linkedin_url: 'https://linkedin.example/in/budi',
  }
  const card = (rows: any[], part: string) => rows.find((r) => r.question.includes(part))  // pembantu: cari baris jawaban menurut potongan pertanyaan
  ;(aiPipelineService as any).generateAnswer = async () => 'x'  // AI dipalsukan: teks tetap

  const immediate = await buildApprovalAnswers({ settings: { ...base, desired_salary: 0, notice_period: 0 }, profile: { email: 'a@b.test' }, job })  // pengaturan dengan notice_period 0 dan gaji 0
  const notice = card(immediate, 'notice period')  // baris notice period
  assert.equal(notice.answer, 'Immediately')  // jawaban Immediately
  assert.equal(notice.source, 'rule')  // sumber rule
  assert.ok(notice.confidence > 0.8, 'keyakinan tinggi')  // keyakinan tinggi
  assert.equal(notice.needs_review, false)  // tidak perlu ditinjau
  const salary = card(immediate, 'Ekspektasi gaji')  // baris ekspektasi gaji
  assert.equal(salary.answer, '')  // kosong
  assert.equal(salary.needs_review, true)  // wajib ditinjau

  const unset = await buildApprovalAnswers({ settings: { ...base, desired_salary: 9000000, notice_period: null }, profile: { email: 'a@b.test' }, job })  // pengaturan notice_period null
  const empty = card(unset, 'notice period')
  assert.equal(empty.answer, '')  // jawaban kosong
  assert.equal(empty.confidence, 0)  // keyakinan 0
  assert.equal(empty.needs_review, true)  // wajib ditinjau
  assert.equal(empty.source, 'default')  // sumber default
  assert.equal(card(unset, 'Ekspektasi gaji').answer, '9000000')  // gaji 9 juta tetap terbaca
})

// Perilaku (PUT /settings): coerceNoticePeriod menyimpan 0 sebagai 0; kosong, null, NaN, negatif, atau bukan angka menjadi null.
test('PUT /settings: coerceNoticePeriod menyimpan 0 sebagai 0; kosong, null, NaN, negatif, bukan angka menjadi null', () => {
  for (const v of [0, '0', ' 0 ', '0.0']) assert.equal(coerceNoticePeriod(v), 0, String(v))  // empat bentuk 0
  assert.equal(coerceNoticePeriod(14), 14)  // 14 hari
  assert.equal(coerceNoticePeriod('30'), 30)  // teks "30"
  for (const v of [null, undefined, '', '  ', 'abc', -1, '-3', Number.NaN, Infinity, {}, [], true]) {  // masukan tak sah
    assert.equal(coerceNoticePeriod(v), null, String(v))  // semuanya null
  }
})

// Perilaku: hanya notice_period yang boleh menyimpan 0; gaji dan CTC bernilai 0 tetap null.
test('sanitizeSettingsPatch: hanya notice_period yang menyimpan 0; gaji dan CTC 0 tetap null', () => {
  const patch = sanitizeSettingsPatch({ desired_salary: 0, current_ctc: 0, notice_period: 0 })  // patch berisi tiga nilai 0
  assert.equal(patch.notice_period, 0)  // notice_period 0 disimpan
  assert.equal(patch.desired_salary, null)  // gaji 0 jadi null
  assert.equal(patch.current_ctc, null)  // CTC 0 jadi null
  assert.equal(sanitizeSettingsPatch({ notice_period: null }).notice_period, null)  // notice null tetap null
  assert.equal(sanitizeSettingsPatch({ notice_period: '' }).notice_period, null)  // notice kosong jadi null
  assert.equal('notice_period' in sanitizeSettingsPatch({ first_name: 'A' }), false)  // field yang tidak dikirim tidak ikut muncul
})
