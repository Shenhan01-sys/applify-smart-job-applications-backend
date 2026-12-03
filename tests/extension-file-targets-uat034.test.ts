import test from 'node:test'
import assert from 'node:assert/strict'
import { isUploadRestrictionText, planFileTargets } from '../services/extension-file-targets.ts'
import { sanitizeExtensionControls } from '../services/extension-planner.ts'
import { runPlanner } from './helpers/plannerHarness.ts'

// UAT-034 (3 Des 2026, SmartRecruiters oneclick-ui, Grab "Intern [GIP] - Tech Engineering", ekstensi 0.1.31, tab dipakai ulang):
// CV masuk ke dropzone "apply with resume" di atas (pengurai CV SmartRecruiters, tidak wajib), bukan dropzone "Resume *" yang wajib.
// SmartRecruiters lalu menguraikan CV dan membuka editor Education sendiri. Penyebab: dropzone Resume sudah menampilkan berkas dan tidak
// lagi menjadi kandidat, jadi cadangan "kontrol berkas pertama yang belum terpakai" memilih dropzone atas.
// Bentuk kontrol di bawah adalah keluaran ekstraktor ekstensi pada DOM asli (tests/fixtures/smartrecruiters-grab-oneclick.flat.html di
// repo ekstensi), dipangkas ke kolom yang dipakai perencana.

const TOP_DROPZONE = {
  controlId: 'applify_c_0',
  kind: 'file',
  label: 'Choose a file or drop it here Choose a file',
  groupLabel: '',
  name: '',
  placeholder: '',
  inputType: 'file',
  required: false,
  options: [],
  currentValue: '',
  elementId: 'spl-dropzone-file-input-2',
  autofillHelper: true,
}
const RESUME_DROPZONE = {
  controlId: 'applify_c_1',
  kind: 'file',
  label: 'Resume',
  groupLabel: '',
  name: '',
  placeholder: '',
  inputType: 'file',
  required: true,
  options: [],
  currentValue: '',
  elementId: 'spl-dropzone-file-input-1',
}
const CITY_TYPED_INVALID = {
  controlId: 'applify_c_2',
  kind: 'select',
  label: 'City',
  groupLabel: '',
  name: '',
  placeholder: '',
  inputType: 'text',
  required: true,
  options: [],
  // Ekstraktor 0.1.32 melaporkan teks ketikan tanpa opsi terpilih sebagai kosong dan membawa galat halaman.
  currentValue: '',
  role: 'combobox',
  expanded: false,
  searchable: true,
  errorText: 'Kolom tidak valid',
}
const URL = 'https://jobs.smartrecruiters.com/oneclick-ui/company/Grab/publication/84dad92f-b1c1-42dc-9815-b8543b337a77'

test('UAT-034 C: dropzone pengurai CV (autofillHelper) tidak pernah menjadi target CV, dropzone Resume yang wajib dipilih', () => {
  assert.deepEqual(planFileTargets([TOP_DROPZONE, RESUME_DROPZONE]), [{ controlId: 'applify_c_1', kind: 'resume' }])
})

test('UAT-034 C: dropzone Resume sudah tidak jadi kandidat (berkas tampil): pengurai CV tidak diambil sebagai cadangan CV', () => {
  assert.deepEqual(planFileTargets([TOP_DROPZONE]), [])
})

test('UAT-034 C: tanpa tanda autofillHelper (ekstensi lama) perilaku cadangan lama tidak berubah', () => {
  const { autofillHelper: _drop, ...legacy } = TOP_DROPZONE
  assert.deepEqual(planFileTargets([legacy]), [{ controlId: 'applify_c_0', kind: 'resume' }])
})

test('UAT-034 C: cadangan CV mendahulukan kolom berkas yang wajib atas yang opsional', () => {
  const optional = { ...RESUME_DROPZONE, controlId: 'opt', label: 'Attachment', required: false, elementId: 'att1' }
  const mandatory = { ...RESUME_DROPZONE, controlId: 'req', label: 'Document', required: true, elementId: 'att2' }
  assert.deepEqual(planFileTargets([optional, mandatory]), [{ controlId: 'req', kind: 'resume' }])
  assert.deepEqual(planFileTargets([optional]), [{ controlId: 'opt', kind: 'resume' }])
})

test('UAT-034 C: autofillHelper lolos sanitasi hanya untuk kontrol berkas', () => {
  const { controls } = sanitizeExtensionControlsFor([TOP_DROPZONE, { ...CITY_TYPED_INVALID, autofillHelper: true }])
  assert.equal(controls.find((c) => c.controlId === 'applify_c_0')?.autofillHelper, true)
  assert.equal(controls.find((c) => c.controlId === 'applify_c_2')?.autofillHelper, undefined)
  const { controls: unflagged } = sanitizeExtensionControlsFor([{ ...TOP_DROPZONE, autofillHelper: 'true' }])
  assert.equal(unflagged[0].autofillHelper, undefined, 'hanya `true` persis')
})

function sanitizeExtensionControlsFor(raw: unknown[]) {
  return { controls: sanitizeExtensionControls(raw) }
}

test('UAT-034 C: perencana tidak menaruh CV di pengurai CV; fileControlId lama ikut kosong', async () => {
  const { res } = await runPlanner({ controls: [TOP_DROPZONE, CITY_TYPED_INVALID], pageUrl: URL, profile: { location: 'Yogyakarta dan Sekitarnya' } } as any)
  assert.deepEqual(res.fileTargets, [])
  assert.equal(res.fileControlId, null)
})

test('UAT-034 C: dengan dropzone Resume di halaman, CV masuk ke Resume', async () => {
  const { res } = await runPlanner({ controls: [TOP_DROPZONE, RESUME_DROPZONE, CITY_TYPED_INVALID], pageUrl: URL, profile: { location: 'Yogyakarta dan Sekitarnya' } } as any)
  assert.deepEqual(res.fileTargets, [{ controlId: 'applify_c_1', kind: 'resume' }])
  assert.equal(res.fileControlId, 'applify_c_1')
})

test('UAT-034 A: City yang terbaca kosong (teks ketikan tanpa opsi) direncanakan ulang sebagai teks yang diketik', async () => {
  const { res, byId } = await runPlanner({ controls: [RESUME_DROPZONE, CITY_TYPED_INVALID], pageUrl: URL, profile: { location: 'Yogyakarta dan Sekitarnya' } } as any)
  assert.equal(byId.applify_c_2?.value, 'Yogyakarta')
  assert.equal(byId.applify_c_2?.typeToSearch, true)
  assert.ok(!res.pendingQuestions.some((q) => /city/i.test(q.label)), 'City dijawab, bukan ditanyakan')
})

test('UAT-034 C: petunjuk batas unggahan tidak pernah menjadi pertanyaan, juga untuk kolom wajib bertipe teks', async () => {
  const leaked = { controlId: 'applify_c_9', kind: 'text', label: '10MB size limit', required: true, inputType: 'text' }
  const { res } = await runPlanner({ controls: [RESUME_DROPZONE, leaked], pageUrl: URL } as any)
  assert.ok(!res.pendingQuestions.some((q) => /10\s?mb|size limit/i.test(q.label)), JSON.stringify(res.pendingQuestions))
  assert.ok(!res.pendingQuestions.some((q) => /tanpa label/i.test(q.label)), 'bukan juga kolom wajib tanpa label')
})

test('UAT-034 C: isUploadRestrictionText membedakan petunjuk unggahan dari pertanyaan asli', () => {
  for (const hint of ['10MB size limit', 'Max 5MB', 'Maks. 2 MB', '(max. 5MB)', 'File size limit: 10MB', 'Accepted file types: pdf, doc']) {
    assert.equal(isUploadRestrictionText(hint), true, hint)
  }
  for (const real of ['Resume', 'City', 'Phone number', 'How many MB of RAM do you need']) assert.equal(isUploadRestrictionText(real), false, real)
})
