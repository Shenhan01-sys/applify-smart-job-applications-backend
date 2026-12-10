// Berkas tes ini menguji: services/extension-planner.js (dengan pembantu tes helpers/plannerHarness.ts). Isinya 8 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: planner dijalankan lewat pembantu runPlanner dengan balasan model AI yang ditentukan tes.
// Jalankan: npx tsx --test tests/extension-planner-skills.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { buildSkillEvidence, scoreSkillLabel } from '../services/extension-planner.js'  // Impor buildSkillEvidence, scoreSkillLabel dari ../services/extension-planner.js
import { runPlanner } from './helpers/plannerHarness.ts'  // Impor runPlanner dari ./helpers/plannerHarness.ts

/**
 * Kotak centang skill hanya dicentang dari skill eksplisit di profil atau nama teknologi yang jelas di teks pengalaman,
 * dengan batas kata. Token pendek dan ambigu (go, r, c, ai, ml, js, api) butuh entri skill yang persis sama.
 */

const WORK = [  // Data uji WORK
  {
    role_title: 'Growth Analyst',
    company_name: 'Acme',
    description: 'Prepared the go-to-market plan, used AI tools for research, and documented the API contract with partners.',
    is_current: true,
    start_date: '2025-01-01',
  },
]

const evidence = (skills: string[], work: any[] = WORK) => buildSkillEvidence(skills, work, null)  // Pembantu tes: fungsi evidence

// Skenario uji: scoreSkillLabel: "go-to-market", "AI tools" dan "API" di deskripsi tidak mencentang Golang, AI/ML, Web Back-end
test('scoreSkillLabel: "go-to-market", "AI tools" dan "API" di deskripsi tidak mencentang Golang, AI/ML, Web Back-end', () => {
  const ev = evidence(['Python', 'PostgreSQL'])  // Panggil evidence
  assert.equal(scoreSkillLabel('Golang', ev), 0)  // Cek: scoreSkillLabel('Golang', ev) sama dengan 0
  assert.equal(scoreSkillLabel('Go', ev), 0)  // Cek: scoreSkillLabel('Go', ev) sama dengan 0
  assert.equal(scoreSkillLabel('AI/ML', ev), 0)  // Cek: scoreSkillLabel('AI/ML', ev) sama dengan 0
  assert.equal(scoreSkillLabel('Web Back-end', ev), 0)  // Cek: scoreSkillLabel('Web Back-end', ev) sama dengan 0
  assert.equal(scoreSkillLabel('Data Science', ev), 0, 'Python saja bukan bukti Data Science')  // Cek: scoreSkillLabel('Data Science', ev) sama dengan 0 (Python saja bukan bukti Data Science)
  assert.equal(scoreSkillLabel('Cloud', ev), 0)  // Cek: scoreSkillLabel('Cloud', ev) sama dengan 0
})

// Skenario uji: scoreSkillLabel: skill eksplisit dan anggota kategorinya dihitung
test('scoreSkillLabel: skill eksplisit dan anggota kategorinya dihitung', () => {
  const ev = evidence(['Python', 'PostgreSQL'])  // Panggil evidence
  assert.equal(scoreSkillLabel('Python', ev), 3)  // Cek: scoreSkillLabel('Python', ev) sama dengan 3
  assert.equal(scoreSkillLabel('python', ev), 3)  // Cek: scoreSkillLabel('python', ev) sama dengan 3
  assert.equal(scoreSkillLabel('Databases', ev), 2, 'PostgreSQL adalah basis data')  // Cek: scoreSkillLabel('Databases', ev) sama dengan 2 (PostgreSQL adalah basis data)
  assert.equal(scoreSkillLabel('PostgreSQL', ev), 3)  // Cek: scoreSkillLabel('PostgreSQL', ev) sama dengan 3
  assert.equal(scoreSkillLabel('Postgres', ev), 2, 'padanan postgres = postgresql')  // Cek: scoreSkillLabel('Postgres', ev) sama dengan 2 (padanan postgres = postgresql)
})

// Skenario uji: scoreSkillLabel: token pendek ambigu hanya cocok dengan entri skill yang persis sama
test('scoreSkillLabel: token pendek ambigu hanya cocok dengan entri skill yang persis sama', () => {
  assert.equal(scoreSkillLabel('Golang', evidence(['Go'])), 2, 'golang = go hanya bila "Go" skill eksplisit')  // Cek: scoreSkillLabel('Golang', evidence(['Go'])) sama dengan 2 (golang = go hanya bila "Go" skill eksplisit)
  assert.equal(scoreSkillLabel('Go', evidence(['Golang'])), 2)  // Cek: scoreSkillLabel('Go', evidence(['Golang'])) sama dengan 2
  assert.equal(scoreSkillLabel('AI/ML', evidence(['AI'])), 2)  // Cek: scoreSkillLabel('AI/ML', evidence(['AI'])) sama dengan 2
  assert.equal(scoreSkillLabel('AI/ML', evidence(['ML'])), 2)  // Cek: scoreSkillLabel('AI/ML', evidence(['ML'])) sama dengan 2
  assert.equal(scoreSkillLabel('Web Back-end', evidence(['API'])), 2)  // Cek: scoreSkillLabel('Web Back-end', evidence(['API'])) sama dengan 2
  assert.equal(scoreSkillLabel('JavaScript', evidence(['JS'])), 2)  // Cek: scoreSkillLabel('JavaScript', evidence(['JS'])) sama dengan 2
  assert.equal(scoreSkillLabel('JS', evidence(['JavaScript'])), 2)  // Cek: scoreSkillLabel('JS', evidence(['JavaScript'])) sama dengan 2
  assert.equal(scoreSkillLabel('R', evidence(['R'])), 3)  // Cek: scoreSkillLabel('R', evidence(['R'])) sama dengan 3
  assert.equal(scoreSkillLabel('R', evidence(['Python'], [{ role_title: 'Analyst', description: 'R&D reports in R and C' }])), 0)
  assert.equal(scoreSkillLabel('C', evidence(['Python'], [{ role_title: 'Dev', description: 'Wrote C code' }])), 0)
})

// Skenario uji: scoreSkillLabel: kategori dibuktikan oleh nama teknologi, bukan kata umum, dan tidak ada alias khusus pengguna
test('scoreSkillLabel: kategori dibuktikan oleh nama teknologi, bukan kata umum, dan tidak ada alias khusus pengguna', () => {
  assert.equal(scoreSkillLabel('AI/ML', evidence(['XGBoost', 'YOLOv8', 'TimesFM', 'Groq'])), 0)  // Cek: scoreSkillLabel('AI/ML', evidence(['XGBoost', 'YOLOv8', 'TimesFM', 'Groq'])) sama dengan 0
  assert.equal(scoreSkillLabel('Data Science', evidence(['XGBoost', 'TimesFM'])), 0)  // Cek: scoreSkillLabel('Data Science', evidence(['XGBoost', 'TimesFM'])) sama dengan 0
  assert.equal(scoreSkillLabel('AI/ML', evidence(['PyTorch'])), 2)  // Cek: scoreSkillLabel('AI/ML', evidence(['PyTorch'])) sama dengan 2
  assert.equal(scoreSkillLabel('Web Back-end', evidence(['FastAPI'])), 2)  // Cek: scoreSkillLabel('Web Back-end', evidence(['FastAPI'])) sama dengan 2
  assert.equal(scoreSkillLabel('Cloud', evidence(['AWS'])), 2)  // Cek: scoreSkillLabel('Cloud', evidence(['AWS'])) sama dengan 2
  assert.equal(scoreSkillLabel('Cloud', evidence(['Supabase'])), 0)  // Cek: scoreSkillLabel('Cloud', evidence(['Supabase'])) sama dengan 0
})

// Skenario uji: scoreSkillLabel: teks pengalaman hanya membuktikan nama teknologi yang jelas, dengan batas kata
test('scoreSkillLabel: teks pengalaman hanya membuktikan nama teknologi yang jelas, dengan batas kata', () => {
  const work = [{ role_title: 'Developer', description: 'Built services in Python and Docker, deployed with Kubernetes. Not JavaScript.' }]
  const ev = evidence(['Git'], work)  // Panggil evidence
  assert.equal(scoreSkillLabel('Docker', ev), 1)  // Cek: scoreSkillLabel('Docker', ev) sama dengan 1
  assert.equal(scoreSkillLabel('Python', ev), 1)  // Cek: scoreSkillLabel('Python', ev) sama dengan 1
  assert.equal(scoreSkillLabel('Kubernetes', ev), 1)  // Cek: scoreSkillLabel('Kubernetes', ev) sama dengan 1
  assert.equal(scoreSkillLabel('Java', ev), 0, '"Java" bukan bagian dari "JavaScript"')  // Cek: scoreSkillLabel('Java', ev) sama dengan 0 ("Java" bukan bagian dari "JavaScript")
  assert.equal(scoreSkillLabel('Rust', ev), 0)  // Cek: scoreSkillLabel('Rust', ev) sama dengan 0
  assert.equal(scoreSkillLabel('Dock', ev), 0, 'bukan sebagian dari kata lain')  // Cek: scoreSkillLabel('Dock', ev) sama dengan 0 (bukan sebagian dari kata lain)
})

// Skenario uji: planner: kotak centang skill dari profil Python dan PostgreSQL tidak mencentang Golang, AI/ML, Web Back-end
test('planner: kotak centang skill dari profil Python dan PostgreSQL tidak mencentang Golang, AI/ML, Web Back-end', async () => {
  const group = (id: string, label: string, options: string[]) => ({ controlId: id, kind: 'radio', inputType: 'checkbox', label, options, required: true })  // Pembantu tes: fungsi group
  const { byId, asked } = await runPlanner({  // Jalankan planner dengan kontrol formulir uji
    skills: ['Python', 'PostgreSQL'],
    work: WORK,
    controls: [
      group('langs', 'Which programming languages do you feel most confident using (Choose up to three)?', ['C', 'Golang', 'Python']),
      group('areas', 'Which areas of engineering are most interesting to you?', ['Web Back-end', 'AI/ML', 'Databases']),
      group('only_ambiguous', 'Which technologies have you worked with?', ['Golang', 'AI/ML', 'Web Back-end']),
    ],
  })
  assert.equal(byId.langs.value, 'Python')  // Cek: byId.langs.value sama dengan 'Python'
  assert.equal(byId.areas.value, 'Databases')  // Cek: byId.areas.value sama dengan 'Databases'
  assert.equal(byId.only_ambiguous, undefined, 'tidak ada pilihan yang terbukti: kolom menjadi pertanyaan')  // Cek: byId.only_ambiguous sama dengan undefined (tidak ada pilihan yang terbukti: kolom menjadi pertanyaan)
  assert.ok(asked.some((q) => /technologies have you worked with/i.test(q)), JSON.stringify(asked))  // Cek: asked.some((q) => /technologies have you worked with/i.test(q)) bernilai benar
})

// Skenario uji: planner: kotak centang individual dalam grup skill hanya mencentang yang terbukti
test('planner: kotak centang individual dalam grup skill hanya mencentang yang terbukti', async () => {
  const boxes = ['Golang', 'AI/ML', 'Web Back-end', 'Databases', 'Python'].map((label, i) => ({
    controlId: `b${i}`,
    kind: 'checkbox',
    label,
    groupHeading: 'Technical skills',
    required: false,
  }))
  const { byId } = await runPlanner({ skills: ['Python', 'PostgreSQL'], work: WORK, controls: boxes })  // Jalankan planner dengan kontrol formulir uji
  assert.deepEqual(Object.keys(byId).sort(), ['b3', 'b4'])  // Cek: Object.keys(byId).sort() berisi sama persis dengan ['b3', 'b4']
  assert.equal(byId.b3.value, true)  // Cek: byId.b3.value sama dengan true
  assert.equal(byId.b4.value, true)  // Cek: byId.b4.value sama dengan true
})

// Skenario uji: planner: skill eksplisit "Go" dan "AI" mencentang Golang dan AI/ML
test('planner: skill eksplisit "Go" dan "AI" mencentang Golang dan AI/ML', async () => {
  const boxes = ['Golang', 'AI/ML', 'Web Back-end'].map((label, i) => ({
    controlId: `b${i}`,
    kind: 'checkbox',
    label,
    groupHeading: 'Areas of engineering',
    required: false,
  }))
  const { byId } = await runPlanner({ skills: ['Go', 'AI'], work: [], controls: boxes })  // Jalankan planner dengan kontrol formulir uji
  assert.deepEqual(Object.keys(byId).sort(), ['b0', 'b1'])  // Cek: Object.keys(byId).sort() berisi sama persis dengan ['b0', 'b1']
})
