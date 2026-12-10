// Tes integrasi untuk sanitizeAutoConsents dan route report-run ekstensi: ekstensi melaporkan kotak persetujuan yang dicentang otomatis, dan backend menyimpannya sebagai details.auto_consents di application_logs.
// Yang dijamin: hanya label dan jenis data_processing yang disimpan (kunci lain, jenis lain, dan duplikat dibuang), dan tanpa laporan tidak ada kunci itu. Database dipalsukan dengan makeExtensionTestDb. Padanan Laravel: feature test dengan sanitasi input.
// Jalankan dengan npx tsx --test pada berkas tes ini.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { sanitizeAutoConsents } from '../services/extension-runner.js'  // Impor sanitizeAutoConsents dari ../services/extension-runner.js
import { buildApp, issueToken, makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor buildApp, issueToken, makeExtensionTestDb, USER_ID dari ./extension-test-db.js

// STATUS REQ-065: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-auto-consent-report-req065.test.ts) | E2E BELUM
//
// REQ-065: persetujuan pemrosesan data pribadi wajib yang dicentang otomatis (hasil rencana `autoConsents`) diteruskan ekstensi ke
// laporan proses dan disimpan di `application_logs.details.auto_consents`, supaya kartu Persetujuan menampilkan
// "dicentang otomatis: persetujuan pemrosesan data". Label asli: log produksi b7b9a46d (SmartRecruiters Cermati, dipotong 300 karakter).

const SR_LABEL =  // Label persetujuan SmartRecruiters uji
  'Please be informed that your application to this job offer will trigger some processing of your personal data by the recruiting company, the data controller. SmartRecruiters, the data processor, has no control over such personal data processing. For more information on these personal data processing'
const GRAB = 'You declare that you have read and agree to the job applications privacy notice of Grab.'  // Konstanta data uji GRAB

// Tes: hanya label dan jenis data_processing disimpan; kunci lain, jenis lain, dan duplikat dibuang
test('sanitizeAutoConsents: hanya label dan jenis data_processing; kunci lain, jenis lain, dan duplikat dibuang', () => {
  const out = sanitizeAutoConsents([  // Masukan campur
    { controlId: 'applify_c_16', label: SR_LABEL, kind: 'data_processing', value: true, extra: 'x' },  // Baris data uji
    { controlId: 'applify_c_6', label: GRAB, kind: 'data_processing' },  // Baris data uji
    { label: GRAB, kind: 'data_processing' },  // Baris data uji
    { label: 'Terms and Conditions', kind: 'terms' },  // Baris data uji
    { label: '', kind: 'data_processing' },  // Baris data uji
    'bukan objek',
    null,
  ])
  assert.deepEqual(out, [
    { label: SR_LABEL, kind: 'data_processing' },  // Baris data uji
    { label: GRAB, kind: 'data_processing' },
  ])
  assert.deepEqual(sanitizeAutoConsents(undefined), [])  // Cek: sanitizeAutoConsents(undefined) berisi sama persis dengan []
  assert.deepEqual(sanitizeAutoConsents('x'), [])  // Cek: sanitizeAutoConsents('x') berisi sama persis dengan []
  assert.equal(sanitizeAutoConsents(Array.from({ length: 50 }, (_, i) => ({ label: `Privacy ${i}`, kind: 'data_processing' }))).length, 20)
  assert.equal(sanitizeAutoConsents([{ label: 'L'.repeat(900), kind: 'data_processing' }])[0].label.length, 300)
})

const NOW = new Date('2026-12-04T05:00:00Z')  // Waktu acuan tetap
const FUTURE = '2026-12-04T12:00:00Z'  // Konstanta data uji FUTURE
const APPROVAL = 'fe7a8dd2-a88a-4f48-aa7d-f4fb1af2ef34'  // Konstanta data uji APPROVAL
const PAGE_URL = 'https://jobs.smartrecruiters.com/oneclick-ui/company/Cermaticom/publication/ac7b8a8e-ab0f-4fc9-8299-3d31c0234e3e'  // Konstanta data uji PAGE_URL

// Pembantu: kirim laporan run dengan tambahan field tertentu
async function report(extra: Record<string, unknown>) {
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    approval_requests: [{ id: APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: FUTURE, job_title: 'Software Engineer In Test', company: 'Cermati.com' }],
    jobs: [{ id: 'job-1', platform_source: 'smartrecruiters', title: 'Software Engineer In Test', company: 'Cermati.com', external_url: PAGE_URL }],
    ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' }],
    subscriptions: [{ user_id: USER_ID, ai_model_tier: 'free' }],
  })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })  // Aplikasi ekstensi uji dengan jam tetap
  const token = await issueToken(app)  // Token ekstensi
  const res = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'POST',
    url: '/api/extension/report-run',
    headers: { authorization: `Bearer ${token}` },
    payload: { approvalId: APPROVAL, jobId: 'job-1', pageUrl: PAGE_URL, outcome: 'ready', filledCount: 1, ...extra },
  })
  return { res, details: store.tables.application_logs[0]?.details }
}

// Tes: autoConsents dari ekstensi tersimpan di details.auto_consents (label dan jenis saja)
test('report-run: autoConsents dari ekstensi tersimpan di details.auto_consents (label dan jenis saja)', async () => {
  const { res, details } = await report({  // Kirim laporan
    filledFields: [{ label: SR_LABEL, kind: 'check' }],
    autoConsents: [{ controlId: 'applify_c_16', label: SR_LABEL, kind: 'data_processing' }],
  })
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.deepEqual(details.auto_consents, [{ label: SR_LABEL, kind: 'data_processing' }])
})

// Tes: tanpa autoConsents tidak ada details.auto_consents
test('report-run: tanpa autoConsents tidak ada details.auto_consents', async () => {
  const { res, details } = await report({ filledFields: [{ label: 'Full name', kind: 'text', value: 'Hans Gunawan' }] })  // Kirim laporan tanpa autoConsents
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.equal('auto_consents' in details, false)  // Cek: 'auto_consents' in details sama dengan false
})
