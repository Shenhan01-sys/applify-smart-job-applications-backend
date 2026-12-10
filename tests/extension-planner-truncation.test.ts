// Berkas tes ini menguji: services/extension-planner.js (dengan pembantu tes helpers/plannerHarness.ts). Isinya 4 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: planner dijalankan lewat pembantu runPlanner dengan balasan model AI yang ditentukan tes.
// Jalankan: npx tsx --test tests/extension-planner-truncation.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { EXT_MAX_CONTROLS, sanitizeExtensionControls, sanitizeExtensionControlsWithOverflow } from '../services/extension-planner.js'  // Impor EXT_MAX_CONTROLS, sanitizeExtensionControls, sanitizeExte... dari ../services/extension-planner.js
import { runPlanner } from './helpers/plannerHarness.ts'  // Impor runPlanner dari ./helpers/plannerHarness.ts

/**
 * Formulir dengan lebih dari 300 kontrol: yang melebihi batas tidak diproses, dan perencana memberi tahu pengguna
 * (catatan "Formulir sangat panjang; X kolom terakhir tidak diproses, isi sendiri") serta mencatatnya di log.
 */

const controls = (n: number, startAt = 0) =>  // Pembantu tes: fungsi controls
  Array.from({ length: n }, (_, i) => ({ controlId: `c${startAt + i}`, kind: 'text', label: `Pertanyaan ${startAt + i}`, required: false }))

const captureWarn = async <T>(fn: () => Promise<T>): Promise<{ result: T; warnings: unknown[][] }> => {  // Pembantu tes: fungsi captureWarn
  const original = console.warn
  const warnings: unknown[][] = []
  console.warn = (...args: unknown[]) => {
    warnings.push(args)
  }
  try {  // Blok try agar pembersihan di finally tetap jalan
    return { result: await fn(), warnings }
  } finally {  // finally: pembersihan tetap jalan walau tes gagal
    console.warn = original
  }
}

// Skenario uji: sanitizeExtensionControlsWithOverflow: menghitung kontrol sah yang melebihi batas; yang tidak sah tidak dihitung
test('sanitizeExtensionControlsWithOverflow: menghitung kontrol sah yang melebihi batas; yang tidak sah tidak dihitung', () => {
  const raw = [
    ...controls(EXT_MAX_CONTROLS + 5),
    { controlId: 'c3', kind: 'text', label: 'duplikat id' },  // Kontrol uji c3: jenis text, label duplikat id
    { controlId: 'pw', kind: 'text', inputType: 'password', label: 'Password' },  // Kontrol uji pw: jenis text, label Password
    { controlId: '', kind: 'text', label: 'tanpa id' },  // Baris data uji
    { controlId: 'x', kind: 'tidak-dikenal', label: 'jenis salah' },  // Kontrol uji x: jenis tidak-dikenal, label jenis salah
    null,
    'bukan objek',
    { controlId: 'extra', kind: 'checkbox', label: 'Satu lagi' },  // Kontrol uji extra: jenis checkbox, label Satu lagi
  ]
  const { controls: kept, dropped } = sanitizeExtensionControlsWithOverflow(raw)  // Panggil sanitizeExtensionControlsWithOverflow
  assert.equal(kept.length, EXT_MAX_CONTROLS)  // Cek: kept.length sama dengan EXT_MAX_CONTROLS
  assert.equal(kept[0].controlId, 'c0')  // Cek: kept[0].controlId sama dengan 'c0'
  assert.equal(kept[EXT_MAX_CONTROLS - 1].controlId, `c${EXT_MAX_CONTROLS - 1}`)  // Cek: kept[EXT_MAX_CONTROLS - 1].controlId sama dengan `c${EXT_MAX_CONTROLS - 1}`
  assert.equal(dropped, 6, 'lima kolom lebih + satu kotak centang tambahan')  // Cek: dropped sama dengan 6 (lima kolom lebih + satu kotak centang tambahan)
})

// Skenario uji: sanitizeExtensionControlsWithOverflow: tepat di batas atau di bawahnya tidak ada yang dibuang; bukan array aman
test('sanitizeExtensionControlsWithOverflow: tepat di batas atau di bawahnya tidak ada yang dibuang; bukan array aman', () => {
  assert.equal(sanitizeExtensionControlsWithOverflow(controls(EXT_MAX_CONTROLS)).dropped, 0)  // Cek: sanitizeExtensionControlsWithOverflow(controls(EXT_MAX_CONTROLS)).dropped sama dengan 0
  assert.equal(sanitizeExtensionControlsWithOverflow(controls(EXT_MAX_CONTROLS - 1)).dropped, 0)
  assert.deepEqual(sanitizeExtensionControlsWithOverflow('bukan array'), { controls: [], dropped: 0 })
  assert.equal(sanitizeExtensionControls(controls(EXT_MAX_CONTROLS + 40)).length, EXT_MAX_CONTROLS)
})

// Skenario uji: planner: formulir 320 kontrol memberi catatan "20 kolom terakhir tidak diproses" dan mencatat log
test('planner: formulir 320 kontrol memberi catatan "20 kolom terakhir tidak diproses" dan mencatat log', async () => {
  const { result, warnings } = await captureWarn(() =>  // Panggil captureWarn
    runPlanner({
      controls: [{ controlId: 'name', kind: 'text', label: 'Full name', required: true }, ...controls(319)],
    })
  )
  assert.equal(result.res.note, 'Formulir sangat panjang; 20 kolom terakhir tidak diproses, isi sendiri.')
  assert.equal(result.res.blocked, null)  // Cek: result.res.blocked sama dengan null
  assert.equal(result.byId.name.value, 'Hans Gunawan', 'kolom yang diproses tetap diisi')  // Cek: result.byId.name.value sama dengan 'Hans Gunawan' (kolom yang diproses tetap diisi)
  assert.ok(warnings.some((w) => String(w[0]).includes('formulir terlalu panjang') && JSON.stringify(w[1]) === '{"kept":300,"dropped":20}'), JSON.stringify(warnings))
})

// Skenario uji: planner: formulir tepat 300 atau kurang tidak punya catatan dan tidak mencatat log
test('planner: formulir tepat 300 atau kurang tidak punya catatan dan tidak mencatat log', async () => {
  for (const n of [EXT_MAX_CONTROLS, 150]) {  // Ulangi untuk tiap data uji
    const { result, warnings } = await captureWarn(() => runPlanner({ controls: controls(n) }))  // Panggil captureWarn
    assert.equal(result.res.note, null, `n=${n}`)  // Cek: result.res.note sama dengan null
    assert.equal(warnings.filter((w) => String(w[0]).includes('terlalu panjang')).length, 0, `n=${n}`)  // Cek: warnings.filter((w) => String(w[0]).includes('terlalu panjang')).length sama dengan 0
  }
})
