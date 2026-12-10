// Berkas tes ini menguji: services/extension-file-targets.js, services/extension-planner.js, api/routes/sessions.js, api/routes/approval.js. Isinya 3 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: route dites lewat app.inject (permintaan HTTP palsu tanpa jaringan).
// Jalankan: npx tsx --test tests/gel5-security-p1.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import { describe, it } from 'node:test'  // Impor describe, it dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import Fastify from 'fastify'  // Impor Fastify dari fastify
import { planFileTargets } from '../services/extension-file-targets.js'  // Impor planFileTargets dari ../services/extension-file-targets.js
import { sanitizeExtensionControls } from '../services/extension-planner.js'  // Impor sanitizeExtensionControls dari ../services/extension-planner.js
import { sessionRoutes } from '../api/routes/sessions.js'  // Impor sessionRoutes dari ../api/routes/sessions.js
import { approvalRoutes } from '../api/routes/approval.js'  // Impor approvalRoutes dari ../api/routes/approval.js

// Kelompok tes: Gelombang 5 P1/P2 hardening (-04, F-06, F-08, F-10)
describe('Gelombang 5 P1/P2 hardening (BS-U1-04, F-06, F-08, F-10)', () => {
  // Skenario uji: 04: planFileTargets menolak label "nilai" ambigu tapi tetap mengenali daftar/transkrip nilai
  it('BS-U1-04: planFileTargets menolak label "nilai" ambigu tapi tetap mengenali daftar/transkrip nilai', () => {
    const fileCtl = (controlId: string, label: string) => ({  // Pembantu tes: fungsi fileCtl
      controlId,
      kind: 'file' as const,  // Field kind pada data uji
      label,
      name: controlId,  // Field name pada data uji
      required: false,  // Field required pada data uji
    })
    const ambig = planFileTargets(sanitizeExtensionControls([fileCtl('a', 'Resume CV'), fileCtl('b', 'Upload nilai gaji')]))  // Panggil planFileTargets
    assert.deepEqual(ambig, [{ controlId: 'a', kind: 'resume' }])  // Cek: ambig berisi sama persis dengan [{ controlId: 'a', kind: 'resume' }]

    const valid = planFileTargets(sanitizeExtensionControls([fileCtl('a', 'Resume CV'), fileCtl('b', 'Unggah daftar nilai')]))  // Panggil planFileTargets
    assert.deepEqual(valid, [
      { controlId: 'a', kind: 'resume' },  // Kontrol uji a: jenis resume
      { controlId: 'b', kind: 'transcript' },  // Kontrol uji b: jenis transcript
    ])
  })

  // Skenario uji: F-06 & F-08: DELETE /api/sessions/:platform mengosongkan session_data dan menyembunyikan error internal DB
  it('F-06 & F-08: DELETE /api/sessions/:platform mengosongkan session_data dan menyembunyikan error internal DB', async () => {
    const updates: Array<Record<string, unknown>> = []  // Daftar perubahan yang diterima database palsu
    const db = {  // Database palsu yang mencatat patch update
      from: () => ({
        update: (patch: Record<string, unknown>) => {
          updates.push(patch)
          return {
            eq: () => ({
              eq: async () => ({ error: null }),  // Field eq pada data uji
            }),
          }
        },
        select: () => ({
          eq: async () => ({ data: null, error: { message: 'secret_internal_pg_error_xyz' } }),  // Field eq pada data uji
        }),
      }),
    }
    const app = Fastify({ logger: false })  // Panggil Fastify
    app.addHook('preHandler', async (req) => {  // Pengganti middleware auth
      ;(req as any).user = { id: 'u1' }  // Ganti req.user dengan versi palsu (mock)
    })
    await app.register(sessionRoutes, { db })  // Panggil app.register

    const del = await app.inject({ method: 'DELETE', url: '/linkedin' })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    assert.equal(del.statusCode, 200)  // Cek: del.statusCode sama dengan 200
    assert.equal(updates.length, 1)  // Cek: updates.length sama dengan 1
    assert.equal(updates[0].is_active, false)  // Cek: updates[0].is_active sama dengan false
    assert.deepEqual(updates[0].session_data, {})  // Cek: updates[0].session_data berisi sama persis dengan {}

    const list = await app.inject({ method: 'GET', url: '/' })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    assert.equal(list.statusCode, 500)  // Cek: list.statusCode sama dengan 500
    assert.equal(list.body.includes('secret_internal_pg_error_xyz'), false)  // Cek: list.body.includes('secret_internal_pg_error_xyz') sama dengan false
    await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
  })

  // Skenario uji: F-10: POST /api/approvals/:id/reject memfilter status=pending & user_id dan membalas 409 jika sudah diproses
  it('F-10: POST /api/approvals/:id/reject memfilter status=pending & user_id dan membalas 409 jika sudah diproses', async () => {
    const approvalId = '00000000-0000-4000-8000-000000000001'
    const eqCalls: Array<[string, unknown]> = []  // Daftar filter eq yang dipakai query
    const db = {  // Database palsu: select tiga eq lalu single, dan update berantai
      from: (table: string) => {
        if (table === 'approval_requests') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  eq: () => ({
                    single: async () => ({
                      data: { id: approvalId, user_id: 'u1', status: 'pending', platform: 'greenhouse', job_id: 'j1', job_title: 'FE', company: 'Co' },  // Field data pada data uji
                      error: null,  // Field error pada data uji
                    }),
                  }),
                }),
              }),
            }),
            update: () => {
              const chain: any = {
                eq: (col: string, val: unknown) => {
                  eqCalls.push([col, val])
                  return chain
                },
                select: async () => ({ data: [], error: null }),  // Field select pada data uji
              }
              return chain
            },
          }
        }
        return { insert: async () => ({ error: null }) }
      },
    }
    const app = Fastify({ logger: false })  // Panggil Fastify
    app.addHook('preHandler', async (req) => {
      ;(req as any).user = { id: 'u1' }  // Ganti req.user dengan versi palsu (mock)
    })
    await app.register(approvalRoutes, { db })  // Panggil app.register

    const res = await app.inject({ method: 'POST', url: `/${approvalId}/reject`, payload: { reason: 'tidak cocok' } })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    assert.equal(res.statusCode, 409)  // Cek: res.statusCode sama dengan 409
    assert.deepEqual(eqCalls, [
      ['id', approvalId],
      ['user_id', 'u1'],
      ['status', 'pending'],
    ])
    await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
  })
})
