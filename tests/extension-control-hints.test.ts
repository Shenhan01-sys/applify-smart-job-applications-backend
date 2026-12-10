// Tes unit dan integrasi untuk pengenal kontrol formulir di services/extension-planner (isCountryCodeSelect, indonesiaDialOption, isFileLikeSelect) dan perilaku ExtensionPlanner terhadapnya.
// Aturan: dropdown kode negara telepon diisi Indonesia (+62) tanpa bertanya, dropdown unggah berkas menjadi pertanyaan jenis file, dan dropdown biasa tetap menjadi pertanyaan select. Model AI dipalsukan dengan fungsi yang mencatat prompt. Padanan Laravel: unit test dengan data provider. Jalankan: npx tsx --test tests/extension-control-hints.test.ts
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { ExtensionPlanner, invalidatePlannerContextCache } from '../services/extension-planner.js'  // Impor ExtensionPlanner, invalidatePlannerContextCache dari ../services/extension-planner.js
import { indonesiaDialOption, isCountryCodeSelect, isFileLikeSelect } from '../services/extension-control-hints.js'  // Impor indonesiaDialOption, isCountryCodeSelect, isFileLikeSelect dari ../services/extension-control-hints.js
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor makeExtensionTestDb, USER_ID dari ./extension-test-db.js

// Uji live Dealls 26 November 2026: kartu Persetujuan menanyakan "IDN (opsional)" (pemilih kode negara telepon) dan
// "File PDF (opsional)" (kontrol unggah berkas) sebagai dropdown "Pilih jawaban".

const DIAL_OPTIONS = ['Singapura (+65)', 'Indonesia (+62)', 'Malaysia (+60)', 'Amerika Serikat (+1)']  // Daftar pilihan kode telepon uji
const base = { groupLabel: '', name: '', placeholder: '', currentValue: '' }  // Properti dasar kontrol

// Tes: isCountryCodeSelect mengenali label IDN atau +62, label kode negara, atau pilihan berisi kode telepon
test('isCountryCodeSelect: label IDN atau +62, label kode negara, atau pilihan berisi kode telepon', () => {
  assert.equal(isCountryCodeSelect({ ...base, kind: 'select', label: 'IDN', options: DIAL_OPTIONS }), true)
  assert.equal(isCountryCodeSelect({ ...base, kind: 'select', label: 'IDN', options: [] }), true)
  assert.equal(isCountryCodeSelect({ ...base, kind: 'select', label: '+62', options: [] }), true)
  assert.equal(isCountryCodeSelect({ ...base, kind: 'select', label: 'Kode negara', options: [] }), true)
  assert.equal(isCountryCodeSelect({ ...base, kind: 'select', label: 'Negara', options: DIAL_OPTIONS }), true)
  assert.equal(isCountryCodeSelect({ ...base, kind: 'select', label: 'SGP', options: DIAL_OPTIONS }), true)
})

// Tes: pilihan biasa dan kolom teks bukan kode negara
test('isCountryCodeSelect: pilihan biasa dan kolom teks bukan kode negara', () => {
  assert.equal(isCountryCodeSelect({ ...base, kind: 'select', label: 'Pendidikan terakhir', options: ['S1', 'S2', 'SMA'] }), false)
  assert.equal(isCountryCodeSelect({ ...base, kind: 'select', label: 'Pengalaman', options: ['1-3 tahun', '3-5 tahun', '5+ tahun'] }), false)
  assert.equal(isCountryCodeSelect({ ...base, kind: 'select', label: 'KTP', options: [] }), false)
  assert.equal(isCountryCodeSelect({ ...base, kind: 'text', label: 'IDN', options: [] }), false)
})

// Tes: indonesiaDialOption memilih Indonesia (+62) dari berbagai bentuk daftar
test('indonesiaDialOption: memilih Indonesia (+62) dari berbagai bentuk daftar', () => {
  assert.equal(indonesiaDialOption(DIAL_OPTIONS), 'Indonesia (+62)')  // Cek: indonesiaDialOption(DIAL_OPTIONS) sama dengan 'Indonesia (+62)'
  assert.equal(indonesiaDialOption(['+1', '+62', '+65']), '+62')  // Cek: indonesiaDialOption(['+1', '+62', '+65']) sama dengan '+62'
  assert.equal(indonesiaDialOption(['SGP', 'IDN', 'MYS']), 'IDN')  // Cek: indonesiaDialOption(['SGP', 'IDN', 'MYS']) sama dengan 'IDN'
  assert.equal(indonesiaDialOption(['Malaysia', 'Indonesia']), 'Indonesia')  // Cek: indonesiaDialOption(['Malaysia', 'Indonesia']) sama dengan 'Indonesia'
  assert.equal(indonesiaDialOption(['+620', '+65']), null)  // Cek: indonesiaDialOption(['+620', '+65']) sama dengan null
  assert.equal(indonesiaDialOption([]), null)  // Cek: indonesiaDialOption([]) sama dengan null
})

// Tes: dropdown unggah berkas dikenali, pilihan jawaban nyata tidak
test('isFileLikeSelect: dropdown unggah berkas dikenali, pilihan jawaban nyata tidak', () => {
  assert.equal(isFileLikeSelect({ ...base, kind: 'select', label: 'File PDF', options: ['File PDF'] }), true)
  assert.equal(isFileLikeSelect({ ...base, kind: 'select', label: 'Unggah CV', options: [] }), true)
  assert.equal(isFileLikeSelect({ ...base, kind: 'select', label: 'Lampiran', options: ['Pilih berkas'] }), true)
  assert.equal(isFileLikeSelect({ ...base, kind: 'select', label: 'Dokumen identitas', options: ['KTP', 'Paspor'] }), false)
  assert.equal(isFileLikeSelect({ ...base, kind: 'select', label: 'Pendidikan terakhir', options: [] }), false)
  assert.equal(isFileLikeSelect({ ...base, kind: 'text', label: 'Unggah CV', options: [] }), false)
})

// Menyiapkan database untuk satu lowongan
function seed(jobId: string) {
  return {
    jobs: [{ id: jobId, title: 'Junior Accountant', company: 'Acme', description: '', location: 'Jakarta' }],
    profiles: [{ id: USER_ID, full_name: 'Budi Santoso', skills: [] }],
    work_experiences: [],
    user_form_answers: [],
  }
}

// Pembantu: jalankan planner dan catat prompt yang dikirim ke AI
async function plan(jobId: string, rawControls: any[], opts: { retryHints?: any[] } = {}) {
  invalidatePlannerContextCache()
  const aiSeen: string[] = []  // Prompt yang dilihat AI
  const planner = new ExtensionPlanner(async (req: any) => {  // Planner dengan model palsu
    aiSeen.push(...(String(req.user ?? JSON.stringify(req)).match(/"controlId":"[^"]+"/g) ?? []))
    return { model: 'm', text: '{"actions":[]}' }
  })
  const res = await planner.planForm({  // Minta rencana pengisian
    db: makeExtensionTestDb(seed(jobId)).db,
    userId: USER_ID,
    jobId,
    pageUrl: 'https://dealls.com/jobs/1/apply',
    rawControls,
    ...(opts.retryHints ? { retryHints: opts.retryHints } : {}),
  })
  return { res, aiSeen }
}

// Tes: pemilih kode negara bukan Indonesia diisi Indonesia (+62), tidak ditanyakan, dan tidak dikirim ke AI
test('planner: pemilih kode negara bukan Indonesia diisi Indonesia (+62), tidak ditanyakan, dan tidak dikirim ke AI', async () => {
  const { res, aiSeen } = await plan('job-cc', [  // Jalankan
    { controlId: 'cc', kind: 'select', label: 'SGP', required: false, options: DIAL_OPTIONS },  // Kontrol uji cc: jenis select, label SGP
    { controlId: 'phone', kind: 'text', label: 'Nomor telepon', inputType: 'tel', required: true },  // Kontrol uji phone: jenis text, label Nomor telepon
  ])
  const cc = res.actions.find((a: any) => a.controlId === 'cc')  // Aksi untuk kontrol kode negara
  assert.deepEqual(cc, { controlId: 'cc', kind: 'select', value: 'Indonesia (+62)', source: 'fact' })
  assert.ok(!res.pendingQuestions.some((q: any) => q.label.includes('SGP')), JSON.stringify(res.pendingQuestions))  // Cek: res.pendingQuestions.some((q: any) => q.label.includes('SGP')) bernilai salah
  assert.ok(!aiSeen.includes('"controlId":"cc"'), 'kode negara tidak dikirim ke AI')  // Cek: aiSeen.includes('"controlId":"cc"') bernilai salah (kode negara tidak dikirim ke AI)
})

// Tes: pemilih yang sudah menampilkan IDN dibiarkan dan tidak ditanyakan
test('planner: pemilih yang sudah menampilkan IDN (kasus Dealls) dibiarkan dan tidak ditanyakan', async () => {
  const { res } = await plan('job-idn', [{ controlId: 'cc', kind: 'select', label: 'IDN', required: false, options: DIAL_OPTIONS }])  // Jalankan
  assert.ok(!res.actions.some((a: any) => a.controlId === 'cc'))  // Cek: res.actions.some((a: any) => a.controlId === 'cc') bernilai salah
  assert.equal(res.pendingQuestions.length, 0, JSON.stringify(res.pendingQuestions))  // Cek: res.pendingQuestions.length sama dengan 0
})

// Tes: pemilih kode negara yang sudah Indonesia dibiarkan; yang tanpa pilihan terbaca dilewati
test('planner: pemilih kode negara yang sudah Indonesia dibiarkan, dan yang tanpa pilihan terbaca tidak ditanyakan', async () => {
  const already = await plan('job-cc2', [  // Pemilih sudah Indonesia
    { controlId: 'cc', kind: 'select', label: 'Kode negara', currentValue: 'Indonesia (+62)', required: false, options: DIAL_OPTIONS },  // Kontrol uji cc: jenis select, label Kode negara
  ])
  assert.ok(!already.res.actions.some((a: any) => a.controlId === 'cc'))  // Cek: already.res.actions.some((a: any) => a.controlId === 'cc') bernilai salah
  assert.equal(already.res.pendingQuestions.length, 0)  // Cek: already.res.pendingQuestions.length sama dengan 0

  const unknown = await plan('job-cc3', [{ controlId: 'cc', kind: 'select', label: 'IDN', required: true, options: [] }])  // Pemilih tanpa pilihan terbaca
  assert.ok(!unknown.res.actions.some((a: any) => a.controlId === 'cc'))  // Cek: unknown.res.actions.some((a: any) => a.controlId === 'cc') bernilai salah
  assert.equal(unknown.res.pendingQuestions.length, 0, JSON.stringify(unknown.res.pendingQuestions))  // Cek: unknown.res.pendingQuestions.length sama dengan 0
})

// Tes: dropdown unggah berkas menjadi pertanyaan jenis file tanpa pilihan, bukan select
test('planner: dropdown unggah berkas menjadi pertanyaan jenis file tanpa pilihan, bukan select', async () => {
  const { res, aiSeen } = await plan('job-file', [  // Jalankan
    { controlId: 'f1', kind: 'select', label: 'File PDF', required: false, options: ['File PDF'] },  // Kontrol uji f1: jenis select, label File PDF
    { controlId: 'name', kind: 'text', label: 'Nama lengkap', required: true },
  ])
  const q = res.pendingQuestions.find((x: any) => x.label === 'File PDF')  // Pertanyaan File PDF
  assert.ok(q, JSON.stringify(res.pendingQuestions))  // Cek: q bernilai benar
  assert.equal(q.kind, 'file')  // Cek: q.kind sama dengan 'file'
  assert.equal(q.required, false)  // Cek: q.required sama dengan false
  assert.equal('options' in q, false)  // Cek: 'options' in q sama dengan false
  assert.ok(!res.actions.some((a: any) => a.controlId === 'f1'))  // Cek: res.actions.some((a: any) => a.controlId === 'f1') bernilai salah
  assert.ok(!aiSeen.includes('"controlId":"f1"'), 'dropdown berkas tidak dikirim ke AI')  // Cek: aiSeen.includes('"controlId":"f1"') bernilai salah (dropdown berkas tidak dikirim ke AI)
})

// Tes: dropdown biasa berpilihan nyata tetap menjadi pertanyaan select
test('planner: dropdown biasa berpilihan nyata tetap menjadi pertanyaan select', async () => {
  const { res } = await plan('job-sel', [  // Jalankan
    { controlId: 'edu', kind: 'select', label: 'Pendidikan terakhir', required: true, options: ['SMA', 'S1', 'S2'] },
  ])
  const q = res.pendingQuestions.find((x: any) => x.label === 'Pendidikan terakhir')  // Pertanyaan pendidikan terakhir
  assert.equal(q?.kind, 'select')  // Cek: q?.kind sama dengan 'select'
  assert.deepEqual(q?.options, ['SMA', 'S1', 'S2'])  // Cek: q?.options berisi sama persis dengan ['SMA', 'S1', 'S2']
})
