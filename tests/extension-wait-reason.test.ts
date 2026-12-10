// Berkas tes ini menguji: services/extension-wait-reason.js. Isinya 5 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: database Supabase dipalsukan di memori; route dites lewat app.inject (permintaan HTTP palsu tanpa jaringan).
// Jalankan: npx tsx --test tests/extension-wait-reason.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import {
  LEGACY_PERMISSION_TEXT,  // Impor LEGACY_PERMISSION_TEXT
  NO_EXTENSION_SEEN_AFTER_MS,  // Impor NO_EXTENSION_SEEN_AFTER_MS
  describeExtensionWait,  // Impor describeExtensionWait
  parsePermissionRequired,  // Impor parsePermissionRequired
  sanitizeReleaseError,  // Impor sanitizeReleaseError
} from '../services/extension-wait-reason.js'  // Sumber impor: ../services/extension-wait-reason.js
import { buildApp, makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor buildApp, makeExtensionTestDb, USER_ID dari ./extension-test-db.js

/**
 * Alasan tugas extension_apply menunggu ("Menunggu Ekstensi Browser" yang tidak bergerak): kode mesin yang
 * dikodekan sebagai awalan error_message, karena automation_queue tidak punya kolom alasan.
 */

const NOW = new Date('2026-11-24T12:00:00Z')  // Buat objek Date
const FUTURE = '2026-11-25T12:00:00Z'  // Konstanta data uji FUTURE
const JOB_ID = '22222222-2222-4222-8222-222222222201'  // Konstanta data uji JOB_ID
const APPROVAL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'  // Konstanta data uji APPROVAL_ID
const Q1 = 'aaaaaaaa-1111-4111-8111-111111111111'  // Konstanta data uji Q1
const EXTENSION_RELEASE_ERROR = 'permission_required:dealls.com — Izin situs ATS belum diberikan di ekstensi.'  // Konstanta data uji EXTENSION_RELEASE_ERROR

// Skenario uji: parsePermissionRequired: awalan dengan host sah, pesan lama tanpa awalan, dan yang bukan alasan ini
test('parsePermissionRequired: awalan dengan host sah, pesan lama tanpa awalan, dan yang bukan alasan ini', () => {
  assert.deepEqual(parsePermissionRequired(EXTENSION_RELEASE_ERROR), { host: 'dealls.com' })
  assert.deepEqual(parsePermissionRequired('permission_required:www.dealls.com'), { host: 'www.dealls.com' })
  assert.deepEqual(parsePermissionRequired('permission_required:Dealls.COM — x'), { host: 'dealls.com' })
  // Baris lama sebelum awalan ada tetap terbaca, tanpa host.
  assert.deepEqual(parsePermissionRequired(LEGACY_PERMISSION_TEXT), { host: null })
  assert.deepEqual(parsePermissionRequired('permission_required'), { host: null })  // Cek: parsePermissionRequired('permission_required') berisi sama persis dengan { host: null }
  // Host rusak: alasannya tetap dikenali, hostnya dibuang.
  for (const bad of ['permission_required:', 'permission_required:evil host', 'permission_required:<script>', 'permission_required:dealls.com/path', 'permission_required:localhost']) {
    assert.deepEqual(parsePermissionRequired(bad), { host: null }, bad)  // Cek: parsePermissionRequired(bad) berisi sama persis dengan { host: null }
  }
  for (const other of ['Tab lowongan ditutup sebelum pengisian selesai.', 'missing_apply_url', '', null, undefined, 42]) {  // Ulangi untuk tiap data uji
    assert.equal(parsePermissionRequired(other), null, String(other))  // Cek: parsePermissionRequired(other) sama dengan null
  }
})

// Skenario uji: sanitizeReleaseError: awalan sah dipertahankan, awalan dengan host rusak diganti pesan lama, teks lain apa adanya
test('sanitizeReleaseError: awalan sah dipertahankan, awalan dengan host rusak diganti pesan lama, teks lain apa adanya', () => {
  assert.equal(sanitizeReleaseError(EXTENSION_RELEASE_ERROR), EXTENSION_RELEASE_ERROR)  // Cek: sanitizeReleaseError(EXTENSION_RELEASE_ERROR) sama dengan EXTENSION_RELEASE_ERROR
  assert.equal(sanitizeReleaseError('permission_required:Dealls.COM — Izin'), 'permission_required:dealls.com — Izin')
  assert.equal(sanitizeReleaseError('permission_required:<b>x</b> — hai'), LEGACY_PERMISSION_TEXT)
  assert.equal(sanitizeReleaseError('permission_required'), LEGACY_PERMISSION_TEXT)  // Cek: sanitizeReleaseError('permission_required') sama dengan LEGACY_PERMISSION_TEXT
  assert.equal(sanitizeReleaseError('tab ditutup sebelum selesai'), 'tab ditutup sebelum selesai')
  assert.equal(sanitizeReleaseError('baris\nbaru\tdan   tab'), 'baris baru dan   tab')  // Cek: sanitizeReleaseError('baris\nbaru\tdan tab') sama dengan 'baris baru dan tab'
  assert.equal(sanitizeReleaseError('   '), null)  // Cek: sanitizeReleaseError(' ') sama dengan null
  assert.equal(sanitizeReleaseError(undefined), null)  // Cek: sanitizeReleaseError(undefined) sama dengan null
  assert.equal(sanitizeReleaseError('x'.repeat(500))!.length, 240)  // Cek: sanitizeReleaseError('x'.repeat(500))!.length sama dengan 240
})

// Skenario uji: describeExtensionWait: permission_required dengan host, no_extension_seen bila jatuh tempo terlewat >= 1 menit, selain itu kosong
test('describeExtensionWait: permission_required dengan host, no_extension_seen bila jatuh tempo terlewat >= 1 menit, selain itu kosong', () => {
  const now = NOW.getTime()  // Panggil NOW.getTime
  const base = { job_type: 'extension_apply', status: 'pending', scheduled_at: new Date(now + 30_000).toISOString() }

  assert.deepEqual(describeExtensionWait({ ...base, error_message: EXTENSION_RELEASE_ERROR }, now), {
    extension_wait_reason: 'permission_required',  // Field extension_wait_reason pada data uji
    extension_wait_host: 'dealls.com',
  })
  // Baris produksi lama: pesan lama, tanpa host.
  assert.deepEqual(describeExtensionWait({ ...base, error_message: LEGACY_PERMISSION_TEXT }, now), {
    extension_wait_reason: 'permission_required',
    extension_wait_host: null,
  })
  // Menunggu biasa (belum ada ekstensi yang menyentuh, belum lewat batas): bukan alasan apa pun.
  assert.deepEqual(describeExtensionWait({ ...base, error_message: null }, now), { extension_wait_reason: null, extension_wait_host: null })
  assert.deepEqual(describeExtensionWait({ ...base, error_message: 'Tab ditutup.' }, now), { extension_wait_reason: null, extension_wait_host: null })

  // Jatuh tempo terlewat NO_EXTENSION_SEEN_AFTER_MS (1 menit, REQ-056): tidak ada ekstensi aktif, dan itu menang atas pesan izin yang sudah basi.
  const overdue = new Date(now - NO_EXTENSION_SEEN_AFTER_MS).toISOString()
  assert.deepEqual(describeExtensionWait({ ...base, scheduled_at: overdue, error_message: null }, now), {
    extension_wait_reason: 'no_extension_seen',
    extension_wait_host: null,
  })
  assert.equal(describeExtensionWait({ ...base, scheduled_at: overdue, error_message: EXTENSION_RELEASE_ERROR }, now).extension_wait_reason, 'no_extension_seen')
  const justUnder = new Date(now - NO_EXTENSION_SEEN_AFTER_MS + 1000).toISOString()  // Buat objek Date
  assert.equal(describeExtensionWait({ ...base, scheduled_at: justUnder, error_message: null }, now).extension_wait_reason, null)

  // Bukan tugas ekstensi, bukan pending, atau data rusak: kosong.
  const none = { extension_wait_reason: null, extension_wait_host: null }
  assert.deepEqual(describeExtensionWait({ ...base, job_type: 'apply', error_message: EXTENSION_RELEASE_ERROR }, now), none)
  assert.deepEqual(describeExtensionWait({ ...base, status: 'processing', error_message: EXTENSION_RELEASE_ERROR }, now), none)
  assert.deepEqual(describeExtensionWait({ ...base, status: 'failed', scheduled_at: overdue }, now), none)
  assert.deepEqual(describeExtensionWait({ ...base, scheduled_at: 'bukan tanggal', error_message: null }, now), none)
  assert.deepEqual(describeExtensionWait(null, now), none)  // Cek: describeExtensionWait(null, now) berisi sama persis dengan none
})

async function setup() {  // Pembantu tes: fungsi setup
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    jobs: [{ id: JOB_ID, title: 'Backend Engineer', company: 'Acme ID', platform_source: 'dealls', external_url: 'https://dealls.com/loker/backend~acme', description: '' }],
    approval_requests: [{ id: APPROVAL_ID, user_id: USER_ID, job_id: JOB_ID, application_id: 'app-1', status: 'approved', apply_channel: 'extension', expires_at: FUTURE }],
    automation_queue: [
      {
        id: Q1,
        user_id: USER_ID,
        job_type: 'extension_apply',
        status: 'pending',
        priority: 0,
        retry_count: 0,
        max_retries: 3,
        scheduled_at: '2026-11-24T11:59:00Z',
        payload: { job_id: JOB_ID, approval_request_id: APPROVAL_ID, approved: true },
      },
    ],
  })
  const clock = { ms: NOW.getTime() }
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => clock.ms })  // Aplikasi ekstensi uji dengan database palsu
  const { token } = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()
  const post = (url: string, payload?: unknown) =>  // Pembantu tes: fungsi post
    app.inject({ method: 'POST', url: `/api/extension${url}`, headers: { authorization: `Bearer ${token}` }, payload: payload as any })
  return { store, clock, post }
}

// Skenario uji: release: kode permission_required dari ekstensi tersimpan sebagai awalan error_message tanpa menghitung retry, dan terbaca di respons
test('release: kode permission_required dari ekstensi tersimpan sebagai awalan error_message tanpa menghitung retry, dan terbaca di respons', async () => {
  const { store, clock, post } = await setup()  // Panggil setup
  const claim = await post('/jobs/claim')  // Panggil post
  assert.equal(claim.statusCode, 200)  // Cek: claim.statusCode sama dengan 200
  const lease = claim.json().job.lease_id  // Panggil claim.json

  const res = await post(`/jobs/${Q1}/release`, { lease_id: lease, countRetry: false, delaySeconds: 30, error: EXTENSION_RELEASE_ERROR })  // Panggil post
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.equal(res.json().status, 'pending')  // Cek: res.json().status sama dengan 'pending'
  assert.equal(res.json().retryCount, 0)  // Cek: res.json().retryCount sama dengan 0
  assert.equal(res.json().extension_wait_reason, 'permission_required')  // Cek: res.json().extension_wait_reason sama dengan 'permission_required'
  assert.equal(res.json().extension_wait_host, 'dealls.com')  // Cek: res.json().extension_wait_host sama dengan 'dealls.com'

  const row = store.tables.automation_queue[0]
  assert.equal(row.status, 'pending')  // Cek: row.status sama dengan 'pending'
  assert.equal(row.error_message, EXTENSION_RELEASE_ERROR)  // Cek: row.error_message sama dengan EXTENSION_RELEASE_ERROR
  assert.equal(row.scheduled_at, new Date(clock.ms + 30_000).toISOString())  // Cek: row.scheduled_at sama dengan new Date(clock.ms + 30_000).toISOString()
  assert.equal(row.claimed_by, null)  // Cek: row.claimed_by sama dengan null
  // Baris yang dibaca web app memberi alasan yang sama.
  assert.deepEqual(describeExtensionWait(row, clock.ms), { extension_wait_reason: 'permission_required', extension_wait_host: 'dealls.com' })
})

// Skenario uji: release: awalan dengan host rusak tidak tersimpan; teks biasa dan tanpa error tetap seperti semula
test('release: awalan dengan host rusak tidak tersimpan; teks biasa dan tanpa error tetap seperti semula', async () => {
  const { store, post } = await setup()  // Panggil setup
  const lease = (await post('/jobs/claim')).json().job.lease_id
  const bad = await post(`/jobs/${Q1}/release`, { lease_id: lease, delaySeconds: 0, error: 'permission_required:<img src=x onerror=1> — hai' })  // Panggil post
  assert.equal(bad.statusCode, 200)  // Cek: bad.statusCode sama dengan 200
  assert.equal(store.tables.automation_queue[0].error_message, LEGACY_PERMISSION_TEXT)  // Cek: store.tables.automation_queue[0].error_message sama dengan LEGACY_PERMISSION_TEXT
  assert.equal(bad.json().extension_wait_host, null)  // Cek: bad.json().extension_wait_host sama dengan null
  assert.equal(bad.json().extension_wait_reason, 'permission_required')  // Cek: bad.json().extension_wait_reason sama dengan 'permission_required'

  const lease2 = (await post('/jobs/claim')).json().job.lease_id
  const plain = await post(`/jobs/${Q1}/release`, { lease_id: lease2, delaySeconds: 0, error: 'tab ditutup sebelum selesai' })  // Panggil post
  assert.equal(plain.statusCode, 200)  // Cek: plain.statusCode sama dengan 200
  assert.equal(store.tables.automation_queue[0].error_message, 'tab ditutup sebelum selesai')  // Cek: store.tables.automation_queue[0].error_message sama dengan 'tab ditutup sebelum selesai'
  assert.equal(plain.json().extension_wait_reason, null)  // Cek: plain.json().extension_wait_reason sama dengan null

  const lease3 = (await post('/jobs/claim')).json().job.lease_id
  await post(`/jobs/${Q1}/release`, { lease_id: lease3, delaySeconds: 0 })  // Panggil post
  assert.equal(store.tables.automation_queue[0].error_message, null)  // Cek: store.tables.automation_queue[0].error_message sama dengan null
})
