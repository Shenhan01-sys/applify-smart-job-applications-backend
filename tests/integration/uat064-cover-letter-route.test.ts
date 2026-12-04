import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { aiRoutes } from '../../api/routes/ai.ts'
import { aiPipelineService } from '../../services/ai-pipeline.service.ts'
import { FakeDb } from '../helpers/fakeDb.ts'

test('UAT-064: HTTP cover-letter loads authenticated work and education before guarding output', async () => {
  const db = new FakeDb({
    work_experiences: [
      { user_id: 'u1', role_title: 'Fitness Coach', start_date: '2023-12-01', end_date: '2025-12-01' },
      { user_id: 'u1', role_title: 'Teaching Assistant IS', start_date: '2025-08-01', end_date: '2026-08-01' },
      { user_id: 'u2', role_title: 'Software Engineer', start_date: '2010-01-01', end_date: '2025-01-01' },
    ],
    education: [{ user_id: 'u1', degree: 'B.Sc.', is_current: true, end_year: null }],
  })
  const app = Fastify()
  app.addHook('preHandler', async (req) => { (req as any).user = { id: 'u1' } })
  const guard = { check: async () => ({ quota: { quota: 10, used: 0, remaining: 10, allowed: true } }), recordDraft: async () => {} }
  await app.register(aiRoutes, { prefix: '/api/ai', guard, db } as any)
  const original = aiPipelineService.generateCoverLetter
  let facts: any
  let total: unknown
  ;(aiPipelineService as any).generateCoverLetter = async (input: any) => {
    facts = input.userProfile.claimFacts
    total = input.userProfile.yearsOfExperience
    return { text: 'I have 3 years of work experience, mostly in software development. I hold a B.Sc. in Information Systems.', warnings: [], language: 'en', model: 'test' }
  }
  try {
    const res = await app.inject({ method: 'POST', url: '/api/ai/cover-letter', payload: { jobTitle: 'QA', company: 'Example', jobDescription: '', userProfile: { yearsOfExperience: '3', claimFacts: { experience: { totalYears: 50, relevantYears: 50 }, currentDegrees: [] } } } })
    assert.equal(res.statusCode, 200, res.body)
    assert.match(res.json().coverLetter, /about 1 year of work experience/)
    assert.match(res.json().coverLetter, /currently pursuing a B\.Sc\./)
    assert.ok(facts.experience.relevantYears < 1.01)
    assert.deepEqual(facts.currentDegrees, ['B.Sc.'])
    assert.equal(total, '3')
    assert.equal(db.writes.length, 0)
    db.failOn('work_experiences', 'select')
    db.failOn('education', 'select')
    const unavailable = await app.inject({ method: 'POST', url: '/api/ai/cover-letter', payload: {
      jobTitle: 'QA', company: 'Example', jobDescription: '',
      userProfile: { education: [{ degree: 'B.Sc.', end_year: 2020 }], work_experiences: [{ role_title: 'Software Engineer', start_date: '2010-01-01', end_date: '2025-01-01' }] },
    } })
    assert.equal(unavailable.statusCode, 502)
  } finally {
    aiPipelineService.generateCoverLetter = original
    await app.close()
  }
})

test('UAT-064: fallback uses supplied rows; absent education rejects unsupported degree claim', async () => {
  const app = Fastify()
  app.addHook('preHandler', async (req) => { (req as any).user = { id: 'u1' } })
  const guard = { check: async () => ({ quota: { quota: 10, used: 0, remaining: 10, allowed: true } }), recordDraft: async () => {} }
  await app.register(aiRoutes, { prefix: '/api/ai', guard })
  const original = aiPipelineService.generateCoverLetter
  ;(aiPipelineService as any).generateCoverLetter = async () => ({ text: 'I have 3 years of work experience, mostly in software development. I hold a B.Sc. in Information Systems.', warnings: [], language: 'en', model: 'test' })
  const profile = {
    work_experiences: [{ role_title: 'Teaching Assistant IS', start_date: '2025-08-01', end_date: '2026-08-01' }],
    education: [{ degree: 'B.Sc.', is_current: true, end_year: null }],
  }
  try {
    const request = (userProfile: unknown) => app.inject({ method: 'POST', url: '/api/ai/cover-letter', payload: { jobTitle: 'QA', company: 'Example', jobDescription: '', userProfile } })
    const ok = await request(profile)
    assert.equal(ok.statusCode, 200, ok.body)
    assert.match(ok.json().coverLetter, /about 1 year/)
    assert.match(ok.json().coverLetter, /currently pursuing a B\.Sc\./)
    const unknown = await request({})
    assert.equal(unknown.statusCode, 502)
    assert.equal(unknown.json().code, 'unsupported_claims')
  } finally {
    aiPipelineService.generateCoverLetter = original
    await app.close()
  }
})
