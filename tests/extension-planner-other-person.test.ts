import test from 'node:test'
import assert from 'node:assert/strict'
import { isOtherPersonControl, sanitizeExtensionControls } from '../services/extension-planner.js'
import { runPlanner } from './helpers/plannerHarness.ts'

/**
 * Kolom "Name", "Phone", "Email" di bawah bagian kontak darurat atau referensi menanyakan orang lain. Tidak diisi dari
 * data pelamar, jawaban tersimpan umum, atau model: menjadi pertanyaan untuk pengguna.
 */

const ctl = (raw: Record<string, unknown>) => sanitizeExtensionControls([{ controlId: 'x', kind: 'text', required: true, ...raw }])[0]

test('isOtherPersonControl: bagian, grup, label, dan atribut kolom diperiksa', () => {
  assert.equal(isOtherPersonControl(ctl({ label: 'Name', sectionHeading: 'Emergency contact' })), true)
  assert.equal(isOtherPersonControl(ctl({ label: 'Phone', groupHeading: 'Kontak Darurat' })), true)
  assert.equal(isOtherPersonControl(ctl({ label: 'Email', sectionHeading: 'References' })), true)
  assert.equal(isOtherPersonControl(ctl({ label: 'Nama', sectionHeading: 'Referensi' })), true)
  assert.equal(isOtherPersonControl(ctl({ label: 'Name', groupLabel: 'Referee 1' })), true)
  assert.equal(isOtherPersonControl(ctl({ label: 'Emergency contact full name' })), true)
  assert.equal(isOtherPersonControl(ctl({ label: 'Name', name: 'emergency_contact[name]' })), true)
  assert.equal(isOtherPersonControl(ctl({ label: 'Nama wali' })), true)
  assert.equal(isOtherPersonControl(ctl({ label: 'Name', sectionHeading: 'Personal information' })), false)
  assert.equal(isOtherPersonControl(ctl({ label: 'Full name' })), false)
  assert.equal(isOtherPersonControl(ctl({ label: 'Phone', sectionHeading: 'Contact details' })), false)
  assert.equal(isOtherPersonControl(ctl({ label: 'Relationship status' })), false)
  assert.equal(isOtherPersonControl(ctl({ label: 'Preferences' })), false, '"preferences" bukan "references"')
})

const section = (heading: string) => [
  { controlId: `${heading}-name`, kind: 'text', label: 'Name', sectionHeading: heading, required: true },
  { controlId: `${heading}-first`, kind: 'text', label: 'First name', sectionHeading: heading, required: true },
  { controlId: `${heading}-phone`, kind: 'text', inputType: 'tel', label: 'Phone', sectionHeading: heading, required: true },
  { controlId: `${heading}-email`, kind: 'text', inputType: 'email', label: 'Email', sectionHeading: heading, required: true },
  { controlId: `${heading}-rel`, kind: 'text', label: 'Relation', sectionHeading: heading, required: true },
]

test('planner: pelamar diisi di bagian data diri, tetapi kontak darurat dan referensi dibiarkan dan ditanyakan', async () => {
  const controls = [
    { controlId: 'me-name', kind: 'text', label: 'Name', sectionHeading: 'Personal information', required: true },
    { controlId: 'me-email', kind: 'text', inputType: 'email', label: 'Email', sectionHeading: 'Personal information', required: true },
    ...section('Emergency contact'),
    ...section('Referensi'),
    ...section('Kontak darurat'),
  ]
  const { byId, asked } = await runPlanner({
    profile: { full_name: 'Hans Gunawan', phone: '+6281234567890', email: 'hans@example.com' },
    controls,
    // Model yang menaruh data pelamar di kolom orang lain tidak didengar.
    ai: { actions: controls.map((c) => ({ controlId: c.controlId, value: c.controlId.endsWith('email') ? '{{email}}' : '{{full_name}}' })) },
  })
  assert.equal(byId['me-name'].value, 'Hans Gunawan')
  assert.equal(byId['me-email'].value, 'hans@example.com')
  for (const heading of ['Emergency contact', 'Referensi', 'Kontak darurat']) {
    for (const suffix of ['name', 'first', 'phone', 'email', 'rel']) assert.equal(byId[`${heading}-${suffix}`], undefined, `${heading}-${suffix}`)
  }
  assert.equal(asked.length, 15, JSON.stringify(asked))
})

test('planner: label "Emergency contact full name" tidak terisi nama pelamar', async () => {
  const { byId, asked } = await runPlanner({
    controls: [
      { controlId: 'n', kind: 'text', label: 'Emergency contact full name', required: true },
      { controlId: 'p', kind: 'text', inputType: 'tel', label: 'Emergency phone number', required: true },
    ],
  })
  assert.deepEqual(byId, {})
  assert.deepEqual(asked.sort(), ['Emergency contact full name', 'Emergency phone number'])
})

test('planner: jawaban tersimpan umum "Name" dan "Phone" tidak masuk kontak darurat; jawaban tersimpan kontak darurat masuk', async () => {
  const controls = [
    { controlId: 'e-name', kind: 'text', label: 'Name', sectionHeading: 'Emergency contact', required: true },
    { controlId: 'e-phone', kind: 'text', label: 'Phone', sectionHeading: 'Emergency contact', required: true },
    { controlId: 'me-phone', kind: 'text', label: 'Phone', sectionHeading: 'Personal information', required: true },
  ]
  const generic = await runPlanner({
    controls,
    answers: [
      { question_key: 'name', answer: 'Hans Gunawan' },
      { question_key: 'phone', answer: '+6281234567890' },
    ],
  })
  assert.equal(generic.byId['e-name'], undefined)
  assert.equal(generic.byId['e-phone'], undefined)
  assert.equal(generic.byId['me-phone'].value, '+6281234567890')

  const own = await runPlanner({
    controls,
    answers: [{ question_key: 'emergency contact name', question_label: 'Emergency contact Name', answer: 'Budi Santoso' }],
  })
  assert.equal(own.byId['e-name'].value, 'Budi Santoso')
  assert.equal(own.byId['e-name'].source, 'saved')
  assert.equal(own.byId['e-phone'], undefined)
})

test('planner: pemilih kode negara telepon di kontak darurat tidak diisi Indonesia (bukan tebakan atas orang lain)', async () => {
  const options = ['United States +1', 'Indonesia +62', 'Singapore +65']
  const { byId } = await runPlanner({
    controls: [
      { controlId: 'cc-me', kind: 'select', label: 'Country code', sectionHeading: 'Personal information', options, required: false },
      { controlId: 'cc-em', kind: 'select', label: 'Country code', sectionHeading: 'Emergency contact', options, required: false },
    ],
  })
  assert.ok(byId['cc-me'])
  assert.equal(byId['cc-em'], undefined)
})
