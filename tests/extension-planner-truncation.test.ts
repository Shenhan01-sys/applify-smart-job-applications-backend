import test from 'node:test'
import assert from 'node:assert/strict'
import { EXT_MAX_CONTROLS, sanitizeExtensionControls, sanitizeExtensionControlsWithOverflow } from '../services/extension-planner.js'
import { runPlanner } from './helpers/plannerHarness.ts'

/**
 * Formulir dengan lebih dari 300 kontrol: yang melebihi batas tidak diproses, dan perencana memberi tahu pengguna
 * (catatan "Formulir sangat panjang; X kolom terakhir tidak diproses, isi sendiri") serta mencatatnya di log.
 */

const controls = (n: number, startAt = 0) =>
  Array.from({ length: n }, (_, i) => ({ controlId: `c${startAt + i}`, kind: 'text', label: `Pertanyaan ${startAt + i}`, required: false }))

const captureWarn = async <T>(fn: () => Promise<T>): Promise<{ result: T; warnings: unknown[][] }> => {
  const original = console.warn
  const warnings: unknown[][] = []
  console.warn = (...args: unknown[]) => {
    warnings.push(args)
  }
  try {
    return { result: await fn(), warnings }
  } finally {
    console.warn = original
  }
}

test('sanitizeExtensionControlsWithOverflow: menghitung kontrol sah yang melebihi batas; yang tidak sah tidak dihitung', () => {
  const raw = [
    ...controls(EXT_MAX_CONTROLS + 5),
    { controlId: 'c3', kind: 'text', label: 'duplikat id' },
    { controlId: 'pw', kind: 'text', inputType: 'password', label: 'Password' },
    { controlId: '', kind: 'text', label: 'tanpa id' },
    { controlId: 'x', kind: 'tidak-dikenal', label: 'jenis salah' },
    null,
    'bukan objek',
    { controlId: 'extra', kind: 'checkbox', label: 'Satu lagi' },
  ]
  const { controls: kept, dropped } = sanitizeExtensionControlsWithOverflow(raw)
  assert.equal(kept.length, EXT_MAX_CONTROLS)
  assert.equal(kept[0].controlId, 'c0')
  assert.equal(kept[EXT_MAX_CONTROLS - 1].controlId, `c${EXT_MAX_CONTROLS - 1}`)
  assert.equal(dropped, 6, 'lima kolom lebih + satu kotak centang tambahan')
})

test('sanitizeExtensionControlsWithOverflow: tepat di batas atau di bawahnya tidak ada yang dibuang; bukan array aman', () => {
  assert.equal(sanitizeExtensionControlsWithOverflow(controls(EXT_MAX_CONTROLS)).dropped, 0)
  assert.equal(sanitizeExtensionControlsWithOverflow(controls(EXT_MAX_CONTROLS - 1)).dropped, 0)
  assert.deepEqual(sanitizeExtensionControlsWithOverflow('bukan array'), { controls: [], dropped: 0 })
  assert.equal(sanitizeExtensionControls(controls(EXT_MAX_CONTROLS + 40)).length, EXT_MAX_CONTROLS)
})

test('planner: formulir 320 kontrol memberi catatan "20 kolom terakhir tidak diproses" dan mencatat log', async () => {
  const { result, warnings } = await captureWarn(() =>
    runPlanner({
      controls: [{ controlId: 'name', kind: 'text', label: 'Full name', required: true }, ...controls(319)],
    })
  )
  assert.equal(result.res.note, 'Formulir sangat panjang; 20 kolom terakhir tidak diproses, isi sendiri.')
  assert.equal(result.res.blocked, null)
  assert.equal(result.byId.name.value, 'Hans Gunawan', 'kolom yang diproses tetap diisi')
  assert.ok(warnings.some((w) => String(w[0]).includes('formulir terlalu panjang') && JSON.stringify(w[1]) === '{"kept":300,"dropped":20}'), JSON.stringify(warnings))
})

test('planner: formulir tepat 300 atau kurang tidak punya catatan dan tidak mencatat log', async () => {
  for (const n of [EXT_MAX_CONTROLS, 150]) {
    const { result, warnings } = await captureWarn(() => runPlanner({ controls: controls(n) }))
    assert.equal(result.res.note, null, `n=${n}`)
    assert.equal(warnings.filter((w) => String(w[0]).includes('terlalu panjang')).length, 0, `n=${n}`)
  }
})
