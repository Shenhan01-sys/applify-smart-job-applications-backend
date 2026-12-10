// Berkas tes ini menguji: api/routes/approval.js. Isinya 5 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: route dites lewat app.inject (permintaan HTTP palsu tanpa jaringan).
// Jalankan: npx tsx --test tests/gel5-approval-private-job.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import { describe, it } from 'node:test'  // Impor describe, it dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import Fastify from 'fastify'  // Impor Fastify dari fastify
import { approvalRoutes } from '../api/routes/approval.js'  // Impor approvalRoutes dari ../api/routes/approval.js

function buildApp(db: any, userId = 'user-a') {  // Pembantu tes: fungsi buildApp
  const app = Fastify({ logger: false })  // Panggil Fastify
  app.addHook('preHandler', async (req) => {  // Pengganti middleware auth untuk tes ini
    ;(req as any).user = { id: userId, email: `${userId}@example.id` }  // Ganti req.user dengan versi palsu (mock)
  })
  return app.register(approvalRoutes, {  // Daftarkan route persetujuan dengan database palsu
    prefix: '/api/approvals',  // Field prefix pada data uji
    db,
    guard: { checkActionRateLimit: async () => {} },  // Field guard pada data uji
  }).then(() => app)
}

function makeDb(opts: {  // Pembantu tes: fungsi makeDb
  jobRow?: Record<string, any> | null
  missingColMode?: 'error' | 'throw' | null
}) {
  let insertedApproval = false  // Variabel penampung insertedApproval
  return {
    get insertedApproval() {
      return insertedApproval
    },
    from(table: string) {
      if (table === 'jobs') {
        return {
          select(cols: string) {
            const asksVisibility = /visibility|created_by/.test(cols)
            if (asksVisibility && opts.missingColMode === 'throw') {
              throw new Error('column jobs.visibility does not exist')
            }
            return {
              eq() {
                return {
                  maybeSingle: async () => {
                    if (asksVisibility && opts.missingColMode === 'error') {
                      return { data: null, error: { code: '42703', message: 'column jobs.visibility does not exist' } }
                    }
                    return { data: opts.jobRow ?? null, error: null }
                  },
                }
              },
            }
          },
        }
      }
      if (table === 'profiles') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { resume_url: null }, error: null }),  // Field maybeSingle pada data uji
            }),
          }),
        }
      }
      if (table === 'approval_requests') {
        return {
          insert(row: any) {
            insertedApproval = true
            return {
              select: async () => ({ data: [{ id: 'apr-new-1', ...row }], error: null }),  // Field select pada data uji
            }
          },
        }
      }
      return {
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),  // Field select pada data uji
      }
    },
  }
}

// Kelompok tes: Prioritas Tinggi Gelombang 5: POST /api/approvals kepemilikan lowongan privat
describe('Prioritas Tinggi Gelombang 5: POST /api/approvals kepemilikan lowongan privat', () => {
  const payload = {
    job_id: 'job-1',  // Field job_id pada data uji
    job_title: 'Frontend Engineer',  // Field job_title pada data uji
    company: 'PT Privat',  // Field company pada data uji
    platform: 'off_portal_poster',  // Field platform pada data uji
    cover_letter: 'Surat lamaran lengkap untuk posisi ini.',  // Field cover_letter pada data uji
    answers: [{ question: 'Nama', answer: 'Budi', confidence: 1 }],  // Field answers pada data uji
  }

  // Skenario uji: mengembalikan 404 saat pengguna lain mencoba membuat approval untuk lowongan privat
  it('mengembalikan 404 saat pengguna lain mencoba membuat approval untuk lowongan privat', async () => {
    const db = makeDb({ jobRow: { id: 'job-1', visibility: 'private', created_by: 'user-owner' } })  // Siapkan database palsu di memori
    const app = await buildApp(db, 'user-other')  // Bangun aplikasi Fastify uji
    const res = await app.inject({ method: 'POST', url: '/api/approvals', payload })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    assert.equal(res.statusCode, 404)  // Cek: res.statusCode sama dengan 404
    assert.equal(db.insertedApproval, false)  // Cek: db.insertedApproval sama dengan false
    await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
  })

  // Skenario uji: mengizinkan pemilik membuat approval untuk lowongan privat miliknya sendiri
  it('mengizinkan pemilik membuat approval untuk lowongan privat miliknya sendiri', async () => {
    const db = makeDb({ jobRow: { id: 'job-1', visibility: 'private', created_by: 'user-owner' } })  // Siapkan database palsu di memori
    const app = await buildApp(db, 'user-owner')  // Bangun aplikasi Fastify uji
    const res = await app.inject({ method: 'POST', url: '/api/approvals', payload })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
    assert.equal(db.insertedApproval, true)  // Cek: db.insertedApproval sama dengan true
    await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
  })

  // Skenario uji: mengizinkan pembuatan approval untuk lowongan publik
  it('mengizinkan pembuatan approval untuk lowongan publik', async () => {
    const db = makeDb({ jobRow: { id: 'job-1', visibility: 'public', created_by: null } })  // Siapkan database palsu di memori
    const app = await buildApp(db, 'user-any')  // Bangun aplikasi Fastify uji
    const res = await app.inject({ method: 'POST', url: '/api/approvals', payload })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
    assert.equal(db.insertedApproval, true)  // Cek: db.insertedApproval sama dengan true
    await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
  })

  // Skenario uji: tetap berjalan sebelum kolom visibility dan created_by ada di DB (galat objek maupun lemparan)
  it('tetap berjalan sebelum kolom visibility dan created_by ada di DB (galat objek maupun lemparan)', async () => {
    for (const mode of ['error', 'throw'] as const) {  // Ulangi untuk tiap data uji
      const db = makeDb({ jobRow: { id: 'job-1' }, missingColMode: mode })  // Siapkan database palsu di memori
      const app = await buildApp(db, 'user-any')  // Bangun aplikasi Fastify uji
      const res = await app.inject({ method: 'POST', url: '/api/approvals', payload })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
      assert.equal(res.statusCode, 200, `mode ${mode} harus tetap 200 pra-migrasi`)  // Cek: res.statusCode sama dengan 200
      assert.equal(db.insertedApproval, true)  // Cek: db.insertedApproval sama dengan true
      await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
    }
  })
})

// Kelompok tes: Lapisan kedua: POST /api/approvals/:id/approve menolak persetujuan untuk lowongan privat milik orang lain
describe('Lapisan kedua: POST /api/approvals/:id/approve menolak persetujuan untuk lowongan privat milik orang lain', () => {
  function approveDb(jobRow: Record<string, any>) {  // Pembantu tes: fungsi approveDb
    let approvalWrites = 0  // Variabel penampung approvalWrites
    const approval = {
      id: '11111111-1111-4111-8111-111111111111',  // Field id pada data uji
      user_id: 'user-other',  // Field user_id pada data uji
      job_id: 'job-1',  // Field job_id pada data uji
      status: 'pending',  // Field status pada data uji
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),  // Field expires_at pada data uji
    }
    return {
      get approvalWrites() {
        return approvalWrites
      },
      from(table: string) {
        if (table === 'approval_requests') {
          const chain: any = {
            select: () => chain,  // Field select pada data uji
            eq: () => chain,  // Field eq pada data uji
            single: async () => ({ data: approval, error: null }),  // Field single pada data uji
            update: () => {
              approvalWrites++
              return chain
            },
          }
          return chain
        }
        if (table === 'jobs') {
          return {
            select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: jobRow, error: null }) }) }),  // Field select pada data uji
          }
        }
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }
      },
    }
  }

  // Skenario uji: approval yang disisipkan langsung lewat RLS untuk lowongan privat orang lain: 404 dan baris tidak diubah
  it('approval yang disisipkan langsung lewat RLS untuk lowongan privat orang lain: 404 dan baris tidak diubah', async () => {
    const db = approveDb({ id: 'job-1', visibility: 'private', created_by: 'user-owner' })  // Siapkan database palsu di memori
    const app = await buildApp(db, 'user-other')  // Bangun aplikasi Fastify uji
    const res = await app.inject({ method: 'POST', url: '/api/approvals/11111111-1111-4111-8111-111111111111/approve', payload: {} })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    assert.equal(res.statusCode, 404)  // Cek: res.statusCode sama dengan 404
    assert.match(res.body, /Job not found/)  // Cek: res.body cocok dengan pola /Job not found/
    assert.equal(db.approvalWrites, 0)  // Cek: db.approvalWrites sama dengan 0
    await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
  })
})
