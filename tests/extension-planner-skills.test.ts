import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSkillEvidence, scoreSkillLabel } from '../services/extension-planner.js'
import { runPlanner } from './helpers/plannerHarness.ts'

/**
 * Kotak centang skill hanya dicentang dari skill eksplisit di profil atau nama teknologi yang jelas di teks pengalaman,
 * dengan batas kata. Token pendek dan ambigu (go, r, c, ai, ml, js, api) butuh entri skill yang persis sama.
 */

const WORK = [
  {
    role_title: 'Growth Analyst',
    company_name: 'Acme',
    description: 'Prepared the go-to-market plan, used AI tools for research, and documented the API contract with partners.',
    is_current: true,
    start_date: '2025-01-01',
  },
]

const evidence = (skills: string[], work: any[] = WORK) => buildSkillEvidence(skills, work, null)

test('scoreSkillLabel: "go-to-market", "AI tools" dan "API" di deskripsi tidak mencentang Golang, AI/ML, Web Back-end', () => {
  const ev = evidence(['Python', 'PostgreSQL'])
  assert.equal(scoreSkillLabel('Golang', ev), 0)
  assert.equal(scoreSkillLabel('Go', ev), 0)
  assert.equal(scoreSkillLabel('AI/ML', ev), 0)
  assert.equal(scoreSkillLabel('Web Back-end', ev), 0)
  assert.equal(scoreSkillLabel('Data Science', ev), 0, 'Python saja bukan bukti Data Science')
  assert.equal(scoreSkillLabel('Cloud', ev), 0)
})

test('scoreSkillLabel: skill eksplisit dan anggota kategorinya dihitung', () => {
  const ev = evidence(['Python', 'PostgreSQL'])
  assert.equal(scoreSkillLabel('Python', ev), 3)
  assert.equal(scoreSkillLabel('python', ev), 3)
  assert.equal(scoreSkillLabel('Databases', ev), 2, 'PostgreSQL adalah basis data')
  assert.equal(scoreSkillLabel('PostgreSQL', ev), 3)
  assert.equal(scoreSkillLabel('Postgres', ev), 2, 'padanan postgres = postgresql')
})

test('scoreSkillLabel: token pendek ambigu hanya cocok dengan entri skill yang persis sama', () => {
  assert.equal(scoreSkillLabel('Golang', evidence(['Go'])), 2, 'golang = go hanya bila "Go" skill eksplisit')
  assert.equal(scoreSkillLabel('Go', evidence(['Golang'])), 2)
  assert.equal(scoreSkillLabel('AI/ML', evidence(['AI'])), 2)
  assert.equal(scoreSkillLabel('AI/ML', evidence(['ML'])), 2)
  assert.equal(scoreSkillLabel('Web Back-end', evidence(['API'])), 2)
  assert.equal(scoreSkillLabel('JavaScript', evidence(['JS'])), 2)
  assert.equal(scoreSkillLabel('JS', evidence(['JavaScript'])), 2)
  assert.equal(scoreSkillLabel('R', evidence(['R'])), 3)
  assert.equal(scoreSkillLabel('R', evidence(['Python'], [{ role_title: 'Analyst', description: 'R&D reports in R and C' }])), 0)
  assert.equal(scoreSkillLabel('C', evidence(['Python'], [{ role_title: 'Dev', description: 'Wrote C code' }])), 0)
})

test('scoreSkillLabel: kategori dibuktikan oleh nama teknologi, bukan kata umum, dan tidak ada alias khusus pengguna', () => {
  assert.equal(scoreSkillLabel('AI/ML', evidence(['XGBoost', 'YOLOv8', 'TimesFM', 'Groq'])), 0)
  assert.equal(scoreSkillLabel('Data Science', evidence(['XGBoost', 'TimesFM'])), 0)
  assert.equal(scoreSkillLabel('AI/ML', evidence(['PyTorch'])), 2)
  assert.equal(scoreSkillLabel('Web Back-end', evidence(['FastAPI'])), 2)
  assert.equal(scoreSkillLabel('Cloud', evidence(['AWS'])), 2)
  assert.equal(scoreSkillLabel('Cloud', evidence(['Supabase'])), 0)
})

test('scoreSkillLabel: teks pengalaman hanya membuktikan nama teknologi yang jelas, dengan batas kata', () => {
  const work = [{ role_title: 'Developer', description: 'Built services in Python and Docker, deployed with Kubernetes. Not JavaScript.' }]
  const ev = evidence(['Git'], work)
  assert.equal(scoreSkillLabel('Docker', ev), 1)
  assert.equal(scoreSkillLabel('Python', ev), 1)
  assert.equal(scoreSkillLabel('Kubernetes', ev), 1)
  assert.equal(scoreSkillLabel('Java', ev), 0, '"Java" bukan bagian dari "JavaScript"')
  assert.equal(scoreSkillLabel('Rust', ev), 0)
  assert.equal(scoreSkillLabel('Dock', ev), 0, 'bukan sebagian dari kata lain')
})

test('planner: kotak centang skill dari profil Python dan PostgreSQL tidak mencentang Golang, AI/ML, Web Back-end', async () => {
  const group = (id: string, label: string, options: string[]) => ({ controlId: id, kind: 'radio', inputType: 'checkbox', label, options, required: true })
  const { byId, asked } = await runPlanner({
    skills: ['Python', 'PostgreSQL'],
    work: WORK,
    controls: [
      group('langs', 'Which programming languages do you feel most confident using (Choose up to three)?', ['C', 'Golang', 'Python']),
      group('areas', 'Which areas of engineering are most interesting to you?', ['Web Back-end', 'AI/ML', 'Databases']),
      group('only_ambiguous', 'Which technologies have you worked with?', ['Golang', 'AI/ML', 'Web Back-end']),
    ],
  })
  assert.equal(byId.langs.value, 'Python')
  assert.equal(byId.areas.value, 'Databases')
  assert.equal(byId.only_ambiguous, undefined, 'tidak ada pilihan yang terbukti: kolom menjadi pertanyaan')
  assert.ok(asked.some((q) => /technologies have you worked with/i.test(q)), JSON.stringify(asked))
})

test('planner: kotak centang individual dalam grup skill hanya mencentang yang terbukti', async () => {
  const boxes = ['Golang', 'AI/ML', 'Web Back-end', 'Databases', 'Python'].map((label, i) => ({
    controlId: `b${i}`,
    kind: 'checkbox',
    label,
    groupHeading: 'Technical skills',
    required: false,
  }))
  const { byId } = await runPlanner({ skills: ['Python', 'PostgreSQL'], work: WORK, controls: boxes })
  assert.deepEqual(Object.keys(byId).sort(), ['b3', 'b4'])
  assert.equal(byId.b3.value, true)
  assert.equal(byId.b4.value, true)
})

test('planner: skill eksplisit "Go" dan "AI" mencentang Golang dan AI/ML', async () => {
  const boxes = ['Golang', 'AI/ML', 'Web Back-end'].map((label, i) => ({
    controlId: `b${i}`,
    kind: 'checkbox',
    label,
    groupHeading: 'Areas of engineering',
    required: false,
  }))
  const { byId } = await runPlanner({ skills: ['Go', 'AI'], work: [], controls: boxes })
  assert.deepEqual(Object.keys(byId).sort(), ['b0', 'b1'])
})
