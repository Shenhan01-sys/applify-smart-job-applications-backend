// Tes unit untuk penjaga URL lowongan: `isPublicHttpUrl` (services/apply-channel.ts), `publicUrlsOnly` dan `ingestJobs`
// (services/job-ingest.service.ts). Jenis tes: unit dengan Supabase tiruan buatan sendiri, tanpa jaringan.
// Jalankan: `npx tsx --test tests/job-url-guard.test.ts` dari folder backend.
// Konsep SSRF: server dipaksa membuka alamat internal (IP lokal, metadata cloud) karena URL berasal dari data yang tidak tepercaya.
// Padanan Laravel: validasi `url` + aturan custom yang menolak host privat sebelum `Http::get()`.
import test from 'node:test'  // Runner tes bawaan Node
import assert from 'node:assert/strict'  // Assertion strict
import { isPublicHttpUrl } from '../services/apply-channel.ts'  // Penjaga URL publik
import { ingestJobs, publicUrlsOnly } from '../services/job-ingest.service.ts'  // Fungsi penyaring URL dan penyimpan lowongan
import type { RankedJob } from '../services/job-aggregation.service.ts'  // Tipe lowongan, dipakai untuk fixture

/**
 * Audit 48.4 BS-P1-02 dan 47.3 P1-06: URL lowongan dari scraper tidak boleh menyimpan skema berbahaya,
 * IP literal, localhost, atau host jaringan internal ke `jobs.external_url`. Data uji sintetis.
 */

// Perilaku: URL http(s) dengan nama domain publik diterima, termasuk huruf besar, titik di akhir, dan domain IDN (punycode).
test('isPublicHttpUrl: menerima URL http(s) berhost domain publik', () => {
  for (const ok of [  // Daftar URL yang harus diterima
    'https://example.test/jobs/1',
    'http://karier.contoh.co.id/lowongan?id=7#lamar',
    'https://boards.greenhouse.io/acme/jobs/123',
    'https://EXAMPLE.test./jobs',
    'https://xn--80ak6aa92e.xn--p1ai/jobs',
  ]) {
    assert.equal(isPublicHttpUrl(ok), true, ok)  // Setiap URL harus dinilai benar, pesan gagal berisi URL itu
  }
})

// Perilaku: skema selain http(s) dan nilai bukan string ditolak.
// Kenapa penting: `javascript:` dan `data:` bisa menjalankan skrip bila tautan diklik di UI; `file:` membaca berkas server.
test('isPublicHttpUrl: menolak skema bukan http(s) dan nilai bukan string', () => {
  for (const bad of ['javascript:alert(1)', 'data:text/html,<b>x</b>', 'file:///etc/passwd', 'ftp://example.test/x', '', '   ', 'bukan url', null, undefined, 42]) {  // Daftar nilai yang harus ditolak, termasuk null dan undefined
    assert.equal(isPublicHttpUrl(bad), false, String(bad))  // Semua dinilai salah
  }
})

// Perilaku: IP literal (desimal, heksa, IPv6), host lokal, dan nama host internal (.local, .internal, .corp) ditolak.
// Kenapa penting: ini pertahanan utama anti-SSRF agar scraper tidak membuka layanan internal.
test('isPublicHttpUrl: menolak IP literal, localhost, dan host jaringan internal (anti-SSRF)', () => {
  for (const bad of [  // Daftar alamat berbahaya
    'http://127.0.0.1/admin',
    'http://127.0.0.1:8080/x',
    'http://169.254.169.254/latest/meta-data/',  // Alamat metadata cloud
    'http://10.0.0.5/x',
    'http://192.168.1.1/',
    'http://8.8.8.8/',
    'http://2130706433/',  // IP dalam bentuk bilangan desimal (menyamarkan alamat loopback)
    'http://0x7f.1/',  // IP dalam bentuk heksadesimal
    'http://[::1]/x',  // IPv6 loopback
    'http://[fd00::1]/x',
    'http://localhost:3000/x',
    'http://localhost./x',
    'https://app.localhost/x',
    'http://metadata/x',
    'http://printer.local/x',
    'http://db.internal/x',
    'http://router.home.arpa/x',
    'http://intranet.corp/x',
  ]) {
    assert.equal(isPublicHttpUrl(bad), false, bad)  // Semua dinilai salah
  }
})

// Perilaku: URL dengan kredensial `user@host` ditolak karena host tujuan sebenarnya disamarkan.
test('isPublicHttpUrl: menolak kredensial di URL yang menyamarkan host tujuan', () => {
  assert.equal(isPublicHttpUrl('https://career.acme.test@evil.example/apply'), false)  // Tampak seperti career.acme.test, padahal tujuannya evil.example
  assert.equal(isPublicHttpUrl('https://user:pass@example.test/x'), false)  // Kredensial user:pass juga ditolak
})

// Supabase tiruan minimal: hanya cukup untuk `ingestJobs` (select duplikat mengembalikan kosong, insert menyimpan baris di memori).
// Alasan dipalsukan: tes ini tidak boleh menyentuh database sungguhan. Bila memakai yang asli, baris benar-benar masuk ke tabel jobs.
type Row = Record<string, unknown>  // Tipe baris longgar

function fakeSupabase() {  // Pembuat klien palsu
  const rows: Row[] = []  // Baris yang masuk ke "tabel"
  const client = {
    from(table: string) {
      assert.equal(table, 'jobs')  // Hanya tabel `jobs` yang boleh dipakai
      return {
        select() {  // Select palsu: selalu tidak ada duplikat
          return { eq: () => ({ limit: async () => ({ data: [], error: null }) }) }
        },
        async insert(row: Row) {  // Insert palsu: simpan baris di memori
          rows.push(row)  // Catat baris
          return { error: null }  // Kembalikan sukses
        },
      }
    },
  }
  return { client: client as any, rows }  // Kembalikan klien dan daftar baris untuk dicek tes
}

// Pembuat lowongan hasil pencarian contoh; `p` menimpa bidang tertentu.
const rj = (p: Partial<RankedJob> & { id: string }): RankedJob => ({
  title: 'Data Analyst',
  company: 'PT Uji',
  location: 'Jakarta',
  description: 'desc',
  url: `https://example.test/${p.id}`,  // URL unik per id
  platform: 'kalibrr',  // Platform kalibrr
  relevance: 50,
  match_score: 50,
  matchedKeywords: [],
  matchedSkills: [],
  ...p,  // Timpa dengan parameter
})

// Perilaku: `publicUrlsOnly` membuang `apply_url` berbahaya tapi mempertahankan url publik, dan teks URL tidak diubah.
test('publicUrlsOnly: buang apply_url berbahaya tetapi pertahankan url publik, teks URL tidak diubah', () => {
  const kept = publicUrlsOnly(rj({ id: 'a', url: 'https://Example.test', apply_url: 'javascript:alert(1)' }))  // apply_url berupa javascript: dibuang
  assert.ok(kept)  // Hasil tidak null karena url utamanya aman
  assert.equal(kept.apply_url, undefined)  // apply_url menjadi undefined
  assert.equal(kept.url, 'https://Example.test')  // url utama tidak berubah (huruf besar dipertahankan)

  const unchanged = publicUrlsOnly(rj({ id: 'b', apply_url: 'https://example.test/b/apply' }))  // Kedua URL aman
  assert.equal(unchanged?.apply_url, 'https://example.test/b/apply')  // apply_url dipertahankan
  assert.equal(unchanged?.url, 'https://example.test/b')  // url utama dipertahankan
})

// Perilaku: `publicUrlsOnly` mengembalikan null bila semua URL ditolak, dan meloloskan lowongan yang memang tanpa URL.
test('publicUrlsOnly: null bila semua URL ditolak, lolos bila sumber memang tanpa URL', () => {
  assert.equal(publicUrlsOnly(rj({ id: 'c', url: 'http://169.254.169.254/x', apply_url: 'http://127.0.0.1/y' })), null)  // Metadata cloud dan loopback: ditolak semua
  const noUrl = publicUrlsOnly(rj({ id: 'd', url: '' }))  // Sumber tanpa URL (string kosong)
  assert.ok(noUrl)  // Tetap lolos
  assert.equal(noUrl.url, '')  // URL tetap kosong
})

// Perilaku: `ingestJobs` tidak pernah menyimpan URL berbahaya; lowongan itu dihitung gagal dengan pesan jelas.
test('ingestJobs: URL berbahaya tidak pernah disimpan, dihitung gagal dengan pesan jelas', async () => {
  const { client, rows } = fakeSupabase()  // Klien palsu dan daftar baris
  const s = await ingestJobs(client, [  // Simpan empat lowongan campuran
    rj({ id: 'ok' }),  // Lowongan aman
    rj({ id: 'xss', url: 'javascript:alert(1)' }),  // Skema javascript: ditolak
    rj({ id: 'meta', url: 'http://169.254.169.254/latest', apply_url: 'http://localhost:9/apply' }),  // Metadata cloud dan host lokal: ditolak
    rj({ id: 'mixed', url: 'https://example.test/mixed', apply_url: 'http://10.1.2.3/apply' }),  // url aman tapi apply_url internal: ditolak
  ])
  assert.equal(s.attempted, 4)  // Empat dicoba
  assert.equal(s.inserted, 2)  // Dua tersimpan
  assert.equal(s.failed, 2)  // Dua gagal
  assert.equal(s.byPlatform.kalibrr.failed, 2)  // Hitungan gagal per platform
  assert.ok(s.errors.every((e) => /URL lowongan ditolak/.test(e)), JSON.stringify(s.errors))  // Semua pesan galat memuat "URL lowongan ditolak"
  assert.deepEqual(  // Baris yang tersimpan hanya dua yang aman
    rows.map((r) => r.external_url),
    ['https://example.test/ok', 'https://example.test/mixed'],
  )
})
