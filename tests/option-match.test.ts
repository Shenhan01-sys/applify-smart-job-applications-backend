// Tes unit untuk services/option-match.ts, form-autofill.service.ts, approval-answers.service.ts, dan extension-planner.ts: pilihan select/radio tidak pernah ditebak.
// Jenis: unit dengan AI diblokir/dipalsukan dan database ekstensi palsu; tanpa jaringan. Jalankan: npx tsx --test tests/option-match.test.ts
// Latar: tanpa opsi yang persis sama (setelah normalisasi) atau berawalan pada batas kata, hasilnya kosong berkeyakinan 0 supaya pengguna memutuskan. Padanan Laravel: tes pemilihan nilai dropdown (assertNull bila tidak ada padanan pasti).
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { aiPipelineService } from '../services/ai-pipeline.service.ts'  // layanan AI (dipalsukan)
import { formAutofillService, type FormContext, type FormField } from '../services/form-autofill.service.ts'  // pengisi formulir server serta tipe konteks dan field
import { matchOptionStrict, normalizeOptionText } from '../services/option-match.ts'  // pencocok pilihan ketat dan pembersih teks pilihan
import { ExtensionPlanner, questionKey } from '../services/extension-planner.ts'  // perencana isian ekstensi dan pembuat kunci pertanyaan
import { buildApprovalAnswers } from '../services/approval-answers.service.ts'  // pembuat kartu persetujuan
import { makeExtensionTestDb, USER_ID } from './extension-test-db.ts'  // database palsu khusus ekstensi

/**
 * Pilihan select/radio tidak pernah ditebak: tanpa opsi yang persis sama (dinormalkan) atau tepat satu opsi berawalan
 * jawaban pada batas kata, hasilnya kosong dengan keyakinan 0 supaya pengguna ditanya. Tidak ada cadangan "opsi
 * pertama" (form-autofill.service.ts) dan tidak ada pencocokan "mengandung" (extension-planner.ts). AI diganti tiruan.
 */

// Mock: AI diblokir (melempar galat) supaya jalur tanpa AI terbukti; dipulihkan sesudah tiap tes.
const blockAI = async () => {
  throw new Error('real AI call blocked in tests')
}
;(aiPipelineService as any).generateAnswer = blockAI
afterEach(() => {
  ;(aiPipelineService as any).generateAnswer = blockAI
})

// Pembantu: konteks isi formulir palsu dengan pengaturan tertentu.
const ctx = (settings: Record<string, unknown> = {}): FormContext => ({
  jobTitle: 'Engineer',
  company: 'Acme',
  jobDescription: '',
  userSettings: { first_name: 'Budi', last_name: 'Uji', ...settings },
  userProfile: { email: 'x@example.test' },
})
// Pembantu: field select dan radio palsu dengan label dan pilihan.
const select = (label: string, options: string[]): FormField => ({ type: 'select', label, options })
const radio = (label: string, options: string[]): FormField => ({ type: 'radio', label, options })

// Perilaku: kecocokan persis (setelah dinormalkan) menang; satu pilihan berawalan pada batas kata boleh.
test('matchOptionStrict: persis (dinormalkan) menang; satu opsi berawalan pada batas kata diterima', () => {
  assert.equal(matchOptionStrict('yes', ['No', 'Yes']), 'Yes')  // yes cocok dengan Yes
  assert.equal(matchOptionStrict('  YES. ', ['No', 'Yes']), 'Yes')  // spasi dan titik dinormalkan
  assert.equal(matchOptionStrict('Yes', ['Yes', 'Yes, with sponsorship']), 'Yes') // persis menang atas awalan
  assert.equal(matchOptionStrict('Yes', ['Yes, I am authorized', 'No']), 'Yes, I am authorized')  // berawalan pada batas kata
  assert.equal(matchOptionStrict('Indonesia', ['Indonesia (+62)', 'Malaysia (+60)']), 'Indonesia (+62)')  // Indonesia cocok dengan "Indonesia (+62)"
  assert.equal(matchOptionStrict('Decline', ['Male', 'Decline to self-identify']), 'Decline to self-identify')  // Decline cocok dengan satu pilihan berawalan
  assert.equal(normalizeOptionText('  Prefer   NOT to say! '), 'prefer not to say')  // normalisasi teks pilihan
})

// Perilaku: tanpa kecocokan, bukan batas kata, ambigu, atau duplikat menghasilkan null.
test('matchOptionStrict: tanpa kecocokan, bukan batas kata, ambigu, atau duplikat menghasilkan null', () => {
  assert.equal(matchOptionStrict('Maybe', ['Yes', 'No']), null)  // tidak ada padanan
  assert.equal(matchOptionStrict('No', ['None of the above', 'Non-binary', 'Yes']), null) // bukan batas kata
  assert.equal(matchOptionStrict('Yes, definitely', ['Yes', 'No']), null) // jawaban lebih panjang dari opsi: tidak ditebak
  assert.equal(matchOptionStrict('United States', ['United States of America', 'United States Minor Outlying Islands']), null) // ambigu
  assert.equal(matchOptionStrict('Yes', ['Yes', 'yes ']), null) // opsi duplikat (sama persis sesudah dinormalkan)
  assert.equal(matchOptionStrict('Ya', ['Ya, tentu', 'Ya, dengan syarat']), null)  // dua pilihan berawalan sama: ambigu
  assert.equal(matchOptionStrict('', ['Yes']), null)  // jawaban kosong
  assert.equal(matchOptionStrict(undefined, ['Yes']), null)  // undefined
  assert.equal(matchOptionStrict('Yes', []), null)  // tanpa pilihan
  assert.equal(matchOptionStrict('Yes', ['', '   ']), null)  // pilihan kosong
})

// Perilaku: visa tanpa opsi yang padan kosong berkeyakinan 0, bukan opsi pertama.
test('FormAutofillService visa: tanpa opsi padanan kosong dengan keyakinan 0, bukan opsi pertama', async () => {
  const noMatch = await formAutofillService.fillField(radio('Do you require visa sponsorship?', ['Authorized to work', 'Need sponsorship']), ctx({ require_visa: 'no' }))  // radio dengan pilihan tak sepadan
  assert.equal(noMatch.value, '')  // kosong
  assert.equal(noMatch.confidence, 0)  // keyakinan 0

  const yesNo = await formAutofillService.fillField(radio('Do you require visa sponsorship?', ['Yes', 'No']), ctx({ require_visa: 'no' }))  // radio Yes/No: dijawab No
  assert.equal(yesNo.value, 'No')  // jawaban No
  assert.equal(yesNo.confidence, 0.95)  // keyakinan 0,95

  // "No" persis = nilai bawaan database: tetap dijawab, tetapi keyakinan sedang
  const unconfirmed = await formAutofillService.fillField(radio('Visa sponsorship', ['Yes', 'No']), ctx({ require_visa: 'No' }))  // bawaan database belum dikonfirmasi
  assert.equal(unconfirmed.value, 'No')  // tetap No
  assert.equal(unconfirmed.confidence, 0.6)  // keyakinan 0,6

  const free = await formAutofillService.fillField({ type: 'text', label: 'Visa sponsorship needed?' }, ctx({ require_visa: 'no' }))  // teks bebas dipakai apa adanya
  assert.equal(free.value, 'no') // teks bebas dipakai apa adanya
})

// Perilaku: demografi tidak jatuh ke opsi pertama; pilihan "tidak ingin menyebut" dipakai bila pengguna menyimpannya.
test('FormAutofillService demografi: opsi tak cocok tidak jatuh ke opsi pertama; "Decline" tidak lagi dipilih sendiri', async () => {
  const gender = await formAutofillService.fillField(select('Gender', ['Male', 'Female', "I don't wish to answer"]), ctx())  // tanpa jawaban tersimpan
  assert.equal(gender.value, '') // dulu: "Male" (opsi pertama)
  assert.equal(gender.confidence, 0)  // keyakinan 0

  // Dulu tanpa data tersimpan agen memilih "Decline to self-identify". Demografi adalah fakta pribadi (27 November 2026):
  // tanpa data tersimpan pengguna jawabannya kosong dan wajib dicek, pengguna yang memilih.
  const declined = await formAutofillService.fillField(select('Gender', ['Male', 'Female', 'Decline to self-identify']), ctx())  // pilihan Decline tidak dipilih otomatis
  assert.equal(declined.value, '')  // kosong
  assert.equal(declined.confidence, 0)  // keyakinan 0
  assert.equal(declined.needsReview, true)  // wajib ditinjau
  assert.equal(declined.personalFact?.category, 'demographics')  // kategori fakta pribadi demografi

  // Data tersimpan pengguna tetap dipakai, termasuk bila isinya memang "Decline".
  const declinedSaved = await formAutofillService.fillField(select('Gender', ['Male', 'Female', 'Decline to self-identify']), ctx({ gender: 'Decline' }))  // pengguna menyimpan pilihan Decline
  assert.equal(declinedSaved.value, 'Decline to self-identify')  // dipilih
  assert.equal(declinedSaved.confidence, 0.9)  // keyakinan 0,9

  const saved = await formAutofillService.fillField(select('Veteran status', ['I am a veteran', 'Not a veteran']), ctx({ veteran_status: 'Not a veteran' }))  // status veteran tersimpan
  assert.equal(saved.value, 'Not a veteran')  // dipilih

  const ambiguous = await formAutofillService.fillField(select('Race / ethnicity', ['Asian (East)', 'Asian (South)']), ctx({ ethnicity: 'Asian' }))  // ras/etnis ambigu
  assert.equal(ambiguous.value, '')  // kosong
  assert.equal(ambiguous.confidence, 0)  // keyakinan 0

  const disability = await formAutofillService.fillField(radio('Disability status', ['Yes', 'No']), ctx({ disability_status: 'maybe' }))  // status disabilitas
  assert.equal(disability.value, '')  // kosong
  assert.equal(disability.confidence, 0)  // keyakinan 0
})

// Perilaku: jawaban AI untuk select/radio tanpa opsi padan dikosongkan; teks bebas dipakai apa adanya.
test('FormAutofillService AI: jawaban select/radio tanpa opsi padanan dikosongkan, keyakinan 0, wajib dicek', async () => {
  const withAnswer = (answer: string) => {  // pembantu: ganti jawaban AI palsu
    ;(aiPipelineService as any).generateAnswer = async () => answer
  }
  withAnswer('Yes')
  const ok = await formAutofillService.fillField(select('Do you enjoy solving puzzles?', ['Yes', 'No']), ctx())  // AI menjawab Yes
  assert.equal(ok.value, 'Yes')  // dicocokkan ke opsi
  assert.equal(ok.confidence, 0.75)  // keyakinan 0,75
  assert.equal(ok.source, 'ai')  // sumber ai

  withAnswer('Probably')  // AI menjawab "Probably"
  const miss = await formAutofillService.fillField(select('Do you enjoy solving puzzles?', ['Yes', 'No']), ctx())
  assert.equal(miss.value, '')  // tidak ada opsi padan: kosong
  assert.equal(miss.confidence, 0)  // keyakinan 0
  assert.equal(miss.needsReview, true)  // perlu ditinjau
  assert.equal(miss.source, 'ai')

  withAnswer('Probably')
  const text = await formAutofillService.fillField({ type: 'text', label: 'Anything else about you?' }, ctx())  // kolom teks
  assert.equal(text.value, 'Probably')  // dipakai apa adanya
  assert.equal(text.confidence, 0.75)  // keyakinan 0,75
})

// Perilaku: cadangan terakhir tidak mengisi opsi pertama; checkbox daftar kosong.
test('FormAutofillService cadangan terakhir: select/radio tidak diisi opsi pertama; teks tetap berkeyakinan 0,3', async () => {
  const ctxNoAi = ctx({ use_ai: false })  // AI dimatikan
  const sel = await formAutofillService.fillField(select('Preferred contact time', ['Morning', 'Evening']), ctxNoAi)
  assert.equal(sel.value, '')  // select kosong
  assert.equal(sel.confidence, 0)  // keyakinan 0
  assert.equal(sel.source, 'default')  // sumber default
  assert.equal(sel.needsReview, true)  // perlu ditinjau
  const rad = await formAutofillService.fillField(radio('Preferred contact time', ['Morning', 'Evening']), ctxNoAi)
  assert.equal(rad.value, '')  // radio juga kosong
  const txt = await formAutofillService.fillField({ type: 'textarea', label: 'Tell us more' }, ctxNoAi)
  assert.equal(txt.value, '')  // textarea kosong
  assert.equal(txt.confidence, 0.3)  // keyakinan 0,3
  const chk = await formAutofillService.fillField({ type: 'checkbox', label: 'Pick any', options: ['A', 'B'] }, ctxNoAi)
  assert.deepEqual(chk.value, [])  // checkbox: daftar kosong
})

// Perilaku: kartu persetujuan sponsor visa dengan nilai tak dikenal kosong dan wajib ditinjau.
test('approval-answers: sponsor visa dengan nilai tak dikenal kosong dan wajib dicek (dulu "Yes" dari opsi pertama)', async () => {
  const rows = await buildApprovalAnswers({  // kartu dari pengaturan
    settings: { first_name: 'A', last_name: 'B', phone_number: '+62811', current_city: 'Jogja', years_of_experience: '2', desired_salary: 1, notice_period: 30, require_visa: 'tidak tahu', linkedin_url: 'https://x.test', use_ai: false },
    profile: { email: 'a@b.test' },  // profil fiktif
    job: { title: 'T', company: 'C', description: '', location: 'Singapore' },  // lowongan di Singapore
  })
  const visa = rows.find((r) => r.question.startsWith('Butuh sponsor visa'))!  // baris sponsor visa
  assert.equal(visa.answer, '')  // kosong
  assert.equal(visa.confidence, 0)  // keyakinan 0
  assert.equal(visa.needs_review, true)  // wajib ditinjau
})

// ---- planner ekstensi -------------------------------------------------------------------------------------

// Pembantu: rencanakan isian ekstensi dengan kontrol, jawaban tersimpan, dan aksi AI palsu.
async function plan(opts: { controls: any[]; saved?: Array<{ label: string; answer: string }>; aiActions?: Array<{ controlId: string; value: string }> }) {
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: JSON.stringify({ actions: opts.aiActions ?? [] }) }))  // perencana dengan model palsu
  const store = makeExtensionTestDb({  // database palsu
    jobs: [{ id: 'job-1', title: 'Engineer', company: 'Acme', description: '', location: 'Jakarta, Indonesia' }],
    user_form_answers: (opts.saved ?? []).map((s) => ({ user_id: USER_ID, question_key: questionKey(s.label), question_label: s.label, answer: s.answer })),
  })
  return planner.planForm({  // rencanakan halaman Greenhouse
    db: store.db,
    userId: USER_ID,
    jobId: 'job-1',
    pageUrl: 'https://boards.greenhouse.io/acme/jobs/1',
    rawControls: opts.controls,
  })
}

// Perilaku: jawaban tersimpan hanya dipakai bila persis atau satu pilihan berawalan; selainnya ditanyakan.
test('planner: jawaban tersimpan hanya dipakai bila persis atau satu opsi berawalan pada batas kata', async () => {
  const controls = [  // tiga kontrol select
    { controlId: 'c1', kind: 'select', label: 'Work authorization status', options: ['Yes, I am authorized', 'No'], required: true },  // satu cocok berawalan
    { controlId: 'c2', kind: 'select', label: 'Pick a colour', options: ['Red', 'Blue'], required: true },  // tanpa padanan
    { controlId: 'c3', kind: 'select', label: 'Country of residence', options: ['United States of America', 'United States Minor Outlying Islands'], required: true },  // ambigu
  ]
  const res = await plan({  // rencanakan dengan jawaban tersimpan
    controls,
    saved: [
      { label: 'Work authorization status', answer: 'Yes' },
      { label: 'Pick a colour', answer: 'Green' },
      { label: 'Country of residence', answer: 'United States' },
    ],
  })
  const byId = new Map(res.actions.map((a) => [a.controlId, a]))  // peta aksi
  assert.equal((byId.get('c1') as any)?.value, 'Yes, I am authorized')  // dipilih "Yes, I am authorized"
  assert.equal(byId.has('c2'), false) // tidak ada padanan: tidak diisi
  assert.equal(byId.has('c3'), false) // ambigu: tidak diisi
  // yang tidak terisi masuk daftar pertanyaan untuk pengguna
  const pendingKeys = res.pendingQuestions.map((q) => q.key)  // kunci pertanyaan tertunda
  assert.ok(pendingKeys.includes(questionKey('Pick a colour')))  // warna ditanyakan
  assert.ok(pendingKeys.includes(questionKey('Country of residence')))  // negara ditanyakan
})

// Perilaku: nilai AI untuk select/radio tidak memakai pencocokan "mengandung".
test('planner: nilai AI untuk select/radio tidak memakai pencocokan "mengandung" lagi', async () => {
  const res = await plan({  // rencanakan dengan tiga aksi AI
    controls: [
      { controlId: 'c1', kind: 'select', label: 'Are you open to relocation?', options: ['Yes', 'No'], required: true },
      { controlId: 'c2', kind: 'radio', label: 'Preferred shift', groupLabel: 'Preferred shift', options: ['Day', 'Night'], required: true },
      { controlId: 'c3', kind: 'select', label: 'Preferred contract length', options: ['Immediately', '1 month', '2 months'], required: true },
    ],
    aiActions: [  // aksi dari AI palsu
      { controlId: 'c1', value: 'Yes, definitely' }, // dulu cocok ke "Yes" lewat "mengandung"
      { controlId: 'c2', value: 'Night' }, // persis
      { controlId: 'c3', value: '1' }, // "1" berawalan "1 month" pada batas kata, satu-satunya
    ],
  })
  const byId = new Map(res.actions.map((a) => [a.controlId, a]))  // peta aksi
  assert.equal(byId.has('c1'), false)  // c1 tidak diisi
  assert.equal((byId.get('c2') as any)?.value, 'Night')  // c2 persis
  assert.equal((byId.get('c3') as any)?.value, '1 month')  // c3 berawalan
  assert.ok(res.pendingQuestions.some((q) => q.key === questionKey('Are you open to relocation?')))  // c1 ditanyakan
})
