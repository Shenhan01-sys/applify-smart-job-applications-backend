// Tes unit untuk mcp/linkedin/index.ts: klien LinkedIn tidak menyamar sebagai manusia. Tidak ada bendera penyembunyi otomasi
// dan User-Agent tetap, tanpa rotasi acak. Jenis tes: unit dan satu tes membaca source sebagai teks.
// Jalankan: `npx tsx --test tests/linkedin-honest-ua.test.ts`. Padanan Laravel: assert pada konfigurasi HTTP client dan scan source.
import { test } from 'node:test'  // Runner tes bawaan Node
import assert from 'node:assert/strict'  // Assertion strict
import { readFileSync } from 'node:fs'  // Membaca source sebagai teks
import { LINKEDIN_LAUNCH_ARGS, linkedinContextOptions } from '../mcp/linkedin/index.ts'  // Argumen peluncuran browser dan opsi konteks LinkedIn
import { BROWSER_LIKE_USER_AGENT } from '../mcp/shared/types.ts'  // User-Agent tetap yang dipakai semua klien

// ---- LinkedIn client: no disguise -------------------------------------------------------------------

// Perilaku: argumen peluncuran hanya `--no-sandbox`, tanpa bendera penyembunyi otomasi, dan User-Agent selalu sama.
// Kenapa penting: kebijakan Applify adalah jujur sebagai otomasi; menyamarkan browser melanggar syarat layanan dan keputusan produk.
test('LinkedIn: tidak ada bendera penyembunyi otomasi dan UA tetap (tanpa rotasi acak)', () => {
  assert.deepEqual(LINKEDIN_LAUNCH_ARGS, ['--no-sandbox'])  // Daftar argumen persis satu bendera
  assert.ok(!LINKEDIN_LAUNCH_ARGS.some((a) => /AutomationControlled/i.test(a)))  // Tidak ada bendera AutomationControlled

  const seen = new Set<string>()  // Kumpulkan User-Agent dari 50 pemanggilan
  for (let i = 0; i < 50; i++) seen.add(linkedinContextOptions().userAgent)  // Lima puluh kali, UA dikumpulkan dalam himpunan
  assert.deepEqual([...seen], [BROWSER_LIKE_USER_AGENT])  // Hanya satu UA unik, yaitu konstanta tetap
  assert.equal(linkedinContextOptions('state.json').storageState, 'state.json')  // storageState diteruskan bila ada
  assert.equal('storageState' in linkedinContextOptions(), false)  // Tanpa argumen, tidak ada kunci storageState
})

// Perilaku: kode (di luar komentar) tidak memuat `getRandomUserAgent`, `AutomationControlled`, atau `Math.random`.
test('LinkedIn: kode tidak lagi memuat getRandomUserAgent atau AutomationControlled (di luar komentar)', () => {
  const src = readFileSync(new URL('../mcp/linkedin/index.ts', import.meta.url), 'utf8')  // Baca source sebagai teks
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')  // Buang komentar blok dan komentar baris agar hanya kode yang dicek
  assert.doesNotMatch(code, /getRandomUserAgent|AutomationControlled|Math\.random/)  // Tidak boleh ada pola penyamaran
})
