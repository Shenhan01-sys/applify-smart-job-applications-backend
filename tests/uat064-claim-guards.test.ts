import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyClaimGuards, buildClaimFacts, educationPromptLines } from '../services/claim-guards.js'

test('UAT-064: separates technical work and current study from total work', () => {
  // The technical end dates below are test assumptions; only the start month was supplied.
  const facts = buildClaimFacts({
    workExperiences: [
      { role_title: 'Fitness Coach', start_date: '2023-12-01', end_date: '2025-12-01' },
      { role_title: 'Teaching Assistant IS', start_date: '2025-08-01', end_date: '2026-08-01' },
      { role_title: 'PM/Lead Dev SmartDev LMS', start_date: '2025-08-01', end_date: '2026-08-01' },
    ],
    education: [{ degree: 'B.Sc.', field_of_study: 'Information Systems', is_current: true, end_year: null }],
  })
  for (const input of [
    'I am a Web 3 Developer with 3 years of work experience across full-stack, blockchain and AI projects',
    'I have 3 years of work experience, mostly in software development',
    'I have 3 years of experience, and I work in Python, JavaScript',
  ]) assert.doesNotMatch(applyClaimGuards(input, facts).text, /3 years/)
  assert.match(applyClaimGuards('I hold a B.Sc. in Information Systems at University with a GPA of 3.79/4.00, and I am still studying', facts).text, /currently pursuing a B\.Sc\./)
  assert.match(applyClaimGuards('Saya memiliki gelar B.Sc. di bidang Sistem Informasi', facts).text, /sedang menempuh gelar B\.Sc\./)
  assert.equal(applyClaimGuards('I have 3 years of work experience.', facts).text, 'I have 3 years of work experience.')
  assert.equal(applyClaimGuards('I have 3 years of work experience. I am interested in software.', facts).text, 'I have 3 years of work experience. I am interested in software.')
  assert.match(applyClaimGuards('Saya memiliki 3 tahun pengalaman di bidang software', facts).text, /sekitar 1 tahun/)
  assert.ok(facts.experience && facts.experience.totalYears > 2.6 && facts.experience.totalYears < 2.7)
  assert.ok(facts.experience && facts.experience.relevantYears > 0.99 && facts.experience.relevantYears < 1.01)
  assert.match(educationPromptLines([{ degree: 'B.Sc.', is_current: true, end_year: null }]).join(' '), /currently studying/)
})
