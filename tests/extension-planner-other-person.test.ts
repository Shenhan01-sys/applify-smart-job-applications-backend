// Tes unit dan integrasi untuk isOtherPersonControl dan ExtensionPlanner: kolom milik orang lain (kontak darurat, referensi) tidak boleh diisi dengan data pelamar.
// Aturan: bagian, grup, label, dan atribut kolom diperiksa; di bagian data diri pelamar diisi, tetapi di bagian kontak darurat atau referensi tidak; jawaban tersimpan umum Name atau Phone tidak masuk kontak darurat. Model dipalsukan. Jalankan dengan npx tsx --test pada berkas tes ini.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { isOtherPersonControl, sanitizeExtensionControls } from '../services/extension-planner.js'  // Impor isOtherPersonControl, sanitizeExtensionControls dari ../services/extension-planner.js
import { runPlanner } from './helpers/plannerHarness.ts'  // Impor runPlanner dari ./helpers/plannerHarness.ts

/**
 * Kolom "Name", "Phone", "Email" di bawah bagian kontak darurat atau referensi menanyakan orang lain. Tidak diisi dari
 * data pelamar, jawaban tersimpan umum, atau model: menjadi pertanyaan untuk pengguna.
 */

const ctl = (raw: Record<string, unknown>) => sanitizeExtensionControls([{ controlId: 'x', kind: 'text', required: true, ...raw }])[0]  // Pembuat kontrol bersih dari masukan mentah

// Tes: isOtherPersonControl memeriksa bagian, grup, label, dan atribut kolom
test('isOtherPersonControl: bagian, grup, label, dan atribut kolom diperiksa', () => {
  assert.equal(isOtherPersonControl(ctl({ label: 'Name', sectionHeading: 'Emergency contact' })), true)
  assert.equal(isOtherPersonControl(ctl({ label: 'Phone', groupHeading: 'Kontak Darurat' })), true)
  assert.equal(isOtherPersonControl(ctl({ label: 'Email', sectionHeading: 'References' })), true)
  assert.equal(isOtherPersonControl(ctl({ label: 'Nama', sectionHeading: 'Referensi' })), true)  // Cek: isOtherPersonControl(ctl({ label: 'Nama', sectionHeading: 'Referensi' })) sama dengan true
  assert.equal(isOtherPersonControl(ctl({ label: 'Name', groupLabel: 'Referee 1' })), true)  // Cek: isOtherPersonControl(ctl({ label: 'Name', groupLabel: 'Referee 1' })) sama dengan true
  assert.equal(isOtherPersonControl(ctl({ label: 'Emergency contact full name' })), true)  // Cek: isOtherPersonControl(ctl({ label: 'Emergency contact full name' })) sama dengan true
  assert.equal(isOtherPersonControl(ctl({ label: 'Name', name: 'emergency_contact[name]' })), true)
  assert.equal(isOtherPersonControl(ctl({ label: 'Nama wali' })), true)  // Cek: isOtherPersonControl(ctl({ label: 'Nama wali' })) sama dengan true
  assert.equal(isOtherPersonControl(ctl({ label: 'Name', sectionHeading: 'Personal information' })), false)
  assert.equal(isOtherPersonControl(ctl({ label: 'Full name' })), false)  // Cek: isOtherPersonControl(ctl({ label: 'Full name' })) sama dengan false
  assert.equal(isOtherPersonControl(ctl({ label: 'Phone', sectionHeading: 'Contact details' })), false)
  assert.equal(isOtherPersonControl(ctl({ label: 'Relationship status' })), false)  // Cek: isOtherPersonControl(ctl({ label: 'Relationship status' })) sama dengan false
  assert.equal(isOtherPersonControl(ctl({ label: 'Preferences' })), false, '"preferences" bukan "references"')  // Cek: isOtherPersonControl(ctl({ label: 'Preferences' })) sama dengan false ("preferences" bukan "references")
})

const section = (heading: string) => [  // Pembuat kontrol dengan judul bagian
  { controlId: `${heading}-name`, kind: 'text', label: 'Name', sectionHeading: heading, required: true },
  { controlId: `${heading}-first`, kind: 'text', label: 'First name', sectionHeading: heading, required: true },
  { controlId: `${heading}-phone`, kind: 'text', inputType: 'tel', label: 'Phone', sectionHeading: heading, required: true },
  { controlId: `${heading}-email`, kind: 'text', inputType: 'email', label: 'Email', sectionHeading: heading, required: true },
  { controlId: `${heading}-rel`, kind: 'text', label: 'Relation', sectionHeading: heading, required: true },
]

// Tes: pelamar diisi di bagian data diri, tetapi kontak darurat dan referensi dibiarkan
test('planner: pelamar diisi di bagian data diri, tetapi kontak darurat dan referensi dibiarkan dan ditanyakan', async () => {
  const controls = [  // Daftar kontrol
    { controlId: 'me-name', kind: 'text', label: 'Name', sectionHeading: 'Personal information', required: true },  // Kontrol uji me-name: jenis text, label Name
    { controlId: 'me-email', kind: 'text', inputType: 'email', label: 'Email', sectionHeading: 'Personal information', required: true },  // Kontrol uji me-email: jenis text, label Email
    ...section('Emergency contact'),
    ...section('Referensi'),
    ...section('Kontak darurat'),
  ]
  const { byId, asked } = await runPlanner({  // Jalankan planner
    profile: { full_name: 'Hans Gunawan', phone: '+6281234567890', email: 'hans@example.com' },
    controls,
    // Model yang menaruh data pelamar di kolom orang lain tidak didengar.
    ai: { actions: controls.map((c) => ({ controlId: c.controlId, value: c.controlId.endsWith('email') ? '{{email}}' : '{{full_name}}' })) },
  })
  assert.equal(byId['me-name'].value, 'Hans Gunawan')  // Cek: byId['me-name'].value sama dengan 'Hans Gunawan'
  assert.equal(byId['me-email'].value, 'hans@example.com')  // Cek: byId['me-email'].value sama dengan 'hans@example.com'
  for (const heading of ['Emergency contact', 'Referensi', 'Kontak darurat']) {  // Untuk tiap judul bagian lain
    for (const suffix of ['name', 'first', 'phone', 'email', 'rel']) assert.equal(byId[`${heading}-${suffix}`], undefined, `${heading}-${suffix}`)  // Ulangi untuk setiap data: cek: byId[`${heading}-${suffix}`] sama dengan undefined
  }
  assert.equal(asked.length, 15, JSON.stringify(asked))  // Cek: asked.length sama dengan 15
})

// Tes: label Emergency contact full name tidak terisi nama pelamar
test('planner: label "Emergency contact full name" tidak terisi nama pelamar', async () => {
  const { byId, asked } = await runPlanner({  // Jalankan planner
    controls: [
      { controlId: 'n', kind: 'text', label: 'Emergency contact full name', required: true },  // Kontrol uji n: jenis text, label Emergency contact full name
      { controlId: 'p', kind: 'text', inputType: 'tel', label: 'Emergency phone number', required: true },  // Kontrol uji p: jenis text, label Emergency phone number
    ],
  })
  assert.deepEqual(byId, {})  // Cek: byId berisi sama persis dengan {}
  assert.deepEqual(asked.sort(), ['Emergency contact full name', 'Emergency phone number'])
})

// Tes: jawaban tersimpan umum Name dan Phone tidak masuk kontak darurat
test('planner: jawaban tersimpan umum "Name" dan "Phone" tidak masuk kontak darurat; jawaban tersimpan kontak darurat masuk', async () => {
  const controls = [  // Daftar kontrol
    { controlId: 'e-name', kind: 'text', label: 'Name', sectionHeading: 'Emergency contact', required: true },  // Kontrol uji e-name: jenis text, label Name
    { controlId: 'e-phone', kind: 'text', label: 'Phone', sectionHeading: 'Emergency contact', required: true },  // Kontrol uji e-phone: jenis text, label Phone
    { controlId: 'me-phone', kind: 'text', label: 'Phone', sectionHeading: 'Personal information', required: true },
  ]
  const generic = await runPlanner({  // Jalankan dengan jawaban umum
    controls,
    answers: [
      { question_key: 'name', answer: 'Hans Gunawan' },
      { question_key: 'phone', answer: '+6281234567890' },
    ],
  })
  assert.equal(generic.byId['e-name'], undefined)  // Cek: generic.byId['e-name'] sama dengan undefined
  assert.equal(generic.byId['e-phone'], undefined)  // Cek: generic.byId['e-phone'] sama dengan undefined
  assert.equal(generic.byId['me-phone'].value, '+6281234567890')  // Cek: generic.byId['me-phone'].value sama dengan '+6281234567890'

  const own = await runPlanner({  // Jalankan dengan jawaban milik kontak darurat
    controls,
    answers: [{ question_key: 'emergency contact name', question_label: 'Emergency contact Name', answer: 'Budi Santoso' }],
  })
  assert.equal(own.byId['e-name'].value, 'Budi Santoso')  // Cek: own.byId['e-name'].value sama dengan 'Budi Santoso'
  assert.equal(own.byId['e-name'].source, 'saved')  // Cek: own.byId['e-name'].source sama dengan 'saved'
  assert.equal(own.byId['e-phone'], undefined)  // Cek: own.byId['e-phone'] sama dengan undefined
})

// Tes: pemilih kode negara telepon di kontak darurat tidak diisi Indonesia
test('planner: pemilih kode negara telepon di kontak darurat tidak diisi Indonesia (bukan tebakan atas orang lain)', async () => {
  const options = ['United States +1', 'Indonesia +62', 'Singapore +65']  // Opsi kode negara
  const { byId } = await runPlanner({  // Jalankan planner
    controls: [
      { controlId: 'cc-me', kind: 'select', label: 'Country code', sectionHeading: 'Personal information', options, required: false },
      { controlId: 'cc-em', kind: 'select', label: 'Country code', sectionHeading: 'Emergency contact', options, required: false },
    ],
  })
  assert.ok(byId['cc-me'])  // Cek: byId['cc-me'] bernilai benar
  assert.equal(byId['cc-em'], undefined)  // Cek: byId['cc-em'] sama dengan undefined
})
