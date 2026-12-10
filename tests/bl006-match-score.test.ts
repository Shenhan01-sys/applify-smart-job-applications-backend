import { test } from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { matchScoreOf, relevanceScore } from '../mcp/shared/utils.js'  // Impor matchScoreOf, relevanceScore dari ../mcp/shared/utils.js

// STATUS BL-006: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/bl006-match-score.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E BELUM
test('BL-006: relevansi pencarian bergantung pada skill pencari, bukan nilai lowongan bersama', () => {
  const job = { title: 'Software Engineer', description: 'Build Python services.' }
  const technical = relevanceScore(job, '', ['Python'])  // Panggil relevanceScore
  const unrelated = relevanceScore(job, '', ['nursing'])  // Panggil relevanceScore
  assert.equal(matchScoreOf(technical), 100)  // Cek: matchScoreOf(technical) sama dengan 100
  assert.equal(matchScoreOf(unrelated), 0)  // Cek: matchScoreOf(unrelated) sama dengan 0
  assert.equal(matchScoreOf(relevanceScore(job, '', [])), null)  // Cek: matchScoreOf(relevanceScore(job, '', [])) sama dengan null
})
