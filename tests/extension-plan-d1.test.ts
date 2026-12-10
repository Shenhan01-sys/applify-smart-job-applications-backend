// Tes unit dan integrasi untuk ExtensionPlanner dan sanitizeExtensionControls pada kontrol berpetunjuk (searchable, toggle, cvSourceUpload, minLength, maxLength, pattern, inputMode) dan alur persetujuan (consent) di panel ekstensi.
// Aturan: persetujuan wajib tidak dicentang otomatis tanpa jawaban pengguna, opt-in pemasaran tidak pernah dicentang, nilai AI dipotong sesuai batas kolom, nomor telepon diberi kode negara, dan pola regex dari halaman tidak dijalankan di server.
// Model AI dipalsukan dengan fungsi yang menangkap prompt (Capture). Padanan Laravel: unit test validator dan feature test planner. Jalankan dengan npx tsx --test pada berkas tes ini.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import {  // Impor fungsi planner dan sanitizer
  EXT_QUESTION_REASONS,  // Impor EXT_QUESTION_REASONS
  ExtensionPlanner,  // Impor ExtensionPlanner
  consentAnswerKey,  // Impor consentAnswerKey
  fitToConstraints,  // Impor fitToConstraints
  isAffirmativeConsent,  // Impor isAffirmativeConsent
  isConsentCheckbox,  // Impor isConsentCheckbox
  isMarketingOptIn,  // Impor isMarketingOptIn
  neutralPhoneNumber,  // Impor neutralPhoneNumber
  sanitizeExtensionControls,  // Impor sanitizeExtensionControls
  sanitizePendingQuestions,  // Impor sanitizePendingQuestions
} from '../services/extension-planner.js'  // Sumber impor: ../services/extension-planner.js
import { buildApp, issueToken, makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor buildApp, issueToken, makeExtensionTestDb, USER_ID dari ./extension-test-db.js

// -------------------------------------------------------------------------------------------------------------
// Paket D-1: sakelar mode, combobox pencarian, persetujuan, batas kolom, nomor telepon netral, alasan pertanyaan
// -------------------------------------------------------------------------------------------------------------

const PAGE_URL = 'https://dealls.com/apply/123'  // Konstanta data uji PAGE_URL

interface Capture {  // Bentuk tangkapan panggilan AI
  calls: number
  user: string
  system: string
}

async function plan(  // Pembantu: jalankan planner dan tangkap prompt
  rawControls: unknown[],
  opts: { aiText?: string; answers?: Array<{ question_key: string; answer: string }>; profile?: Record<string, unknown>; settings?: Record<string, unknown> } = {}
) {
  const cap: Capture = { calls: 0, user: '', system: '' }  // Tangkapan awal
  const planner = new ExtensionPlanner(async (req) => {  // Planner dengan model palsu
    cap.calls++
    cap.user = req.user
    cap.system = req.system
    return { model: 'm', text: opts.aiText ?? '{"actions":[]}' }
  })
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    jobs: [{ id: 'job-1', title: 'Backend', company: 'Acme', description: '', location: 'Jakarta' }],
    profiles: [{ id: USER_ID, full_name: 'Budi Santoso', location: 'Jakarta Selatan, Indonesia', phone: '0812-3456-7890', ...(opts.profile ?? {}) }],
    user_automation_settings: [{ user_id: USER_ID, email: 'budi@example.id', ...(opts.settings ?? {}) }],
    user_form_answers: (opts.answers ?? []).map((a) => ({ user_id: USER_ID, question_label: a.question_key, ...a })),
  })
  const res = await planner.planForm({ db: store.db, userId: USER_ID, jobId: 'job-1', pageUrl: PAGE_URL, rawControls })  // Minta rencana pengisian
  return { res, cap }
}

const base = (over: Record<string, unknown> = {}) => ({  // Pembuat kontrol dasar
  controlId: 'c1',
  kind: 'text',
  label: 'Kolom',
  groupLabel: '',
  name: '',
  placeholder: '',
  inputType: 'text',
  required: true,
  options: [],
  currentValue: '',
  ...over,
})
const ai = (...actions: Array<{ controlId: string; value: unknown }>) => JSON.stringify({ actions })  // Pembuat balasan AI berisi aksi
const valueOf = (res: { actions: Array<{ controlId: string; value: string | boolean }> }, id: string) => res.actions.find((a) => a.controlId === id)?.value  // Pembantu: ambil nilai aksi untuk satu kontrol

// ---------- Sanitizer ----------

// Tes: sanitizer menerima searchable, toggle, cvSourceUpload, batas panjang, pola, dan inputMode yang sah
test('sanitizer: searchable, toggle, cvSourceUpload, batas panjang, pola, dan inputMode diterima hanya untuk jenis yang sah', () => {
  const [sel, tog, tel] = sanitizeExtensionControls([  // Saring tiga kontrol
    base({ controlId: 's', kind: 'select', searchable: true }),
    base({ controlId: 't', kind: 'radio', options: ['File PDF'], toggle: true, cvSourceUpload: true }),
    base({ controlId: 'p', inputType: 'tel', minLength: 9, maxLength: 14, pattern: '[0-9+]{9,14}', inputMode: ' TEL ' }),
  ])
  assert.equal(sel.searchable, true)  // Cek: sel.searchable sama dengan true
  assert.equal(tog.toggle, true)  // Cek: tog.toggle sama dengan true
  assert.equal(tog.cvSourceUpload, true)  // Cek: tog.cvSourceUpload sama dengan true
  assert.equal(tel.minLength, 9)  // Cek: tel.minLength sama dengan 9
  assert.equal(tel.maxLength, 14)  // Cek: tel.maxLength sama dengan 14
  assert.equal(tel.pattern, '[0-9+]{9,14}')  // Cek: tel.pattern sama dengan '[0-9+]{9,14}'
  assert.equal(tel.inputMode, 'tel')  // Cek: tel.inputMode sama dengan 'tel'
})

// Tes: petunjuk di jenis yang salah, bukan true persis, atau di luar batas dibuang
test('sanitizer: petunjuk di jenis yang salah, bukan true persis, atau di luar batas dibuang; pola dipotong 200 karakter', () => {
  const [a] = sanitizeExtensionControls([base({ kind: 'text', searchable: true, toggle: true, cvSourceUpload: true })])  // Kontrol teks dengan petunjuk select
  for (const key of ['searchable', 'toggle', 'cvSourceUpload']) assert.ok(!(key in a), key)  // Ulangi untuk setiap data: cek: key in a bernilai salah
  const [b] = sanitizeExtensionControls([base({ kind: 'select', searchable: 'true', minLength: 3, maxLength: 5, pattern: 'x' })])  // Kontrol select dengan nilai string
  for (const key of ['searchable', 'minLength', 'maxLength', 'pattern']) assert.ok(!(key in b), key)  // Ulangi untuk setiap data: cek: key in b bernilai salah
  const [c] = sanitizeExtensionControls([base({ kind: 'radio', cvSourceUpload: true })])  // Radio dengan cvSourceUpload
  assert.ok(!('cvSourceUpload' in c), 'cvSourceUpload hanya bersama toggle')  // Cek: 'cvSourceUpload' in c bernilai salah (cvSourceUpload hanya bersama toggle)
  const [d] = sanitizeExtensionControls([  // Kontrol dengan pola mencurigakan
    base({ minLength: -1, maxLength: 1.5, pattern: 'y'.repeat(500), inputMode: 'javascript:alert(1)' }),
    ])
  assert.ok(!('minLength' in d) && !('maxLength' in d) && !('inputMode' in d))  // Cek: 'minLength' in d) && !('maxLength' in d) && !('inputMode' in d bernilai salah
  assert.equal(d.pattern?.length, 200)  // Cek: d.pattern?.length sama dengan 200
  const [e] = sanitizeExtensionControls([base({ minLength: 10, maxLength: 5 }), base({ controlId: 'c2', minLength: '9', maxLength: 1_000_000 })])  // Batas panjang terbalik
  assert.ok(!('minLength' in e), 'minLength di atas maxLength dibuang')  // Cek: 'minLength' in e bernilai salah (minLength di atas maxLength dibuang)
  assert.equal(e.maxLength, 5)  // Cek: e.maxLength sama dengan 5
  const [, f] = sanitizeExtensionControls([base(), base({ controlId: 'c2', minLength: '9', maxLength: 1_000_000 })])  // Batas panjang berupa string
  assert.ok(!('minLength' in f) && !('maxLength' in f), 'bukan bilangan atau terlalu besar')  // Cek: 'minLength' in f) && !('maxLength' in f bernilai salah (bukan bilangan atau terlalu besar)
})

// Tes: kontrol tanpa petunjuk tidak mendapat kunci baru
test('sanitizer: kontrol tanpa petunjuk tidak mendapat kunci baru', () => {
  const [c] = sanitizeExtensionControls([base()])  // Saring
  for (const key of ['searchable', 'toggle', 'cvSourceUpload', 'minLength', 'maxLength', 'pattern', 'inputMode']) assert.ok(!(key in c), key)  // Ulangi untuk setiap data: cek: key in c bernilai salah
})

// Tes: sanitizePendingQuestions menerima reason hanya dari daftar tertutup
test('sanitizePendingQuestions: reason hanya dari daftar tertutup', () => {
  const out = sanitizePendingQuestions([  // Saring
    { label: 'Setuju syarat', kind: 'check', reason: 'consent' },
    { label: 'Kolom aneh', kind: 'text', reason: '<script>' },
  ])
  assert.equal(out[0].reason, 'consent')  // Cek: out[0].reason sama dengan 'consent'
  assert.ok(!('reason' in out[1]))  // Cek: 'reason' in out[1] bernilai salah
  assert.ok(EXT_QUESTION_REASONS.includes('free_text'))  // Cek: EXT_QUESTION_REASONS.includes('free_text') bernilai benar
})

// ---------- Sakelar mode ----------

// Tes: radio sakelar File PDF tidak pernah ditanyakan, direncanakan, atau dikirim ke AI
test('toggle: radio sakelar "File PDF" tidak pernah ditanyakan, direncanakan, atau dikirim ke AI; kontrol lain tetap', async () => {
  const { res, cap } = await plan(  // Jalankan planner
    [
      base({ controlId: 'rg_0', kind: 'radio', label: 'File PDF', groupLabel: 'File PDF', inputType: 'radio', options: ['File PDF'], toggle: true, cvSourceUpload: true }),
      base({ controlId: 'f1', kind: 'file', label: 'Resume', inputType: 'file', required: false }),
      base({ controlId: 'c2', label: 'Alasan melamar', kind: 'textarea', inputType: 'textarea' }),
    ],
    { aiText: ai({ controlId: 'rg_0', value: 'File PDF' }) }
  )
  assert.deepEqual(res.actions, [])  // Cek: res.actions berisi sama persis dengan []
  assert.deepEqual(res.pendingQuestions.map((q) => q.label), ['Alasan melamar'])  // Cek: res.pendingQuestions.map((q) => q.label) berisi sama persis dengan ['Alasan melamar']
  assert.ok(!cap.user.includes('rg_0') && !cap.user.includes('File PDF'))  // Cek: cap.user.includes('rg_0') && !cap.user.includes('File PDF') bernilai salah
  assert.equal(res.fileTargets.length, 1, 'unggahan CV tetap direncanakan')  // Cek: res.fileTargets.length sama dengan 1 (unggahan CV tetap direncanakan)
})

// ---------- Combobox pencarian ----------

// Tes: Lokasi searchable tanpa pilihan diisi kota dari profil sebagai teks bebas dengan typeToSearch
test('searchable: "Lokasi" tanpa pilihan diisi kota dari profil sebagai teks bebas dengan typeToSearch', async () => {
  const { res } = await plan([base({ controlId: 's1', kind: 'select', label: 'Lokasi', inputType: 'text', searchable: true, role: 'combobox' })])  // Jalankan planner
  assert.deepEqual(res.actions, [{ controlId: 's1', kind: 'select', value: 'Jakarta Selatan', source: 'fact', typeToSearch: true }])
  assert.deepEqual(res.pendingQuestions, [])  // Cek: res.pendingQuestions berisi sama persis dengan []
})

// Tes: tanpa data kota dan AI diam, kolom wajib ditanyakan sebagai teks bebas
test('searchable: tanpa data kota dan AI diam, kolom wajib ditanyakan sebagai teks bebas dengan alasan free_text', async () => {
  const { res } = await plan([base({ controlId: 's1', kind: 'select', label: 'Perusahaan impian', searchable: true })])  // Jalankan planner
  assert.deepEqual(res.actions, [])  // Cek: res.actions berisi sama persis dengan []
  assert.deepEqual(
    res.pendingQuestions.map((q) => [q.label, q.kind, q.reason, q.options]),
    [['Perusahaan impian', 'text', 'free_text', undefined]]
  )
})

// Tes: jawaban AI untuk combobox pencarian tanpa pilihan ikut typeToSearch
test('searchable: jawaban AI untuk combobox pencarian tanpa pilihan ikut typeToSearch; dengan pilihan terbaca tidak', async () => {
  const { res, cap } = await plan(  // Jalankan planner
    [
      base({ controlId: 's1', kind: 'select', label: 'Bidang minat', searchable: true }),
      base({ controlId: 's2', kind: 'select', label: 'Tingkat pendidikan', searchable: true, options: ['S1', 'S2'] }),
    ],
    { aiText: ai({ controlId: 's1', value: 'Teknologi' }, { controlId: 's2', value: 'S1' }) }
  )
  assert.deepEqual(res.actions.find((a) => a.controlId === 's1'), { controlId: 's1', kind: 'select', value: 'Teknologi', source: 'ai', typeToSearch: true })
  assert.deepEqual(res.actions.find((a) => a.controlId === 's2'), { controlId: 's2', kind: 'select', value: 'S1', source: 'ai' })
  const sent = JSON.parse(cap.user.slice(cap.user.indexOf('<untrusted_form_controls>') + 25, cap.user.lastIndexOf('</untrusted_form_controls>')))  // Kontrol yang dikirim ke AI
  assert.equal(sent[0].searchable, true)  // Cek: sent[0].searchable sama dengan true
  assert.ok(!('searchable' in sent[1]), 'dengan daftar pilihan, jawabannya salah satu pilihan')  // Cek: 'searchable' in sent[1] bernilai salah (dengan daftar pilihan, jawabannya salah satu pilihan)
  assert.ok(cap.system.includes('searchable'))  // Cek: cap.system.includes('searchable') bernilai benar
})

// Tes: jawaban tersimpan untuk combobox pencarian tanpa pilihan ikut typeToSearch
test('searchable: jawaban tersimpan untuk combobox pencarian tanpa pilihan ikut typeToSearch', async () => {
  const { res } = await plan([base({ controlId: 's1', kind: 'select', label: 'Kota asal', searchable: true })], {  // Jalankan planner
    answers: [{ question_key: 'kota asal', answer: 'Bandung' }],
  })
  assert.deepEqual(res.actions, [{ controlId: 's1', kind: 'select', value: 'Bandung', source: 'saved', typeToSearch: true }])
})

// Tes: dropdown kustom biasa tanpa pilihan (bukan pencarian) tetap select dengan alasan no_options
test('dropdown kustom biasa tanpa pilihan (bukan pencarian) tetap select dengan alasan no_options', async () => {
  const { res } = await plan([base({ controlId: 's1', kind: 'select', label: 'Jenis kelamin' })])  // Jalankan planner
  assert.deepEqual(res.pendingQuestions.map((q) => [q.kind, q.reason]), [['select', 'no_options']])
})

// ---------- Persetujuan dan opt-in pemasaran ----------

// Tes: syarat wajib menjadi pertanyaan consent dan tidak pernah dicentang tahap ini
test('persetujuan: syarat wajib menjadi pertanyaan consent dan tidak pernah dicentang tahap tersimpan atau AI; kebijakan privasi wajib dicentang otomatis (REQ-065)', async () => {
  const controls = [  // Daftar kontrol
    base({ controlId: 'k1', kind: 'checkbox', inputType: 'checkbox', label: 'Saya setuju dengan Syarat dan Ketentuan' }),
    base({ controlId: 'k2', kind: 'checkbox', inputType: 'checkbox', label: 'I have read the Privacy Policy' }),
    base({ controlId: 'k3', kind: 'checkbox', inputType: 'checkbox', label: 'I agree to the terms' }),
  ]
  const { res, cap } = await plan(controls, {  // Jalankan planner
    answers: [
      { question_key: 'saya setuju dengan syarat dan ketentuan', answer: 'ya' },
      { question_key: 'i agree to the terms', answer: 'yes' },
    ],
    aiText: ai({ controlId: 'k1', value: true }, { controlId: 'k2', value: true }, { controlId: 'k3', value: 'ya' }),
  })
  // k2 (kebijakan privasi, wajib, tanpa jawaban pengguna) dicentang otomatis oleh aturan REQ-065; jawaban AI tidak dipakai.
  assert.deepEqual(res.actions, [{ controlId: 'k2', kind: 'checkbox', value: true, source: 'fact', autoConsent: 'data_processing' }])
  assert.deepEqual(
    res.pendingQuestions.map((q) => [q.label, q.kind, q.required, q.reason]),
    [
      ['Saya setuju dengan Syarat dan Ketentuan', 'check', true, 'consent'],
      ['I agree to the terms', 'check', true, 'consent'],
    ]
  )
  assert.equal(cap.calls, 0, 'tidak ada kontrol yang tersisa untuk AI, jadi model tidak dipanggil')  // Cek: cap.calls sama dengan 0 (tidak ada kontrol yang tersisa untuk AI, jadi model tidak dipanggil)
})

// Tes: sudah dicentang pengguna di halaman tidak ditanyakan; opsional tidak ditanyakan
test('persetujuan: sudah dicentang pengguna di halaman tidak ditanyakan; opsional tidak ditanyakan dan tidak dicentang', async () => {
  const { res } = await plan(  // Jalankan planner
    [
      base({ controlId: 'k1', kind: 'checkbox', inputType: 'checkbox', label: 'Saya setuju dengan syarat', checked: true, currentValue: 'true' }),
      base({ controlId: 'k2', kind: 'checkbox', inputType: 'checkbox', label: 'Saya setuju dengan kebijakan privasi', required: false }),
    ],
    { aiText: ai({ controlId: 'k2', value: true }) }
  )
  assert.deepEqual(res.actions, [])  // Cek: res.actions berisi sama persis dengan []
  assert.deepEqual(res.pendingQuestions, [])  // Cek: res.pendingQuestions berisi sama persis dengan []
})

// Tes: opt-in pemasaran tidak pernah dicentang walau AI atau jawaban tersimpan setuju
test('opt-in pemasaran: tidak pernah dicentang walau AI atau jawaban tersimpan setuju; wajib menjadi pertanyaan marketing_optin', async () => {
  const { res } = await plan(  // Jalankan planner
    [
      base({ controlId: 'm1', kind: 'checkbox', inputType: 'checkbox', label: 'Saya setuju menerima newsletter dan promo', required: false }),
      base({ controlId: 'm2', kind: 'checkbox', inputType: 'checkbox', label: 'Kirimi saya info lowongan lain', required: true }),
    ],
    {
      answers: [{ question_key: 'saya setuju menerima newsletter dan promo', answer: 'ya' }],
      aiText: ai({ controlId: 'm1', value: true }, { controlId: 'm2', value: true }),
    }
  )
  assert.deepEqual(res.actions, [])  // Cek: res.actions berisi sama persis dengan []
  assert.deepEqual(res.pendingQuestions.map((q) => [q.label, q.reason]), [['Kirimi saya info lowongan lain', 'marketing_optin']])
})

// Tes: radio satu pilihan Saya setuju tidak pernah dipilih otomatis dan tidak dianggap persetujuan data
test('persetujuan: radio satu pilihan "Saya setuju" tidak pernah dipilih otomatis dan tidak dianggap sakelar, walau ditandai toggle', async () => {
  const { res } = await plan(  // Jalankan planner
    [
      base({ controlId: 'rg_1', kind: 'radio', inputType: 'radio', label: 'Saya setuju', groupLabel: 'Saya setuju', options: ['Saya setuju'], toggle: true }),
      base({ controlId: 'rg_2', kind: 'radio', inputType: 'radio', label: 'File PDF', groupLabel: 'File PDF', options: ['File PDF'], toggle: true, cvSourceUpload: true }),
    ],
    { aiText: ai({ controlId: 'rg_1', value: 'Saya setuju' }), answers: [{ question_key: 'saya setuju', answer: 'Saya setuju' }] }
  )
  assert.deepEqual(res.actions, [])  // Cek: res.actions berisi sama persis dengan []
  assert.deepEqual(res.pendingQuestions.map((q) => [q.label, q.kind, q.reason]), [['Saya setuju', 'radio', 'consent']])
})

// Tes: kotak centang biasa tetap bisa dijawab AI; pembeda persetujuan dan pemasaran
test('persetujuan: kotak centang biasa tetap bisa dijawab AI; pembeda persetujuan dan pemasaran', async () => {
  const { res } = await plan([base({ controlId: 'x1', kind: 'checkbox', inputType: 'checkbox', label: 'Bersedia bekerja shift', required: false })], {  // Jalankan planner
    aiText: ai({ controlId: 'x1', value: true }),
  })
  assert.deepEqual(res.actions.map((a) => [a.controlId, a.value, a.source]), [['x1', true, 'ai']])
  const mk = (label: string) => sanitizeExtensionControls([base({ kind: 'checkbox', label })])[0]  // Pembuat kontrol checkbox dari label
  assert.equal(isConsentCheckbox(mk('Saya setuju dengan Kebijakan Privasi')), true)  // Cek: isConsentCheckbox(mk('Saya setuju dengan Kebijakan Privasi')) sama dengan true
  assert.equal(isMarketingOptIn(mk('Saya setuju menerima promo')), true)  // Cek: isMarketingOptIn(mk('Saya setuju menerima promo')) sama dengan true
  assert.equal(isConsentCheckbox(mk('Saya setuju menerima promo')), false, 'pemasaran tidak dihitung persetujuan')  // Cek: isConsentCheckbox(mk('Saya setuju menerima promo')) sama dengan false (pemasaran tidak dihitung persetujuan)
  assert.equal(isConsentCheckbox(mk('Bersedia shift malam')), false)  // Cek: isConsentCheckbox(mk('Bersedia shift malam')) sama dengan false
})

// ---------- Batas dan format ----------

// Tes: batas kolom; prompt memuat minLength, maxLength, pattern, inputMode; aturan format telepon
test('batas kolom: prompt memuat minLength, maxLength, pattern, inputMode; aturan format telepon dan persetujuan ada di system prompt', async () => {
  const { cap } = await plan(  // Jalankan planner
    [
      base({ controlId: 'c1', label: 'Nomor induk mahasiswa', minLength: 8, maxLength: 12, pattern: '[0-9]+', inputMode: 'numeric' }),
      base({ controlId: 'c2', label: 'Nomor telepon aktif', inputType: 'tel' }),
    ],
    { aiText: ai({ controlId: 'c1', value: '12345678' }) }
  )
  const sent = JSON.parse(cap.user.slice(cap.user.indexOf('<untrusted_form_controls>') + 25, cap.user.lastIndexOf('</untrusted_form_controls>')))  // Kontrol yang dikirim ke AI
  const c1 = sent.find((c: { controlId: string }) => c.controlId === 'c1')  // Kontrol c1
  assert.deepEqual([c1.minLength, c1.maxLength, c1.pattern, c1.inputMode], [8, 12, '[0-9]+', 'numeric'])
  assert.ok(/minLength, maxLength/.test(cap.system))  // Cek: /minLength, maxLength/.test(cap.system) bernilai benar
  assert.ok(/\+<kode negara>/.test(cap.system))  // Cek: /\+<kode negara>/.test(cap.system) bernilai benar
  assert.ok(/syarat dan ketentuan/.test(cap.system))  // Cek: /syarat dan ketentuan/.test(cap.system) bernilai benar
})

// Tes: nilai AI di atas maxLength kolom teks dilewati; area teks dipotong di batas kalimat
test('batas kolom: nilai AI di atas maxLength kolom teks dilewati; area teks dipotong di batas kalimat; di bawah minLength dilewati', async () => {
  const long = 'Saya bersemangat bergabung dengan tim Anda. Pengalaman saya cocok dengan kebutuhan peran ini. Terima kasih atas waktunya.'  // Jawaban AI panjang
  const { res } = await plan(  // Jalankan planner
    [
      base({ controlId: 'c1', label: 'Nama panggilan', maxLength: 10 }),
      base({ controlId: 'c2', label: 'Alasan melamar', kind: 'textarea', inputType: 'textarea', maxLength: 100 }),
      base({ controlId: 'c3', label: 'Kode referral', minLength: 6 }),
    ],
    { aiText: ai({ controlId: 'c1', value: 'Budi Santoso Wijaya' }, { controlId: 'c2', value: long }, { controlId: 'c3', value: 'AB' }) }
  )
  assert.equal(valueOf(res, 'c1'), undefined)  // Cek: valueOf(res, 'c1') sama dengan undefined
  assert.equal(valueOf(res, 'c3'), undefined)  // Cek: valueOf(res, 'c3') sama dengan undefined
  const c2 = String(valueOf(res, 'c2'))  // Nilai kolom c2
  assert.ok(c2.length <= 100 && c2.endsWith('.') && c2.includes('kebutuhan peran ini'), c2)  // Cek: c2.length <= 100 && c2.endsWith('.') && c2.includes('kebutuhan peran ini') bernilai benar
  assert.deepEqual(res.pendingQuestions.map((q) => q.label).sort(), ['Kode referral', 'Nama panggilan'])
})

// Tes: fakta (email) lebih panjang dari maxLength tidak dipotong; kolom menjadi pertanyaan
test('batas kolom: fakta (email) yang lebih panjang dari maxLength tidak dipotong, kolom jadi pertanyaan', async () => {
  const { res } = await plan([base({ controlId: 'e1', label: 'Email', inputType: 'email', maxLength: 8 })])  // Jalankan planner
  assert.deepEqual(res.actions, [])  // Cek: res.actions berisi sama persis dengan []
  assert.deepEqual(res.pendingQuestions.map((q) => q.label), ['Email'])  // Cek: res.pendingQuestions.map((q) => q.label) berisi sama persis dengan ['Email']
})

// Tes: fitToConstraints tidak menjalankan pola di server (tidak ada pembekuan karena regex jahat)
test('fitToConstraints: pola tidak dijalankan di server (tidak ada pembekuan karena regex jahat)', () => {
  const c = sanitizeExtensionControls([base({ pattern: '(a+)+$', maxLength: 100 })])[0]  // Kontrol dengan pola regex berbahaya
  const started = Date.now()  // Catat waktu mulai
  assert.equal(fitToConstraints(c, `${'a'.repeat(60)}!`), `${'a'.repeat(60)}!`)  // Cek: fitToConstraints(c, `${'a'.repeat(60)}!`) sama dengan `${'a'.repeat(60)}!`
  assert.ok(Date.now() - started < 200)  // Cek: Date.now() - started < 200 bernilai benar
  assert.equal(fitToConstraints(c, 'x'.repeat(101)), null)  // Cek: fitToConstraints(c, 'x'.repeat(101)) sama dengan null
})

// ---------- Telepon netral ----------

// Tes: neutralPhoneNumber menambah kode negara dan membuang pemisah; bentuk tidak pasti dibiarkan
test('neutralPhoneNumber: kode negara ditambahkan, pemisah dibuang, bentuk yang tidak pasti tidak ditebak', () => {
  assert.equal(neutralPhoneNumber('0812-3456-7890'), '+6281234567890')  // Cek: neutralPhoneNumber('0812-3456-7890') sama dengan '+6281234567890'
  assert.equal(neutralPhoneNumber('+62 812 3456 7890'), '+6281234567890')  // Cek: neutralPhoneNumber('+62 812 3456 7890') sama dengan '+6281234567890'
  assert.equal(neutralPhoneNumber('62 812 3456 7890'), '+6281234567890')  // Cek: neutralPhoneNumber('62 812 3456 7890') sama dengan '+6281234567890'
  assert.equal(neutralPhoneNumber('0062 812 3456 7890'), '+6281234567890')  // Cek: neutralPhoneNumber('0062 812 3456 7890') sama dengan '+6281234567890'
  assert.equal(neutralPhoneNumber('(021) 5555 1234', 'Indonesia'), '+62215555 1234'.replace(' ', ''))
  assert.equal(neutralPhoneNumber('0412 345 678', 'Australia'), '+61412345678')  // Cek: neutralPhoneNumber('0412 345 678', 'Australia') sama dengan '+61412345678'
  assert.equal(neutralPhoneNumber('0123456', 'Atlantis'), '0123456', 'negara di luar daftar: angka saja')  // Cek: neutralPhoneNumber('0123456', 'Atlantis') sama dengan '0123456' (negara di luar daftar: angka saja)
  assert.equal(neutralPhoneNumber('812345678'), '812345678', 'tanpa nol atau kode negara tidak ditebak')  // Cek: neutralPhoneNumber('812345678') sama dengan '812345678' (tanpa nol atau kode negara tidak ditebak)
  assert.equal(neutralPhoneNumber('abc'), '')  // Cek: neutralPhoneNumber('abc') sama dengan ''
})

// Tes: token phone dan kolom tel berisi nomor netral dengan kode negara
test('telepon: token {{phone}} dan kolom tel berisi nomor netral dengan kode negara', async () => {
  const { res } = await plan(  // Jalankan planner
    [base({ controlId: 'p1', label: 'No. HP', inputType: 'tel' }), base({ controlId: 'p2', label: 'Kontak' })],
    { aiText: ai({ controlId: 'p2', value: '{{phone}}' }) }
  )
  assert.equal(valueOf(res, 'p1'), '+6281234567890')  // Cek: valueOf(res, 'p1') sama dengan '+6281234567890'
  assert.equal(valueOf(res, 'p2'), '+6281234567890')  // Cek: valueOf(res, 'p2') sama dengan '+6281234567890'
})

// ---------- Kolom wajib tidak dibuang diam-diam ----------

// Tes: kolom wajib tanpa label menjadi pertanyaan no_label; opsional tanpa label tidak ditanyakan
test('kolom wajib tanpa label menjadi pertanyaan no_label; opsional tanpa label tetap tidak ditanyakan', async () => {
  const { res } = await plan([  // Jalankan planner
    base({ controlId: 'u1', label: '', required: true }),
    base({ controlId: 'u2', label: '', required: false }),
    base({ controlId: 'u3', kind: 'select', label: '', required: true, options: ['A', 'B'] }),
  ])
  assert.deepEqual(
    res.pendingQuestions.map((q) => [q.label, q.kind, q.reason]),
    [
      ['Kolom wajib tanpa label 1', 'text', 'no_label'],
      ['Kolom wajib tanpa label 2', 'select', 'no_label'],
    ]
  )
})

// Tes: kolom wajib yang nonaktif atau hanya-baca tetap muncul sebagai pertanyaan dengan alasannya
test('kolom wajib yang nonaktif atau hanya-baca tetap muncul sebagai pertanyaan dengan alasannya', async () => {
  const { res } = await plan([  // Jalankan planner
    base({ controlId: 'd1', label: 'Nomor pegawai', disabled: true }),
    base({ controlId: 'r1', label: 'Kode kampus', readOnly: true }),
  ])
  const reasons = Object.fromEntries(res.pendingQuestions.map((q) => [q.label, q.reason]))  // Alasan per label
  assert.deepEqual(reasons, { 'Nomor pegawai': 'disabled', 'Kode kampus': 'readonly' })
})

// ---------- Persetujuan dari panel: terikat pada persetujuan lamaran ini ----------

const NOW = new Date('2026-11-24T05:00:00Z')  // Waktu acuan tetap
const FUTURE = '2026-11-24T12:00:00Z'  // Konstanta data uji FUTURE
const APPROVAL_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'  // Konstanta data uji APPROVAL_A
const APPROVAL_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2'  // Konstanta data uji APPROVAL_B
const TERMS_LABEL = 'Saya setuju dengan Syarat dan Ketentuan'  // Konstanta data uji TERMS_LABEL

// Menyiapkan database, planner, aplikasi, token, dan pembantu jawaban persetujuan
async function consentSetup() {
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    approval_requests: [
      { id: APPROVAL_A, user_id: USER_ID, job_id: 'job-a', application_id: 'app-a', status: 'approved', expires_at: FUTURE },
      { id: APPROVAL_B, user_id: USER_ID, job_id: 'job-b', application_id: 'app-b', status: 'approved', expires_at: FUTURE },
    ],
    jobs: [
      { id: 'job-a', title: 'Backend', company: 'Acme', platform_source: 'kalibrr', external_url: 'https://www.kalibrr.com/c/acme/jobs/1', description: '', location: 'Jakarta' },  // Baris data uji dengan id job-a
      { id: 'job-b', title: 'Frontend', company: 'Beta', platform_source: 'kalibrr', external_url: 'https://www.kalibrr.com/c/beta/jobs/2', description: '', location: 'Jakarta' },  // Baris data uji dengan id job-b
    ],
    profiles: [{ id: USER_ID, full_name: 'Budi Santoso' }],
  })
  // Model yang berusaha mencentang semuanya tidak boleh berpengaruh pada persetujuan.
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: '{"actions":[{"controlId":"k1","value":true},{"controlId":"rg_1","value":"Saya setuju"}]}' }), () => NOW.getTime())
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, planner, now: () => NOW.getTime() })  // Aplikasi ekstensi uji
  const token = await issueToken(app)  // Token ekstensi
  const headers = { authorization: `Bearer ${token}` }  // Header otorisasi
  const answer = (approvalId: string, value: string, label = TERMS_LABEL) =>  // Pembantu: simpan jawaban persetujuan dari panel
    app.inject({ method: 'POST', url: '/api/extension/answers', headers, payload: { approvalId, answers: [{ key: 'x', label, value }] } as any })
  const planFor = async (approvalId: string, controls: unknown[]) => {  // Pembantu: minta rencana untuk satu persetujuan
    const res = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
      method: 'POST',
      url: '/api/extension/plan-form',
      headers,
      payload: { approvalId, pageUrl: 'https://www.kalibrr.com/c/acme/jobs/1/apply', controls } as any,
    })
    assert.equal(res.statusCode, 200, res.body)  // Cek: res.statusCode sama dengan 200
    return res.json() as { actions: Array<{ controlId: string; value: unknown; source: string }>; pendingQuestions: Array<{ label: string; reason?: string }> }
  }
  return { store, answer, planFor }
}

const termsBox = base({ controlId: 'k1', kind: 'checkbox', inputType: 'checkbox', label: TERMS_LABEL })  // Kotak syarat dan ketentuan uji

// Tes: jawaban Ya, saya setuju untuk persetujuan ini mencentang kotak syarat pada isi ulang
test('persetujuan panel: jawaban "Ya, saya setuju" untuk persetujuan ini mencentang kotak syarat saat isi ulang', async () => {
  const { answer, planFor, store } = await consentSetup()  // Siapkan
  const before = await planFor(APPROVAL_A, [termsBox])  // Rencana sebelum jawaban
  assert.deepEqual(before.actions, [])  // Cek: before.actions berisi sama persis dengan []
  assert.deepEqual(before.pendingQuestions.map((q) => [q.label, q.reason]), [[TERMS_LABEL, 'consent']])

  assert.equal((await answer(APPROVAL_A, 'Ya, saya setuju')).statusCode, 200)  // Cek: (await answer(APPROVAL_A, 'Ya, saya setuju')).statusCode sama dengan 200
  const after = await planFor(APPROVAL_A, [termsBox])  // Rencana sesudah jawaban
  assert.deepEqual(after.actions, [{ controlId: 'k1', kind: 'checkbox', value: true, source: 'saved' }])
  assert.deepEqual(after.pendingQuestions, [])  // Cek: after.pendingQuestions berisi sama persis dengan []
  // Tidak masuk bank umum: hanya baris terikat pada persetujuan ini.
  assert.deepEqual(store.tables.user_form_answers.map((r) => r.question_key), [consentAnswerKey(APPROVAL_A, 'saya setuju dengan syarat dan ketentuan')])
})

// Tes: label sama di lowongan lain (persetujuan lain) tetap pertanyaan
test('persetujuan panel: label yang sama di lowongan lain (persetujuan lain) tetap pertanyaan; tidak ada pemakaian ulang', async () => {
  const { answer, planFor } = await consentSetup()  // Siapkan
  await answer(APPROVAL_A, 'Yes')  // Jawab untuk persetujuan A
  assert.equal((await planFor(APPROVAL_A, [termsBox])).actions.length, 1)  // Cek: (await planFor(APPROVAL_A, [termsBox])).actions.length sama dengan 1
  const other = await planFor(APPROVAL_B, [termsBox])  // Rencana untuk persetujuan B
  assert.deepEqual(other.actions, [])  // Cek: other.actions berisi sama persis dengan []
  assert.deepEqual(other.pendingQuestions.map((q) => [q.label, q.reason]), [[TERMS_LABEL, 'consent']])
})

// Tes: jawaban menolak (Tidak setuju, No) tidak mencentang
test('persetujuan panel: jawaban menolak ("Tidak setuju", "No") tidak mencentang; baris bank umum lama tidak pernah mencentang', async () => {
  const { answer, planFor, store } = await consentSetup()  // Siapkan
  await answer(APPROVAL_A, 'Tidak setuju')  // Jawab Tidak setuju
  assert.deepEqual((await planFor(APPROVAL_A, [termsBox])).actions, [])  // Cek: (await planFor(APPROVAL_A, [termsBox])).actions berisi sama persis dengan []
  // Baris bank umum (mis. dari halaman Persetujuan web) dengan kunci biasa tidak dipakai untuk persetujuan.
  store.tables.user_form_answers.push({ user_id: USER_ID, question_key: 'saya setuju dengan syarat dan ketentuan', question_label: TERMS_LABEL, answer: 'Yes' })
  assert.deepEqual((await planFor(APPROVAL_A, [termsBox])).actions, [])  // Cek: (await planFor(APPROVAL_A, [termsBox])).actions berisi sama persis dengan []
})

// Tes: radio persetujuan satu pilihan memilih pilihannya; opt-in pemasaran tetap tidak dicentang
test('persetujuan panel: radio persetujuan satu pilihan memilih pilihannya; opt-in pemasaran tetap tidak pernah dicentang', async () => {
  const { answer, planFor, store } = await consentSetup()  // Siapkan
  const radio = base({ controlId: 'rg_1', kind: 'radio', inputType: 'radio', label: 'Saya setuju', groupLabel: 'Saya setuju', options: ['Saya setuju'] })  // Kontrol radio Saya setuju
  const promo = base({ controlId: 'm1', kind: 'checkbox', inputType: 'checkbox', label: 'Saya setuju menerima newsletter', required: false })  // Kontrol opt-in pemasaran
  await answer(APPROVAL_A, 'Ya, saya setuju', 'Saya setuju')  // Jawab radio
  await answer(APPROVAL_A, 'Yes', 'Saya setuju menerima newsletter')  // Jawab opt-in
  const res = await planFor(APPROVAL_A, [radio, promo])  // Rencana
  assert.deepEqual(res.actions, [{ controlId: 'rg_1', kind: 'radio', value: 'Saya setuju', source: 'saved' }])
  // Pemasaran tidak diikat per persetujuan dan tidak pernah dipakai untuk mencentang.
  assert.ok(store.tables.user_form_answers.some((r) => r.question_key === 'saya setuju menerima newsletter'))
})

// Tes: planner tanpa approvalId tidak pernah mencentang; isAffirmativeConsent menolak jawaban negatif
test('persetujuan panel: perencana tanpa approvalId tidak pernah mencentang, dan isAffirmativeConsent menolak penyangkalan', async () => {
  const { answer, store } = await consentSetup()  // Siapkan
  await answer(APPROVAL_A, 'Yes')  // Jawab Yes
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: '{"actions":[]}' }), () => NOW.getTime())  // Planner dengan model palsu
  const res = await planner.planForm({ db: store.db, userId: USER_ID, jobId: 'job-a', pageUrl: 'https://www.kalibrr.com/c/acme/jobs/1/apply', rawControls: [termsBox] })  // Rencana tanpa approvalId
  assert.deepEqual(res.actions, [])  // Cek: res.actions berisi sama persis dengan []
  for (const yes of ['Yes', 'Ya', 'Ya, saya setuju', 'Saya setuju', 'I agree', 'Yes, I agree', 'iya']) assert.equal(isAffirmativeConsent(yes), true, yes)  // Ulangi untuk setiap data: cek: isAffirmativeConsent(yes) sama dengan true
  for (const no of ['No', 'Tidak', 'Tidak setuju', 'Saya tidak setuju', 'I do not agree', 'Belum', '', 'mungkin']) assert.equal(isAffirmativeConsent(no), false, no)  // Ulangi untuk setiap data: cek: isAffirmativeConsent(no) sama dengan false
})
