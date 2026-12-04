import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeDb } from '../helpers/fakeDb.ts'
import { regenerateApprovalCoverLetter } from '../../services/approval-regenerate.service.ts'

test('UAT-064: rewritten approval uses work and education facts while preserving approval status', async () => {
  const db = new FakeDb({
    approval_requests: [{ id: 'a1', user_id: 'u1', status: 'pending', expires_at: '2030-01-01', job_title: 'QA', company: 'Example', cover_letter: 'Original' }],
    work_experiences: [
      { user_id: 'u1', role_title: 'Fitness Coach', start_date: '2023-12-01', end_date: '2025-12-01' },
      { user_id: 'u1', role_title: 'Teaching Assistant IS', start_date: '2025-08-01', end_date: '2026-08-01' },
    ],
    education: [{ user_id: 'u1', degree: 'B.Sc.', is_current: true, end_year: null }],
  })
  const result = await regenerateApprovalCoverLetter(db, {
    async regenerateCoverLetter() {
      return 'I have 3 years of work experience, mostly in software development. I hold a B.Sc. in Information Systems, and I am still studying.'
    },
  }, { userId: 'u1', approvalId: 'a1', now: new Date('2026-12-04') })
  assert.match(result.coverLetter, /about 1 year of work experience/)
  assert.match(result.coverLetter, /currently pursuing a B\.Sc\./)
  assert.doesNotMatch(result.coverLetter, /still studying/)
  assert.equal(db.rows('approval_requests')[0].status, 'pending')
  assert.equal(db.rows('approval_requests')[0].cover_letter, result.coverLetter)
})
