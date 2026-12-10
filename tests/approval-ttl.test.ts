// Tes integrasi untuk masa berlaku persetujuan (APPROVAL_TTL_MS = 24 jam) di api/routes/approval.ts: persetujuan baru kedaluwarsa dalam 24 jam, dan persetujuan kedaluwarsa tidak boleh disetujui atau diantrekan.
// Antrean dipalsukan (hanya mencatat id), database dengan FakeDb. Padanan Laravel: feature test dengan Carbon::setTestNow. Jalankan: npx tsx --test tests/approval-ttl.test.ts
import { test } from 'node:test'  // node:test (padanan PHPUnit)
import assert from 'node:assert/strict'  // Pengecekan strict
import Fastify from 'fastify'  // Fastify tanpa server asli
import { APPROVAL_TTL_MS, approvalRoutes } from '../api/routes/approval.js'  // Konstanta 24 jam dan plugin route
import { FakeDb } from './helpers/fakeDb.js'  // Database palsu

const U1 = '11111111-1111-4111-8111-111111111111'  // Pengguna uji
const J1 = '22222222-2222-4222-8222-222222222222'  // Lowongan uji
const APR_VALID = '33333333-3333-4333-8333-333333333333'  // Persetujuan yang masih berlaku
const APR_EXPIRED = '44444444-4444-4444-8444-444444444444'  // Persetujuan kedaluwarsa (jalur worker)
const APR_EXPIRED_EXT = '55555555-5555-4555-8555-555555555555'  // Persetujuan kedaluwarsa (jalur ekstensi)

async function buildApp(db: FakeDb, queuedJobs: string[] = []) {  // Membangun app; queuedJobs mencatat id yang diantrekan
  const app = Fastify({ logger: false })  // Aplikasi Fastify
  app.addHook('preHandler', async (req: any) => {  // Pengganti middleware auth
    req.user = { id: U1, email: 'uji@example.id' }  // Pengguna uji
  })
  const fakeQueue: any = {  // Antrean palsu
    addApprovedApplyJob: async (_uid: string, approvalId: string) => {  // Antre worker
      queuedJobs.push(approvalId)  // Catat id
      return { id: `q-${approvalId}` }  // Kembalikan id palsu
    },
    addApprovedExtensionApplyJob: async (_uid: string, approvalId: string) => {  // Antre ekstensi
      queuedJobs.push(approvalId)  // Catat id
      return { id: `q-ext-${approvalId}` }  // Kembalikan id palsu
    },
  }
  await app.register(approvalRoutes, {  // Daftarkan route
    prefix: '/api/approvals',
    db,  // Database palsu
    queue: fakeQueue,  // Antrean palsu
    guard: { checkActionRateLimit: async () => {} },  // Pembatas laju selalu lolos
  })
  return app  // Kembalikan app
}

test('APPROVAL_TTL_MS: POST /api/approvals menetapkan expires_at 24 jam ke depan', async () => {  // Tes: POST /api/approvals menetapkan expires_at 24 jam ke depan
  assert.equal(APPROVAL_TTL_MS, 24 * 60 * 60 * 1000)  // Konstanta sama dengan 24 jam
  const db = new FakeDb({  // Data awal
    jobs: [{ id: J1, title: 'Backend Engineer', company: 'PT Uji', external_url: 'https://boards.greenhouse.io/acme/jobs/1', visibility: 'public' }],
    approval_requests: [],  // Belum ada persetujuan
  })
  const app = await buildApp(db)  // Bangun app

  const before = Date.now()  // Catat waktu sebelum
  const res = await app.inject({  // Buat persetujuan
    method: 'POST',
    url: '/api/approvals',
    payload: { job_id: J1, job_title: 'Backend Engineer', company: 'PT Uji', platform: 'greenhouse', cover_letter: 'Surat lengkap.' },
  })
  const after = Date.now()  // Catat waktu sesudah

  assert.equal(res.statusCode, 200)  // 200
  const expiresMs = Date.parse(res.json().expires_at)  // Waktu kedaluwarsa di respons
  assert.ok(expiresMs >= before + APPROVAL_TTL_MS - 1000 && expiresMs <= after + APPROVAL_TTL_MS + 1000, 'expires_at harus 24 jam, bukan 1 jam')  // Berada dalam jendela before+24 jam sampai after+24 jam (toleransi 1 detik)
  await app.close()  // Tutup app
})

test('APPROVAL_TTL_MS: approve lolos saat belum kedaluwarsa, tetapi ditolak 410 dan ditandai expired setelah lewat batas 24 jam', async () => {  // Tes: approve lolos saat belum kedaluwarsa, ditolak 410 dan ditandai expired sesudahnya; jalur ekstensi juga 410
  const now = Date.now()  // Waktu sekarang
  const queued: string[] = []  // Daftar id yang diantrekan
  const db = new FakeDb({  // Data awal
    jobs: [{ id: J1, title: 'Backend Engineer', company: 'PT Uji', external_url: 'https://boards.greenhouse.io/acme/jobs/1', visibility: 'public' }],
    approval_requests: [  // Tiga persetujuan
      { id: APR_VALID, user_id: U1, job_id: J1, job_title: 'Backend Engineer', company: 'PT Uji', platform: 'greenhouse', status: 'pending', expires_at: new Date(now + 60_000).toISOString() },
      { id: APR_EXPIRED, user_id: U1, job_id: J1, job_title: 'Backend Engineer', company: 'PT Uji', platform: 'greenhouse', status: 'pending', expires_at: new Date(now - 10_000).toISOString() },
      { id: APR_EXPIRED_EXT, user_id: U1, job_id: J1, job_title: 'Backend Engineer', company: 'PT Uji', platform: 'greenhouse', status: 'approved', expires_at: new Date(now - 10_000).toISOString() },
    ],
  })
  const app = await buildApp(db, queued)  // Bangun app

  const okRes = await app.inject({ method: 'POST', url: `/api/approvals/${APR_VALID}/approve`, payload: {} })  // Setujui yang masih berlaku
  assert.equal(okRes.statusCode, 200)  // 200
  assert.deepEqual(queued, [APR_VALID])  // Diantrekan
  assert.equal(db.tables.approval_requests.find((r) => r.id === APR_VALID)?.status, 'approved')  // Status approved

  const expRes = await app.inject({ method: 'POST', url: `/api/approvals/${APR_EXPIRED}/approve`, payload: {} })  // Setujui yang kedaluwarsa
  assert.equal(expRes.statusCode, 410)  // 410 Gone
  assert.deepEqual(queued, [APR_VALID], 'persetujuan kedaluwarsa tidak boleh diantrekan')  // Tidak diantrekan
  assert.equal(db.tables.approval_requests.find((r) => r.id === APR_EXPIRED)?.status, 'expired')  // Ditandai expired

  const expConsent = await app.inject({ method: 'POST', url: `/api/approvals/${APR_EXPIRED_EXT}/extension-consent`, payload: {} })  // Izin ekstensi untuk yang kedaluwarsa
  assert.equal(expConsent.statusCode, 410)  // 410
  assert.equal(expConsent.json().code, 'approval_expired')  // Kode approval_expired
  assert.deepEqual(queued, [APR_VALID])  // Tetap tidak diantrekan

  await app.close()  // Tutup app
})
