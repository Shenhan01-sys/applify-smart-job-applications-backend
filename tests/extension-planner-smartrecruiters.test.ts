// Berkas tes ini menguji: services/extension-planner.js, services/extension-control-hints.js, services/extension-file-targets.js. Isinya 9 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: database Supabase dipalsukan di memori; model AI dipalsukan (stub).
// Jalankan: npx tsx --test tests/extension-planner-smartrecruiters.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { ExtensionPlanner, invalidatePlannerContextCache, sanitizeExtensionControls } from '../services/extension-planner.js'  // Impor ExtensionPlanner, invalidatePlannerContextCache, sanitize... dari ../services/extension-planner.js
import { isCountryCodeSelect } from '../services/extension-control-hints.js'  // Impor isCountryCodeSelect dari ../services/extension-control-hints.js
import { planFileTargets } from '../services/extension-file-targets.js'  // Impor planFileTargets dari ../services/extension-file-targets.js
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor makeExtensionTestDb, USER_ID dari ./extension-test-db.js

// Uji isi nyata SmartRecruiters "Easy Apply" (oneclick-ui, 27 November 2026, Pusat Inovasi Global). Kontrol di bawah meniru
// bacaan ekstensi dari halaman itu (komponen web `spl-*` dalam shadow root): kolom terkunci pada hasil nyata, yaitu
// Institution (input combobox pencarian), pemilih kode negara telepon (tombol combobox yang daftarnya dimuat malas,
// labelnya "Afghanistan +93"), dan kotak persetujuan pemrosesan data pribadi (label tepat 300 huruf pertama).

const LINKEDIN = 'https://www.linkedin.com/in/hans-gunawan01/'  // Konstanta data uji LINKEDIN

/** Satu baris pendidikan di tabel produksi: end_year kosong, gelar "B.Sc.". */
const UKDW = [{ institution: 'Universitas Kristen Duta Wacana (UKDW)', degree: 'B.Sc.', start_year: 2023, end_year: null, is_current: false }]

const CONSENT_LABEL =
  'Please be informed that your application to this job offer will trigger some processing of your personal data by the recruiting company, the data controller. SmartRecruiters, the data processor, has no control over such personal data processing. For more information on these personal data processing, please refer to the recruiting company’s privacy notice.'.slice(
    0,
    300
  )

async function plan(opts: { jobId: string; controls: any[]; education?: any[]; ai?: unknown; profile?: Record<string, unknown>; isRetry?: boolean }) {  // Pembantu tes: fungsi plan
  invalidatePlannerContextCache()
  let prompt = ''  // Variabel penampung prompt
  const planner = new ExtensionPlanner(async (req: any) => {  // Planner dengan pemanggil model AI palsu (stub)
    prompt = JSON.stringify(req)
    return { model: 'm', text: JSON.stringify(opts.ai ?? { actions: [] }) }
  })
  const res = await planner.planForm({  // Minta rencana pengisian formulir
    db: makeExtensionTestDb({
      jobs: [{ id: opts.jobId, title: 'Python Developer - Full Stack', company: 'Pusat Inovasi Global', description: '', location: 'Kochi' }],  // Field jobs pada data uji
      profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', skills: [], linkedin_url: LINKEDIN, ...(opts.profile ?? {}) }],  // Field profiles pada data uji
      education: (opts.education ?? UKDW).map((e) => ({ user_id: USER_ID, ...e })),  // Field education pada data uji
    }).db,
    userId: USER_ID,  // Field userId pada data uji
    jobId: opts.jobId,  // Field jobId pada data uji
    pageUrl: 'https://jobs.smartrecruiters.com/oneclick-ui/company/PusatInovasiGlobal/publication/f15adfc7',  // Field pageUrl pada data uji
    rawControls: opts.controls,  // Field rawControls pada data uji
  })
  const byId = Object.fromEntries(res.actions.map((a: any) => [a.controlId, a]))
  const asked = res.pendingQuestions.map((q: any) => q.label)  // Panggil res.pendingQuestions.map
  return { res, byId, asked, prompt }
}

/** Input combobox pencarian SmartRecruiters (`input[role=combobox]`, daftar saran dimuat dari server). */
const searchBox = (controlId: string, label: string, extra: Record<string, unknown> = {}) => ({
  controlId,
  kind: 'select',  // Field kind pada data uji
  label,
  required: true,  // Field required pada data uji
  searchable: true,  // Field searchable pada data uji
  options: [],  // Field options pada data uji
  inputType: 'text',  // Field inputType pada data uji
  role: 'combobox',  // Field role pada data uji
  ...extra,
})

// Skenario uji: Institution (input combobox pencarian) diisi dari tabel education walau end_year kosong dan gelar "B.Sc."
test('Institution (input combobox pencarian) diisi dari tabel education walau end_year kosong dan gelar "B.Sc."', async () => {
  const { res, byId, asked } = await plan({  // Jalankan planner dengan kontrol formulir uji
    jobId: 'job-sr-inst',  // Field jobId pada data uji
    controls: [
      searchBox('applify_c_18', 'Institution*'),
      { controlId: 'applify_c_19', kind: 'text', label: 'Major', required: false },  // Kontrol uji applify_c_19: jenis text, label Major
      { controlId: 'applify_c_21', kind: 'select', label: 'School location', required: false, searchable: true, options: [] },  // Kontrol uji applify_c_21: jenis select, label School location
    ],
  })
  assert.deepEqual(byId.applify_c_18, {
    controlId: 'applify_c_18',  // Field controlId pada data uji
    kind: 'select',  // Field kind pada data uji
    value: 'Universitas Kristen Duta Wacana (UKDW)',  // Field value pada data uji
    source: 'fact',  // Field source pada data uji
    typeToSearch: true,  // Field typeToSearch pada data uji
  })
  assert.ok(!asked.includes('Institution*'), JSON.stringify(asked))  // Cek: asked.includes('Institution*') bernilai salah
  assert.ok(!res.actions.some((a: any) => String(a.value).includes('linkedin')), JSON.stringify(res.actions))  // Cek: res.actions.some((a: any) => String(a.value).includes('linkedin')) bernilai salah
})

// Skenario uji: Institution tidak pernah menerima URL walau model menjawab {{linkedin_url}} untuk kolom combobox itu
test('Institution tidak pernah menerima URL walau model menjawab {{linkedin_url}} untuk kolom combobox itu', async () => {
  const { byId } = await plan({  // Jalankan planner dengan kontrol formulir uji
    jobId: 'job-sr-inst-ai',  // Field jobId pada data uji
    controls: [searchBox('applify_c_18', 'Institution*'), { controlId: 'applify_c_22', kind: 'text', label: 'LinkedIn', required: false }],  // Field controls pada data uji
    ai: { actions: [{ controlId: 'applify_c_18', value: '{{linkedin_url}}' }, { controlId: 'applify_c_22', value: '{{linkedin_url}}' }] },
  })
  assert.equal(byId.applify_c_18.value, 'Universitas Kristen Duta Wacana (UKDW)')  // Cek: byId.applify_c_18.value sama dengan 'Universitas Kristen Duta Wacana (UKDW)'
  assert.equal(byId.applify_c_22.value, LINKEDIN)  // Cek: byId.applify_c_22.value sama dengan LINKEDIN
})

// Skenario uji: id kontrol kembar dari halaman (sisa tanda lama): yang pertama menurut urutan halaman dipakai, URL tidak masuk Institution
test('id kontrol kembar dari halaman (sisa tanda lama): yang pertama menurut urutan halaman dipakai, URL tidak masuk Institution', async () => {
  // Bentuk payload sebelum id dibuat unik (shadow root): Institution dan LinkedIn sama-sama `applify_c_10`. Ekstensi mengisi
  // elemen pertama menurut urutan dokumen, jadi perencana harus memakai kontrol pertama pula dan tidak mengirim URL ke sana.
  const controls = sanitizeExtensionControls([
    searchBox('applify_c_10', 'Institution*'),
    { controlId: 'applify_c_10', kind: 'text', label: 'LinkedIn', required: false },  // Kontrol uji applify_c_10: jenis text, label LinkedIn
  ])
  assert.deepEqual(controls.map((c) => c.label), ['Institution*'])  // Cek: controls.map((c) => c.label) berisi sama persis dengan ['Institution*']
  const { byId } = await plan({  // Jalankan planner dengan kontrol formulir uji
    jobId: 'job-sr-dup',
    controls: [
      searchBox('applify_c_10', 'Institution*'),
      { controlId: 'applify_c_10', kind: 'text', label: 'LinkedIn', required: false },  // Kontrol uji applify_c_10: jenis text, label LinkedIn
    ],
  })
  assert.equal(byId.applify_c_10.value, 'Universitas Kristen Duta Wacana (UKDW)')  // Cek: byId.applify_c_10.value sama dengan 'Universitas Kristen Duta Wacana (UKDW)'
})

// Skenario uji: pemilih kode negara "Afghanistan +93" tanpa daftar pilihan (dimuat malas) diisi Indonesia dan tidak ditanyakan
test('pemilih kode negara "Afghanistan +93" tanpa daftar pilihan (dimuat malas) diisi Indonesia dan tidak ditanyakan', async () => {
  const { res, byId, asked } = await plan({  // Jalankan planner dengan kontrol formulir uji
    jobId: 'job-sr-cc',
    controls: [
      searchBox('applify_c_7', 'Afghanistan +93', { required: false }),
      { controlId: 'applify_c_9', kind: 'text', label: 'Phone number', placeholder: '812 345 678', inputType: 'tel', required: true },  // Kontrol uji applify_c_9: jenis text, label Phone number
    ],
    profile: { phone: '+6289673280495' },
  })
  assert.deepEqual(byId.applify_c_7, { controlId: 'applify_c_7', kind: 'select', value: 'Indonesia', source: 'fact', typeToSearch: true })
  assert.ok(!asked.some((l: string) => /afghanistan/i.test(l)), JSON.stringify(asked))  // Cek: asked.some((l: string) => /afghanistan/i.test(l)) bernilai salah
  assert.ok(!res.pendingQuestions.some((q: any) => q.key === 'afghanistan 93'))  // Cek: res.pendingQuestions.some((q: any) => q.key === 'afghanistan 93') bernilai salah
})

// Skenario uji: pemilih kode negara dengan label "Country code" atau pilihan terbaca: Indonesia (+62) dipilih langsung dari daftar
test('pemilih kode negara dengan label "Country code" atau pilihan terbaca: Indonesia (+62) dipilih langsung dari daftar', async () => {
  const bare = await plan({ jobId: 'job-sr-cc2', controls: [searchBox('cc', 'Country code', { required: false })] })  // Jalankan planner dengan kontrol formulir uji
  assert.equal(bare.byId.cc.value, 'Indonesia')  // Cek: bare.byId.cc.value sama dengan 'Indonesia'

  const withOptions = await plan({  // Jalankan planner dengan kontrol formulir uji
    jobId: 'job-sr-cc3',
    controls: [
      {
        controlId: 'cc',
        kind: 'select',
        label: 'Afghanistan +93',
        required: false,
        options: ['Afghanistan +93', 'Åland Islands +358', 'Indonesia +62', 'Singapore +65'],
      },
    ],
  })
  assert.equal(withOptions.byId.cc.value, 'Indonesia +62')  // Cek: withOptions.byId.cc.value sama dengan 'Indonesia +62'

  // Sudah Indonesia: dibiarkan, tidak ditanyakan.
  const already = await plan({ jobId: 'job-sr-cc4', controls: [searchBox('cc', 'Indonesia +62', { required: false })] })
  assert.ok(!('cc' in already.byId))  // Cek: 'cc' in already.byId bernilai salah
  assert.deepEqual(already.asked, [])  // Cek: already.asked berisi sama persis dengan []
})

// Skenario uji: isCountryCodeSelect: "nama negara +kode" dikenali; label biasa dan non-select tidak
test('isCountryCodeSelect: "nama negara +kode" dikenali; label biasa dan non-select tidak', () => {
  const base = { kind: 'select' as const, groupLabel: '', name: '', placeholder: '', options: [] as string[], currentValue: '' }
  for (const label of ['Afghanistan +93', 'Åland Islands +358', 'Indonesia (+62)', 'United States +1', "Côte d'Ivoire +225"]) {  // Ulangi untuk tiap data uji
    assert.equal(isCountryCodeSelect({ ...base, label }), true, label)  // Cek: isCountryCodeSelect({ ...base, label }) sama dengan true
  }
  for (const label of ['City', 'Years of experience', 'Expected salary 5000', 'Do you need +1 sponsorship for 2 years', 'Institution*', '']) {  // Ulangi untuk tiap data uji
    assert.equal(isCountryCodeSelect({ ...base, label }), false, label)  // Cek: isCountryCodeSelect({ ...base, label }) sama dengan false
  }
  assert.equal(isCountryCodeSelect({ ...base, kind: 'text' as any, label: 'Afghanistan +93' }), false)  // Cek: isCountryCodeSelect({ ...base, kind: 'text', label: 'Afghanistan +93' }) sama dengan false
  assert.equal(isCountryCodeSelect({ ...base, label: 'Country', currentValue: 'Afghanistan +93' }), true, 'nilai terpilih ikut dibaca')  // Cek: nilai terpilih ikut dibaca
})

// Skenario uji: kotak persetujuan pemrosesan data pribadi (label 300 huruf pertama, tanpa kata "privacy") dikenali sebagai persetujuan dan dicentang otomatis (), bukan oleh model
test('kotak persetujuan pemrosesan data pribadi (label 300 huruf pertama, tanpa kata "privacy") dikenali sebagai persetujuan dan dicentang otomatis (REQ-065), bukan oleh model', async () => {
  assert.ok(!/privacy/i.test(CONSENT_LABEL), 'label terpotong sebelum kata privacy: pengenalan harus bertumpu pada "personal data"')  // Cek: /privacy/i.test(CONSENT_LABEL) bernilai salah
  const controls = [{ controlId: 'applify_c_16', kind: 'checkbox', label: CONSENT_LABEL, required: true, inputType: 'checkbox' }]
  // Model diam: hanya aturan REQ-065 yang mencentang. Sebelum REQ-065 kotak ini menjadi pertanyaan `consent`.
  const { res, byId } = await plan({ jobId: 'job-sr-consent', controls, ai: { actions: [] } })
  assert.equal(byId.applify_c_16?.value, true, JSON.stringify(res.actions))  // Cek: byId.applify_c_16?.value sama dengan true
  assert.equal(byId.applify_c_16?.source, 'fact')  // Cek: byId.applify_c_16?.source sama dengan 'fact'
  assert.equal(byId.applify_c_16?.autoConsent, 'data_processing')  // Cek: byId.applify_c_16?.autoConsent sama dengan 'data_processing'
  assert.equal(res.pendingQuestions.length, 0, JSON.stringify(res.pendingQuestions))  // Cek: res.pendingQuestions.length sama dengan 0
  assert.match(res.autoConsents?.[0]?.label ?? '', /^Please be informed/)  // Cek: res.autoConsents?.[0]?.label ?? '' cocok dengan pola /^Please be informed/
})

// Skenario uji: berkas: dua dropzone yang sama-sama berlabel "Choose a file or drop it here" menghasilkan satu target CV (yang pertama)
test('berkas: dua dropzone yang sama-sama berlabel "Choose a file or drop it here" menghasilkan satu target CV (yang pertama)', () => {
  const file = (controlId: string, elementId: string) => ({  // Pembantu tes: fungsi file
    controlId,
    kind: 'file' as const,
    label: 'Choose a file or drop it here',
    groupLabel: '',
    name: '',
    placeholder: '',
    elementId,
  })
  const targets = planFileTargets([file('applify_c_0', 'spl-dropzone-file-input-2'), file('applify_c_14', 'spl-dropzone-file-input-1')])  // Panggil planFileTargets
  assert.deepEqual(targets, [{ controlId: 'applify_c_0', kind: 'resume' }])  // Cek: targets berisi sama persis dengan [{ controlId: 'applify_c_0', kind: 'resume' }]
})

// UAT-026 (3 Des 2026, Grab Intern [GIP] - Tech Engineering): label yang kini dibaca ekstensi dari DOM asli
// (extension tests/fixtures/smartrecruiters-grab-oneclick.flat.html). Dropzone "apply with resume" di atas tetap
// berlabel ajakan, dropzone wajib berlabel judul bagian "Resume". CV harus masuk ke kolom Resume, bukan ke dropzone atas.
test('UAT-026 berkas: dropzone berlabel "Resume" dipilih sebagai target CV, bukan dropzone "apply with resume" di atas', () => {
  const file = (controlId: string, elementId: string, label: string) => ({  // Pembantu tes: fungsi file
    controlId,
    kind: 'file' as const,
    label,
    groupLabel: '',
    name: '',
    placeholder: '',
    elementId,
  })
  const targets = planFileTargets([  // Panggil planFileTargets
    file('applify_c_0', 'spl-dropzone-file-input-2', 'Choose a file or drop it here Choose a file'),
    file('applify_c_1', 'spl-dropzone-file-input-1', 'Resume'),
  ])
  assert.deepEqual(targets, [{ controlId: 'applify_c_1', kind: 'resume' }])  // Cek: targets berisi sama persis dengan [{ controlId: 'applify_c_1', kind: 'resume' }]
})

