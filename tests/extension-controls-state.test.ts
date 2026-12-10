// Tes unit dan integrasi untuk sanitizeExtensionControls dan ExtensionPlanner: keadaan kontrol formulir (role, disabled, readOnly, checked, expanded) yang dikirim ekstensi disaring dengan daftar tertutup sebelum dipakai.
// Aturan: role hanya dari daftar EXT_ROLES, bendera hanya boolean persis, kata sandi dibuang, maksimum 300 kontrol, dan kontrol tanpa keadaan tidak mendapat kunci baru. Model AI dipalsukan dengan fungsi yang membalas JSON tetap. Padanan Laravel: validasi FormRequest. Jalankan: npx tsx --test tests/extension-controls-state.test.ts
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { EXT_ROLES, ExtensionPlanner, sanitizeExtensionControls } from '../services/extension-planner.js'  // Impor EXT_ROLES, ExtensionPlanner, sanitizeExtensionControls dari ../services/extension-planner.js
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor makeExtensionTestDb, USER_ID dari ./extension-test-db.js

const NOW = new Date('2026-11-24T05:00:00Z')  // Waktu acuan tetap

const base = (over: Record<string, unknown> = {}) => ({  // Pembuat kontrol dasar; over menimpa field
  controlId: 'c1',  // Field controlId pada data uji
  kind: 'checkbox',  // Field kind pada data uji
  label: 'Saya setuju',  // Field label pada data uji
  groupLabel: '',  // Field groupLabel pada data uji
  name: '',  // Field name pada data uji
  placeholder: '',  // Field placeholder pada data uji
  inputType: 'checkbox',  // Field inputType pada data uji
  required: true,  // Field required pada data uji
  options: [],  // Field options pada data uji
  currentValue: '',  // Field currentValue pada data uji
  ...over,
})

// -------------------------------------------------------------------------------------------------------------
// Keadaan kontrol (Paket B): role, disabled, readOnly, checked, expanded
// -------------------------------------------------------------------------------------------------------------

// Tes: role dari daftar tertutup dan bendera boolean diteruskan persis
test('sanitizer: role dari daftar tertutup dan bendera boolean persis diteruskan', () => {
  const [c] = sanitizeExtensionControls([base({ role: 'switch', disabled: true, readOnly: false, checked: true })])  // Saring satu kontrol switch
  assert.equal(c.role, 'switch')  // Cek: c.role sama dengan 'switch'
  assert.equal(c.disabled, true)  // Cek: c.disabled sama dengan true
  assert.equal(c.readOnly, false)  // Cek: c.readOnly sama dengan false
  assert.equal(c.checked, true)  // Cek: c.checked sama dengan true
  assert.ok(!('expanded' in c))  // Cek: 'expanded' in c bernilai salah

  const [combo] = sanitizeExtensionControls([base({ controlId: 'c2', kind: 'select', role: 'combobox', expanded: true })])  // Kontrol combobox
  assert.equal(combo.role, 'combobox')  // Cek: combo.role sama dengan 'combobox'
  assert.equal(combo.expanded, true)  // Cek: combo.expanded sama dengan true
})

// Tes: role dinormalkan ke huruf kecil; semua peran yang diizinkan diterima
test('sanitizer: role dinormalkan huruf kecil; semua peran yang diizinkan diterima', () => {
  const [c] = sanitizeExtensionControls([base({ role: '  Checkbox ' })])  // Role dengan spasi dan huruf besar
  assert.equal(c.role, 'checkbox')  // Cek: c.role sama dengan 'checkbox'
  for (const role of EXT_ROLES) {  // Untuk tiap peran yang diizinkan
    const [x] = sanitizeExtensionControls([base({ role })])  // Saring
    assert.equal(x.role, role)  // Cek: x.role sama dengan role
  }
})

// Tes: role asing, bersuntikan, terlalu panjang, atau bukan string dibuang; kontrolnya tetap ada
test('sanitizer: role asing, bersuntikan, terlalu panjang, atau bukan string dibuang; kontrolnya tetap diterima', () => {
  for (const role of ['evil', 'checkbox<script>', 'check box', 'x'.repeat(500), '', 5, null, { a: 1 }, ['checkbox']]) {  // Untuk tiap role tidak sah
    const out = sanitizeExtensionControls([base({ role })])  // Saring
    assert.equal(out.length, 1)  // Cek: out.length sama dengan 1
    assert.ok(!('role' in out[0]), `role ${JSON.stringify(role)} harus dibuang`)  // Cek: 'role' in out[0] bernilai salah
  }
})

// Tes: bendera hanya diterima bila boolean persis; string true, angka 1, null, dan objek dibuang
test('sanitizer: bendera hanya diterima bila boolean persis ("true", 1, null, objek dibuang)', () => {
  const [c] = sanitizeExtensionControls([base({ disabled: 'true', readOnly: 1, checked: null, expanded: {} })])  // Saring
  for (const key of ['disabled', 'readOnly', 'checked', 'expanded']) assert.ok(!(key in c), `${key} harus dibuang`)  // Ulangi untuk setiap data: cek: key in c bernilai salah
})

// Tes: checked hanya untuk checkbox dan radio; expanded hanya untuk select, text, dan sejenisnya
test('sanitizer: checked hanya untuk checkbox dan radio, expanded hanya untuk select, text, dan textarea', () => {
  const [text] = sanitizeExtensionControls([base({ kind: 'text', inputType: 'text', checked: true, expanded: true })])  // Kontrol teks
  assert.ok(!('checked' in text))  // Cek: 'checked' in text bernilai salah
  assert.equal(text.expanded, true)  // Cek: text.expanded sama dengan true
  const [chk] = sanitizeExtensionControls([base({ kind: 'checkbox', checked: false, expanded: true })])  // Kontrol checkbox
  assert.equal(chk.checked, false)  // Cek: chk.checked sama dengan false
  assert.ok(!('expanded' in chk))  // Cek: 'expanded' in chk bernilai salah
  const [radio] = sanitizeExtensionControls([base({ kind: 'radio', checked: true })])  // Kontrol radio
  assert.equal(radio.checked, true)  // Cek: radio.checked sama dengan true
  const [file] = sanitizeExtensionControls([base({ kind: 'file', checked: true, expanded: true, disabled: true })])  // Kontrol file
  assert.ok(!('checked' in file) && !('expanded' in file))  // Cek: 'checked' in file) && !('expanded' in file bernilai salah
  assert.equal(file.disabled, true)  // Cek: file.disabled sama dengan true
})

// Tes: kontrol tanpa keadaan tidak mendapat kunci baru (bentuk lama tidak berubah)
test('sanitizer: kontrol tanpa keadaan tidak mendapat kunci baru (bentuk lama tidak berubah)', () => {
  const [c] = sanitizeExtensionControls([base()])  // Saring
  assert.deepEqual(Object.keys(c).sort(), [
    'controlId',
    'currentValue',
    'elementId',
    'groupLabel',
    'inputType',
    'kind',
    'label',
    'name',
    'options',
    'placeholder',
    'required',
  ])
})

// Tes: kata sandi tetap dibuang walau membawa keadaan; batas 300 kontrol tetap berlaku
test('sanitizer: kata sandi tetap dibuang walau membawa keadaan, dan batas 300 kontrol tetap berlaku', () => {
  const pw = sanitizeExtensionControls([base({ kind: 'text', inputType: 'password', role: 'textbox' })])  // Kontrol kata sandi
  assert.deepEqual(pw, [])  // Cek: pw berisi sama persis dengan []
  const many = Array.from({ length: 350 }, (_, i) => base({ controlId: `k${i}`, role: 'checkbox', checked: false }))  // 350 kontrol
  assert.equal(sanitizeExtensionControls(many).length, 300)  // Cek: sanitizeExtensionControls(many).length sama dengan 300
})

// -------------------------------------------------------------------------------------------------------------
// Perencana: widget ARIA tiba sebagai jenis yang sudah ada
// -------------------------------------------------------------------------------------------------------------

// Pembantu: jalankan planner dengan kontrol mentah dan model palsu
async function plan(rawControls: unknown[], ai: (user: string) => string = () => '{"actions":[]}') {
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    jobs: [{ id: 'job-1', title: 'Backend', company: 'Acme', description: '', location: 'Jakarta' }],  // Field jobs pada data uji
    profiles: [{ id: USER_ID, full_name: 'Budi Santoso' }],  // Field profiles pada data uji
  })
  let prompt = ''  // Prompt yang dilihat AI
  const planner = new ExtensionPlanner(  // Planner dengan model palsu
    async (req) => {
      prompt = req.user
      return { model: 'm', text: ai(req.user) }
    },
    () => NOW.getTime()
  )
  const res = await planner.planForm({ db: store.db, userId: USER_ID, jobId: 'job-1', pageUrl: 'https://jobs.lever.co/acme/1/apply', rawControls })  // Minta rencana pengisian
  return { res, prompt }
}

// Tes: contenteditable (textarea, role textbox) tetap cocok dengan fakta nama; widget ARIA masuk prompt
test('planner: contenteditable (textarea, role textbox) tetap cocok dengan fakta nama; widget ARIA dipetakan ke penanganan biasa', async () => {
  const { res, prompt } = await plan(  // Jalankan
    [
      { controlId: 'e1', kind: 'textarea', label: 'Full name', inputType: 'textarea', role: 'textbox', required: true },  // Kontrol uji e1: jenis textarea, label Full name
      { controlId: 's1', kind: 'checkbox', label: 'Saya bisa mengikuti tes coding', inputType: 'checkbox', role: 'switch', checked: false, required: true },  // Kontrol uji s1: jenis checkbox, label Saya bisa mengikuti tes coding
      {
        controlId: 'rg_1',  // Field controlId pada data uji
        kind: 'radio',
        label: 'Nyaman dengan tes coding?',
        groupLabel: 'Nyaman dengan tes coding?',
        inputType: 'radio',
        role: 'radiogroup',
        options: ['Ya', 'Tidak'],
        required: true,
      },
    ],
    () => '{"actions":[{"controlId":"s1","value":true},{"controlId":"rg_1","value":"Ya"}]}'
  )

  assert.deepEqual(
    res.actions.map((a) => [a.controlId, a.kind, a.value, a.source]),
    [
      ['e1', 'textarea', 'Budi Santoso', 'fact'],
      ['s1', 'checkbox', true, 'ai'],
      ['rg_1', 'radio', 'Ya', 'ai'],
    ]
  )
  assert.equal(res.aiError, null)  // Cek: res.aiError sama dengan null
  // Yang sampai ke AI hanya kolom yang sudah dikenal; keadaan dari halaman luar tidak ikut ke prompt.
  assert.ok(prompt.includes('"kind":"checkbox"') && prompt.includes('"kind":"radio"'))
  assert.ok(!prompt.includes('radiogroup') && !prompt.includes('switch'), 'role tidak diteruskan ke prompt AI')  // Cek: prompt.includes('radiogroup') && !prompt.includes('switch') bernilai salah (role tidak diteruskan ke prompt AI)
})

// Tes: pertanyaan tertunda untuk widget ARIA memakai jenis check, radio, dan textarea yang tepat
test('planner: pertanyaan tertunda untuk widget ARIA memakai jenis check, radio, dan textarea yang sudah ada', async () => {
  const { res } = await plan([  // Jalankan
    { controlId: 's1', kind: 'checkbox', label: 'Saya setuju dengan syarat', inputType: 'checkbox', role: 'checkbox', checked: false, required: true },  // Kontrol uji s1: jenis checkbox, label Saya setuju dengan syarat
    {
      controlId: 'rg_1',
      kind: 'radio',
      label: 'Bersedia relokasi?',
      groupLabel: 'Bersedia relokasi?',
      inputType: 'radio',
      role: 'radiogroup',
      options: ['Ya', 'Tidak'],
      required: true,
    },
    { controlId: 'e2', kind: 'textarea', label: 'Ceritakan motivasi Anda', inputType: 'textarea', role: 'textbox', required: true },  // Kontrol uji e2: jenis textarea, label Ceritakan motivasi Anda
  ])
  assert.deepEqual(
    res.pendingQuestions.map((q) => [q.label, q.kind, q.required]),
    [
      ['Saya setuju dengan syarat', 'check', true],
      ['Bersedia relokasi?', 'radio', true],
      ['Ceritakan motivasi Anda', 'textarea', true],
    ]
  )
  assert.deepEqual(res.pendingQuestions[1].options, ['Ya', 'Tidak'])  // Cek: res.pendingQuestions[1].options berisi sama persis dengan ['Ya', 'Tidak']
})

// Tes: kontrol bertipe tidak dikenal atau role bersuntikan tidak merusak perencanaan
test('planner: kontrol bertipe tidak dikenal atau role bersuntikan tidak merusak perencanaan', async () => {
  const { res } = await plan([  // Jalankan
    { controlId: 'x1', kind: 'contenteditable', label: 'Baru', role: 'textbox' },  // Kontrol uji x1: jenis contenteditable, label Baru
    { controlId: 'x2', kind: 'text', label: 'Full name', role: '"><img src=x>', disabled: 'ya' },  // Kontrol uji x2: jenis text, label Full name
  ])
  assert.deepEqual(res.actions.map((a) => [a.controlId, a.value]), [['x2', 'Budi Santoso']])
})
