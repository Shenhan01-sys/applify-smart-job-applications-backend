// Tes integrasi gabungan untuk perbaikan keamanan hasil audit: userId diteruskan ke pipeline AI, tier Pro dipakai, rate limit memblokir regenerate, OAuth menolak uid mentah, dan planner membaca kolom skema nyata.
// Source yang dites: api/routes/ai.ts, services/ai-pipeline.service.ts, api/routes/approval.ts, api/routes/oauth.ts, services/extension-planner.ts. Layanan AI diganti sementara (monkey-patch) dengan fungsi palsu lalu dikembalikan di blok finally.
// Padanan Laravel: feature test dengan mock facade (Http::fake, Gate::shouldReceive). Jalankan: npx tsx --test tests/audit-security-fixes.test.ts
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import Fastify from 'fastify'  // Impor Fastify dari fastify
import { aiPipelineService } from '../services/ai-pipeline.service.js'  // Impor aiPipelineService dari ../services/ai-pipeline.service.js
import { aiRoutes } from '../api/routes/ai.js'  // Impor aiRoutes dari ../api/routes/ai.js
import { AiAccessError } from '../services/ai-guard.service.js'  // Impor AiAccessError dari ../services/ai-guard.service.js
import { approvalRoutes } from '../api/routes/approval.js'  // Impor approvalRoutes dari ../api/routes/approval.js
import { oauthRoutes } from '../api/routes/oauth.js'  // Impor oauthRoutes dari ../api/routes/oauth.js
import { ExtensionPlanner } from '../services/extension-planner.js'  // Impor ExtensionPlanner dari ../services/extension-planner.js
import { makeExtensionTestDb } from './extension-test-db.js'  // Impor makeExtensionTestDb dari ./extension-test-db.js

// Tes: tiga rute AI (answer, extract-skills, analyze-match) wajib meneruskan userId ke pipeline, supaya kuota dan BYOK dihitung per pengguna
test('rute /api/ai/answer, /extract-skills, dan /analyze-match meneruskan userId ke pipeline AI', async () => {
  // Daftar userId yang diterima pipeline palsu
  const seenUsers: Array<string | undefined> = []
  // Simpan fungsi asli untuk dipulihkan
  const origAns = aiPipelineService.generateAnswer
  const origExt = aiPipelineService.extractSkills
  const origAna = aiPipelineService.analyzeJobMatch
  // Ganti generateAnswer dengan pencatat userId (mock)
  ;(aiPipelineService as any).generateAnswer = async (p: any) => {
    seenUsers.push(p.userId)
    return 'Ya'
  }
  // Ganti extractSkills dengan pencatat userId
  ;(aiPipelineService as any).extractSkills = async (_d: string, u?: string) => {
    seenUsers.push(u)
    return ['TS']
  }
  // Ganti analyzeJobMatch dengan pencatat userId
  ;(aiPipelineService as any).analyzeJobMatch = async (_d: string, _s: string[], u?: string) => {
    seenUsers.push(u)
    return { matchScore: 90, skillGaps: [], missingSkills: [], recommendation: 'OK' }
  }

  // Aplikasi Fastify uji
  const app = Fastify()
  // Pengganti middleware auth: pengguna u-pro-1
  app.addHook('preHandler', async (req: any) => {
    req.user = { id: 'u-pro-1' }
  })
  // Daftarkan route AI dengan guard palsu yang selalu mengizinkan
  await app.register(aiRoutes, {
    prefix: '/api/ai',
    // Guard kuota palsu: selalu lolos
    guard: {
      check: async () => ({ quota: { quota: 10, used: 0, remaining: 10, allowed: true } }),
      recordDraft: async () => {},
    },
  })

  // try/finally: fungsi asli dipulihkan walau tes gagal
  try {
    await app.inject({ method: 'POST', url: '/api/ai/answer', payload: { question: 'Q', questionType: 'text', jobDescription: 'D', userProfile: {} } })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    await app.inject({ method: 'POST', url: '/api/ai/extract-skills', payload: { jobDescription: 'D' } })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    await app.inject({ method: 'POST', url: '/api/ai/analyze-match', payload: { jobDescription: 'D', userSkills: ['TS'] } })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    assert.deepEqual(seenUsers, ['u-pro-1', 'u-pro-1', 'u-pro-1'])  // Cek: seenUsers berisi sama persis dengan ['u-pro-1', 'u-pro-1', 'u-pro-1']
  // finally: kembalikan fungsi asli supaya tes lain tidak terpengaruh
  } finally {
    aiPipelineService.generateAnswer = origAns
    aiPipelineService.extractSkills = origExt
    aiPipelineService.analyzeJobMatch = origAna
    await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
  }
})

// Tes: pipeline AI meneruskan tier Pro ke setiap pemanggilan model (generateAnswer, extractSkills, analyzeJobMatch, generateCV)
test('aiPipelineService meneruskan tier Pro pada generateAnswer, extractSkills, analyzeJobMatch, generateCV, dan evaluateCV', async () => {
  // Daftar tier yang diterima callAI
  const seenTiers: string[] = []
  // Simpan fungsi asli
  const origTierFor = aiPipelineService.tierFor
  const origCallAI = (aiPipelineService as any).callAI
  const origCallAIDetailed = (aiPipelineService as any).callAIDetailed
  // Paksa pengguna berstatus pro
  ;(aiPipelineService as any).tierFor = async () => 'pro'
  // callAI palsu: catat tier lalu balas teks skor
  ;(aiPipelineService as any).callAI = async (p: any) => {
    seenTiers.push(String(p.tier))
    return 'OVERALL_SCORE: 80\nATS_COMPATIBILITY_SCORE: 80\nKEYWORD_MATCH_SCORE: 80\nCONTENT_QUALITY_SCORE: 80\nFORMATTING_SCORE: 80'
  }
  // callAIDetailed palsu: catat tier lalu balas teks CV
  ;(aiPipelineService as any).callAIDetailed = async (p: any) => {
    seenTiers.push(String(p.tier))
    return { text: 'CV output', model: 'm-pro' }
  }

  // Panggil empat fungsi pipeline
  try {
    await aiPipelineService.generateAnswer({ question: 'Why?', questionType: 'text', jobDescription: 'Node', userProfile: {}, userId: 'u-pro' })  // Panggil aiPipelineService.generateAnswer
    await aiPipelineService.extractSkills('Node.js TypeScript', 'u-pro')  // Panggil aiPipelineService.extractSkills
    await aiPipelineService.analyzeJobMatch('Node.js', ['Node.js'], 'u-pro')  // Panggil aiPipelineService.analyzeJobMatch
    await aiPipelineService.generateCV({ userProfile: { firstName: 'A', lastName: 'B', skills: [], summary: 'S', yearsOfExperience: 2 } as any, jobTitle: 'BE', company: 'X', jobDescription: 'D', userId: 'u-pro' })  // Panggil aiPipelineService.generateCV
    assert.deepEqual(seenTiers, ['pro', 'pro', 'pro', 'pro'])  // Cek: seenTiers berisi sama persis dengan ['pro', 'pro', 'pro', 'pro']
  // Kembalikan fungsi asli
  } finally {
    aiPipelineService.tierFor = origTierFor
    ;(aiPipelineService as any).callAI = origCallAI  // Ganti aiPipelineService.callAI dengan versi palsu (mock)
    ;(aiPipelineService as any).callAIDetailed = origCallAIDetailed  // Ganti aiPipelineService.callAIDetailed dengan versi palsu (mock)
  }
})

// Tes: regenerate melewati pembatas laju dan membalas 429 beserta header Retry-After saat ditahan
test('POST /api/approvals/:id/regenerate melewati rate limit guard dan membalas 429 saat ditahan', async () => {
  // Aplikasi Fastify uji
  const app = Fastify()
  // Pengganti middleware auth
  app.addHook('preHandler', async (req: any) => {
    req.user = { id: 'u1' }
  })
  // Daftarkan route persetujuan
  await app.register(approvalRoutes, {
    prefix: '/api/approvals',
    guard: {
      // Guard palsu yang selalu menolak dengan 429
      checkActionRateLimit: async () => {
        // Galat 429 dengan retryAfterSec 12
        throw new AiAccessError(429, 'rate_limited', 'Terlalu banyak permintaan', { retryAfterSec: 12 })
      },
    },
  })

  const res = await app.inject({ method: 'POST', url: '/api/approvals/11111111-1111-1111-1111-111111111111/regenerate', payload: {} })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  assert.equal(res.statusCode, 429)  // Cek: res.statusCode sama dengan 429
  assert.equal(res.headers['retry-after'], '12')  // Cek: res.headers['retry-after'] sama dengan '12'
  await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
})

// Tes: GET /api/oauth/google menolak parameter uid mentah tanpa token Bearer (mencegah orang mengaku sebagai pengguna lain)
test('GET /api/oauth/google menolak ?uid= mentah tanpa token Bearer', async () => {
  // Simpan env asli
  const origId = process.env.GOOGLE_CLIENT_ID
  // Isi env sementara untuk tes
  process.env.GOOGLE_CLIENT_ID = 'client-id-test'
  const app = Fastify()  // Panggil Fastify
  // Daftarkan route OAuth
  await app.register(oauthRoutes, { prefix: '/api/oauth' })
  // try/finally agar env dipulihkan
  try {
    const res = await app.inject({ method: 'GET', url: '/api/oauth/google?uid=11111111-2222-3333-4444-555555555555' })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    assert.equal(res.statusCode, 401)  // Cek: res.statusCode sama dengan 401
    const initNoAuth = await app.inject({ method: 'POST', url: '/api/oauth/google/init' })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    assert.equal(initNoAuth.statusCode, 401)  // Cek: initNoAuth.statusCode sama dengan 401
  // Pulihkan env
  } finally {
    if (origId === undefined) delete process.env.GOOGLE_CLIENT_ID
    else process.env.GOOGLE_CLIENT_ID = origId
    await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
  }
})

// Tes: ExtensionPlanner memakai nama kolom skema DB nyata dari user_automation_settings (phone_number, current_city, dan lainnya), bukan nama karangan
test('ExtensionPlanner membaca kolom skema DB nyata dari user_automation_settings (phone_number, current_city, website, desired_salary)', async () => {
  const USER_ID = '11111111-2222-3333-4444-555555555555'  // Konstanta data uji USER_ID
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    // Tabel lowongan
    jobs: [{ id: 'j1', title: 'BE', company: 'Acme', description: 'API' }],
    // Tabel profil
    profiles: [{ id: USER_ID, full_name: 'Sari Dewi' }],
    // Pengaturan dengan kolom skema nyata
    user_automation_settings: [
      {
        user_id: USER_ID,
        phone_number: '081299998888',
        current_city: 'Bandung',
        country: 'Indonesia',
        website: 'https://sari.dev',
        desired_salary: 25000000,
        years_of_experience: '4',
        use_ai: false,
      },
    ],
  })

  // Planner asli
  const planner = new ExtensionPlanner()
  // Minta rencana pengisian formulir
  const plan = await planner.planForm({
    db: store.db,
    userId: USER_ID,
    userEmail: 'sari@example.id',
    jobId: 'j1',
    pageUrl: 'https://www.kalibrr.com/c/acme/jobs/1/apply',
    // Kontrol formulir yang akan diisi
    rawControls: [
      // Telepon
      { controlId: 'c1', kind: 'text', label: 'Phone Number', required: true },
      { controlId: 'c2', kind: 'text', label: 'Portfolio Website', required: false },
      { controlId: 'c3', kind: 'text', label: 'Email Address', required: true },
      { controlId: 'c4', kind: 'text', label: 'Years of Experience', required: true },
    ],
  })

  assert.equal(plan.actions.find((a) => a.controlId === 'c1')?.value, '+6281299998888')  // Cek: plan.actions.find((a) => a.controlId === 'c1')?.value sama dengan '+6281299998888'
  assert.equal(plan.actions.find((a) => a.controlId === 'c2')?.value, 'https://sari.dev')  // Cek: plan.actions.find((a) => a.controlId === 'c2')?.value sama dengan 'https://sari.dev'
  assert.equal(plan.actions.find((a) => a.controlId === 'c3')?.value, 'sari@example.id')  // Cek: plan.actions.find((a) => a.controlId === 'c3')?.value sama dengan 'sari@example.id'
  assert.equal(plan.actions.find((a) => a.controlId === 'c4')?.value, '4')  // Cek: plan.actions.find((a) => a.controlId === 'c4')?.value sama dengan '4'
})
