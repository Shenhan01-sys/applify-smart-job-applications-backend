// Tes integrasi: CV di persetujuan harus diselaraskan dengan CV terbaru di profil sebelum diantrekan (services/resume-file.service.ts, services/queue-guard.ts, services/queue.service.ts, api/routes/approval.ts).
// Bug yang dicegah: pengguna mengganti atau menghapus CV di profil, tetapi lamaran lama masih memakai tautan CV usang atau lama.
// Storage Supabase dipalsukan lewat withStorage (createSignedUrl palsu). Database dengan FakeDb. Padanan Laravel: Storage::fake() dan RefreshDatabase. Jalankan: npx tsx --test tests/approval-resume-sync.test.ts
import test from 'node:test'  // node:test default export
import assert from 'node:assert/strict'  // Pengecekan strict
import Fastify from 'fastify'  // Fastify tanpa server asli
import { FakeDb } from './helpers/fakeDb.ts'  // Database palsu di memori
import { approvalRoutes } from '../api/routes/approval.js'  // Plugin route persetujuan
import { MissingCvUnconfirmedError, guardQueuePayload, requireApprovedRow } from '../services/queue-guard.ts'  // Galat CV belum dikonfirmasi, penjaga payload, dan pengambil persetujuan approved
import { QueueService } from '../services/queue.service.ts'  // Layanan antrean asli
import { currentResumeUrlForApproval, resumePathFromSignedUrl } from '../services/resume-file.service.ts'  // Mengambil path CV dari URL bertanda tangan dan menghitung URL CV terkini

/**
 * BS-U4-01 (audit 26 November 2026): CV pada approval_requests dibekukan saat draf diajukan, sedangkan CV profil
 * bisa diganti atau dihapus sesudahnya. Persetujuan, antrean email, dan antrean worker harus memakai CV profil saat ini.
 */

const U = '11111111-1111-4111-8111-111111111111'  // ID pengguna uji
const JOB_ID = '22222222-2222-4222-8222-222222222222'  // ID lowongan uji
const APPROVAL_ID = '44444444-4444-4444-8444-444444444444'  // ID persetujuan uji
const NOW = new Date('2026-11-26T10:00:00.000Z')  // Waktu acuan tetap
const FUTURE = '2026-11-26T20:00:00.000Z'  // Kedaluwarsa nanti hari itu

const signedUrl = (path: string) => `https://x.supabase.co/storage/v1/object/sign/resumes/${path}?token=t`  // Pembuat URL bertanda tangan palsu
const OLD_PATH = `${U}/cv-1.pdf`  // Path CV lama
const NEW_PATH = `${U}/cv-2.pdf`  // Path CV baru

function withStorage<T extends FakeDb>(db: T, sign: (path: string) => any = (p) => ({ data: { signedUrl: signedUrl(p) }, error: null })) {  // Menempelkan storage palsu ke database uji; sign menentukan hasil tanda tangan
  const calls: string[] = []  // Catatan path yang ditandatangani
  ;(db as any).storage = {  // Pasang storage palsu
    from: (_bucket: string) => ({  // Bucket dipilih
      createSignedUrl: async (path: string) => {  // Pengganti createSignedUrl asli
        calls.push(path)  // Catat path yang diminta
        return sign(path)  // Kembalikan hasil palsu
      },
    }),
  }
  return calls  // Kembalikan catatan agar tes bisa memeriksa
}

function approval(over: Record<string, any> = {}) {  // Pembuat baris persetujuan uji (fixture)
  return {
    id: APPROVAL_ID,
    user_id: U,
    job_id: JOB_ID,
    application_id: null,
    status: 'approved',  // Status approved
    expires_at: FUTURE,
    resume_url: signedUrl(OLD_PATH),  // URL CV lama
    ...over,
  }
}

test('resumePathFromSignedUrl: mengambil path CV milik pengguna dari URL bertanda tangan, selain itu null', () => {  // Tes: path CV pengguna diambil dari URL bertanda tangan; selain itu null (mencegah path orang lain)
  assert.equal(resumePathFromSignedUrl(signedUrl(OLD_PATH), U), OLD_PATH)  // URL sah menghasilkan path
  assert.equal(  // URL bentuk lain tetap sah
    resumePathFromSignedUrl(`https://x.supabase.co/storage/v1/object/authenticated/resumes/${OLD_PATH}`, U),
    OLD_PATH
  )
  for (const bad of [  // Daftar URL yang harus ditolak
    null,  // null
    undefined,
    '',
    'bukan-url',
    'https://x.supabase.co/storage/v1/object/sign/resumes/orang-lain/cv.pdf?token=t',  // Path milik pengguna lain
    `https://x.supabase.co/storage/v1/object/sign/resumes/${U}/sub/cv.pdf?token=t`,  // Sub-folder tidak diizinkan
    `https://x.supabase.co/storage/v1/object/sign/lain/${OLD_PATH}?token=t`,  // Bucket salah
    `https://x.supabase.co/storage/v1/object/sign/resumes/${U}/cv.exe?token=t`,  // Ekstensi bukan pdf atau dokumen CV
  ]) {
    assert.equal(resumePathFromSignedUrl(bad, U), null, String(bad))  // Semua menghasilkan null
  }
})

test('currentResumeUrlForApproval: CV profil sama dengan CV persetujuan tidak ditandatangani ulang', async () => {  // Tes: CV profil sama dengan CV persetujuan tidak ditandatangani ulang (hemat panggilan Storage)
  const db = new FakeDb({ profiles: [{ id: U, resume_url: OLD_PATH }] })  // Profil punya path lama
  const calls = withStorage(db)  // Pasang storage palsu
  const out = await currentResumeUrlForApproval(db as any, U, signedUrl(OLD_PATH))  // Hitung URL terkini
  assert.deepEqual(out, { url: signedUrl(OLD_PATH), changed: false })  // URL tetap dan changed false
  assert.equal(calls.length, 0)  // Storage tidak dipanggil
})

test('currentResumeUrlForApproval: profil punya CV baru, URL persetujuan diganti dengan URL CV profil', async () => {  // Tes: profil punya CV baru, URL persetujuan diganti dengan URL CV profil
  const db = new FakeDb({ profiles: [{ id: U, resume_url: NEW_PATH }] })  // Profil punya path baru
  const calls = withStorage(db)  // Pasang storage palsu
  const out = await currentResumeUrlForApproval(db as any, U, signedUrl(OLD_PATH))  // Hitung URL terkini
  assert.deepEqual(out, { url: signedUrl(NEW_PATH), changed: true })  // URL baru dan changed true
  assert.deepEqual(calls, [NEW_PATH])  // Storage dipanggil sekali untuk path baru
})

test('currentResumeUrlForApproval: persetujuan tanpa CV tetapi profil sudah punya CV, URL terisi', async () => {  // Tes: persetujuan tanpa CV tetapi profil punya CV, URL terisi
  const db = new FakeDb({ profiles: [{ id: U, resume_url: NEW_PATH }] })  // Profil punya path baru
  withStorage(db)  // Pasang storage palsu
  assert.deepEqual(await currentResumeUrlForApproval(db as any, U, null), { url: signedUrl(NEW_PATH), changed: true })  // URL terisi dari profil
})

test('currentResumeUrlForApproval: CV profil dihapus, URL persetujuan dikosongkan karena objeknya sudah hilang', async () => {  // Tes: CV profil dihapus, URL persetujuan dikosongkan karena objeknya sudah hilang
  const db = new FakeDb({ profiles: [{ id: U, resume_url: null }] })  // Profil tanpa CV
  const calls = withStorage(db)  // Pasang storage palsu
  assert.deepEqual(await currentResumeUrlForApproval(db as any, U, signedUrl(OLD_PATH)), { url: null, changed: true })  // URL lama dikosongkan
  assert.deepEqual(await currentResumeUrlForApproval(db as any, U, null), { url: null, changed: false })  // Tanpa URL juga tetap kosong
  assert.equal(calls.length, 0)  // Storage tidak dipanggil
})

test('currentResumeUrlForApproval: galat sementara (baca profil atau tanda tangan gagal) tidak menghapus CV persetujuan', async () => {  // Tes: galat sementara tidak menghapus CV; URL lama dipertahankan
  const unreadable = new FakeDb({ profiles: [{ id: U, resume_url: NEW_PATH }] })  // Profil tidak terbaca
  withStorage(unreadable)  // Pasang storage palsu
  unreadable.failOn('profiles', 'select')  // Paksa baca profil gagal
  assert.deepEqual(await currentResumeUrlForApproval(unreadable as any, U, signedUrl(OLD_PATH)), { url: signedUrl(OLD_PATH), changed: false })  // URL lama dipertahankan

  const noProfile = new FakeDb()  // Tanpa profil sama sekali
  withStorage(noProfile)  // Pasang storage palsu
  assert.deepEqual(await currentResumeUrlForApproval(noProfile as any, U, signedUrl(OLD_PATH)), { url: signedUrl(OLD_PATH), changed: false })  // URL lama dipertahankan

  for (const sign of [  // Tiga cara tanda tangan gagal
    () => ({ data: null, error: { message: 'Object not found' } }),  // Objek tidak ditemukan
    () => ({ data: { signedUrl: 'http://x/cv.pdf' }, error: null }),  // URL tidak aman (http)
    () => {  // Melempar galat jaringan
      throw new Error('net')
    },
  ]) {
    const db = new FakeDb({ profiles: [{ id: U, resume_url: NEW_PATH }] })  // Profil punya CV baru
    withStorage(db, sign)  // Tanda tangan gagal
    assert.deepEqual(await currentResumeUrlForApproval(db as any, U, signedUrl(OLD_PATH)), { url: signedUrl(OLD_PATH), changed: false })  // URL lama dipertahankan
  }
})

test('requireApprovedRow: CV profil yang berganti ditulis ke baris persetujuan sebelum diantrekan', async () => {  // Tes: CV profil yang berganti ditulis ke baris persetujuan sebelum diantrekan
  const db = new FakeDb({ profiles: [{ id: U, resume_url: NEW_PATH }], approval_requests: [approval()] })  // Data awal
  withStorage(db)  // Pasang storage palsu
  const row = await requireApprovedRow(db, U, APPROVAL_ID, NOW)  // Ambil persetujuan approved
  assert.equal(row.resume_url, signedUrl(NEW_PATH))  // URL di baris sudah baru
  assert.equal(db.rows('approval_requests')[0].resume_url, signedUrl(NEW_PATH))  // URL di DB ikut baru
})

test('requireApprovedRow: gagal menyimpan CV terbaru tidak menggagalkan antrean dan nilai lama tetap dipakai', async () => {  // Tes: gagal menyimpan CV terbaru tidak menggagalkan antrean; nilai lama tetap dipakai
  const db = new FakeDb({ profiles: [{ id: U, resume_url: NEW_PATH }], approval_requests: [approval()] })  // Data awal
  withStorage(db)  // Pasang storage palsu
  db.failOn('approval_requests', 'update')  // Paksa update persetujuan gagal
  const row = await requireApprovedRow(db, U, APPROVAL_ID, NOW)  // Ambil persetujuan approved
  assert.equal(row.resume_url, signedUrl(OLD_PATH))  // Nilai lama tetap
})

test('guardQueuePayload: email_apply memakai CV baru di profil walau persetujuan lama tanpa CV, tanpa 409', async () => {  // Tes: email_apply memakai CV baru di profil walau persetujuan lama tanpa CV, tanpa 409
  const db = new FakeDb({ profiles: [{ id: U, resume_url: NEW_PATH }], approval_requests: [approval({ resume_url: null })] })  // Data awal
  withStorage(db)  // Pasang storage palsu
  const out = await guardQueuePayload(db, U, 'email_apply', { approval_request_id: APPROVAL_ID, apply_email: 'hr@x.test' }, NOW)  // Jalankan penjaga payload
  assert.equal(out.approved, true)  // Disetujui
  assert.equal('allow_without_cv' in out, false)  // Tidak ada tanda allow_without_cv
  assert.equal(db.rows('approval_requests')[0].resume_url, signedUrl(NEW_PATH))  // CV di DB diperbarui
})

test('guardQueuePayload: email_apply sesudah CV profil dihapus ditolak 409 missing_cv_unconfirmed, bukan dikirim dengan URL mati', async () => {  // Tes: email_apply sesudah CV profil dihapus ditolak 409 missing_cv_unconfirmed, kecuali pengguna mengonfirmasi
  const db = new FakeDb({ profiles: [{ id: U, resume_url: null }], approval_requests: [approval()] })  // Profil tanpa CV
  withStorage(db)  // Pasang storage palsu
  await assert.rejects(  // Harus ditolak
    guardQueuePayload(db, U, 'email_apply', { approval_request_id: APPROVAL_ID, apply_email: 'hr@x.test' }, NOW),  // Jalankan penjaga payload
    MissingCvUnconfirmedError  // Dengan galat CV belum dikonfirmasi
  )
  assert.equal(db.rows('approval_requests')[0].resume_url, null)  // URL di DB dikosongkan
  const confirmed = await guardQueuePayload(  // Dengan konfirmasi pengguna
    db,
    U,
    'email_apply',
    { approval_request_id: APPROVAL_ID, apply_email: 'hr@x.test', allow_without_cv: true },
    NOW
  )
  assert.equal(confirmed.allow_without_cv, true)  // Lolos dengan allow_without_cv
})

test('QueueService.addApprovedApplyJob: antrean worker memakai persetujuan yang CV-nya sudah diselaraskan', async () => {  // Tes: antrean worker memakai persetujuan yang CV-nya sudah diselaraskan
  const db = new FakeDb({  // Data awal
    profiles: [{ id: U, resume_url: NEW_PATH }],
    approval_requests: [approval({ expires_at: new Date(Date.now() + 3_600_000).toISOString() })],
    jobs: [{ id: JOB_ID, title: 'Backend', platform_source: 'greenhouse' }],
  })
  withStorage(db)  // Pasang storage palsu
  const queue = new QueueService(db as any)  // Antrean asli
  await queue.addApprovedApplyJob(U, APPROVAL_ID)  // Antre pekerjaan apply
  assert.equal(db.rows('approval_requests')[0].resume_url, signedUrl(NEW_PATH))  // CV di baris sudah baru
  assert.equal(db.rows('automation_queue').length, 1)  // Satu baris antrean
})

async function approveRoute(db: FakeDb) {  // Pembantu: jalankan POST approve dengan antrean palsu
  const queued: string[] = []  // Daftar persetujuan yang diantrekan
  const queue = {  // Antrean palsu
    async addApprovedApplyJob(_userId: string, approvalId: string) {  // Antre worker
      queued.push(approvalId)  // Catat id
      return { id: 'q-1' }  // Kembalikan id palsu
    },
    async addApprovedExtensionApplyJob(_userId: string, approvalId: string) {  // Antre ekstensi
      queued.push(approvalId)  // Catat id
      return { id: 'q-2' }  // Kembalikan id palsu
    },
  }
  const app = Fastify()  // Aplikasi Fastify
  app.addHook('preHandler', async (req: any) => {  // Pengganti middleware auth
    req.user = { id: U }  // Pengguna uji
  })
  await app.register(approvalRoutes, {  // Daftarkan route
    prefix: '/api/approvals',  // Prefix route
    db: db as any,  // Database palsu
    queue: queue as any,  // Antrean palsu
    guard: { checkActionRateLimit: async () => {} },  // Pembatas laju selalu lolos
  })
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL_ID}/approve`, payload: {} })  // Kirim permintaan Setujui
  await app.close()  // Tutup app
  return { res, queued }  // Kembalikan respons dan antrean
}

function approveDb(resumeUrl: string | null, profileResume: string | null) {  // Pembuat database untuk uji route approve
  const db = new FakeDb({  // Data awal
    profiles: [{ id: U, resume_url: profileResume }],  // Profil dengan CV tertentu
    jobs: [{ id: JOB_ID, title: 'Backend', company: 'PT Contoh', platform_source: 'greenhouse', external_url: 'https://boards.greenhouse.io/acme/jobs/1', description: 'Apply via Greenhouse' }],
    approval_requests: [approval({ status: 'pending', resume_url: resumeUrl, expires_at: new Date(Date.now() + 3_600_000).toISOString(), job_title: 'Backend', company: 'PT Contoh', platform: 'greenhouse' })],
    user_automation_settings: [{ id: 's1', user_id: U, extension_auto_use: true }],
  })
  withStorage(db)  // Pasang storage palsu
  return db  // Kembalikan database
}

test('POST /:id/approve: CV profil yang sudah berganti disegarkan pada baris persetujuan saat disetujui', async () => {  // Tes: Setujui menyegarkan CV usang pada baris persetujuan
  const db = approveDb(signedUrl(OLD_PATH), NEW_PATH)  // Data awal: CV lama di persetujuan, CV baru di profil
  const { res } = await approveRoute(db)  // Setujui
  assert.equal(res.statusCode, 200)  // 200
  const row = db.rows('approval_requests')[0]  // Baris persetujuan
  assert.equal(row.status, 'approved')  // Status approved
  assert.equal(row.resume_url, signedUrl(NEW_PATH))  // CV sudah baru
})

test('POST /:id/approve: CV profil sudah dihapus mengosongkan resume_url persetujuan, dan CV yang sama tidak ditulis ulang', async () => {  // Tes: CV profil dihapus mengosongkan resume_url; CV yang sama tidak ditulis ulang
  const removed = approveDb(signedUrl(OLD_PATH), null)  // Profil tanpa CV
  assert.equal((await approveRoute(removed)).res.statusCode, 200)  // 200
  assert.equal(removed.rows('approval_requests')[0].resume_url, null)  // resume_url kosong

  const same = approveDb(signedUrl(OLD_PATH), OLD_PATH)  // Profil dengan CV yang sama
  assert.equal((await approveRoute(same)).res.statusCode, 200)  // 200
  assert.equal(same.rows('approval_requests')[0].resume_url, signedUrl(OLD_PATH))  // resume_url tetap
  const patches = same.writes.filter((w) => w.table === 'approval_requests' && w.op === 'update')  // Tulisan update ke persetujuan
  assert.ok(patches.every((w) => !('resume_url' in (w.payload ?? {}))), 'tidak menulis resume_url bila CV tidak berubah')  // Tidak ada tulisan resume_url bila CV tidak berubah
})
