// Tes unit untuk services/linkedin-pdf.ts: pembacaan PDF CV (susunan 2 kolom, header/footer berulang, timeout worker thread).
// Jenis: unit murni, tanpa file PDF nyata (potongan teks sintetis) dan satu tes yang membuat file sementara. Jalankan: npx tsx --test tests/pdf-layout-and-worker.test.ts
// Padanan Laravel: tes service pengurai dokumen (mis. spatie/pdf-to-text) dengan data tiruan dan tes timeout proses anak.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'  // mkdtempSync/rmSync/writeFileSync: buat dan hapus folder sementara untuk tes worker
import { tmpdir } from 'node:os'  // tmpdir: lokasi folder sementara sistem operasi
import path from 'node:path'
import { pathToFileURL } from 'node:url'  // ubah path file menjadi URL untuk worker
// Yang diimpor: pembaca PDF di worker thread, perakit teks per halaman dari potongan teks, dan pembuang header/footer.
import {
  parsePdfInWorker,
  reconstructPageTextFromItems,
  stripRepeatedHeadersFooters,
  type PdfTextItem,
} from '../services/linkedin-pdf.ts'

// Perilaku: CV dua kolom dibaca per kolom (kiri utuh dulu, lalu kanan), tidak lompat-lompat per baris.
test('47.1 P2-3: reconstructPageTextFromItems membaca CV 2 kolom per kolom (kiri utuh lalu kanan), tidak bercampur per baris', () => {
  // Fixture: potongan teks sintetis dengan koordinat x/y seperti hasil pdf.js.
  const items: PdfTextItem[] = [
    // Header lebar penuh di atas
    { str: 'BUDI SANTOSO', x: 50, y: 780, width: 320 },
    // Baris 1..4 terbelah kiri (x ~ 50) & kanan (x ~ 320)
    { str: 'KONTAK', x: 50, y: 730, width: 60 },
    { str: 'PENGALAMAN KERJA', x: 320, y: 730, width: 140 },  // kolom kanan: judul bagian
    { str: 'Jakarta, Indonesia', x: 50, y: 710, width: 110 },
    { str: 'Software Engineer — PT Nusantara', x: 320, y: 710, width: 200 },  // kolom kanan: isi pengalaman
    { str: 'KEAHLIAN', x: 50, y: 680, width: 70 },
    { str: '2022 - Sekarang', x: 320, y: 690, width: 90 },
    { str: 'TypeScript, PostgreSQL', x: 50, y: 660, width: 130 },  // kolom kiri: isi keahlian
    { str: 'Membangun layanan backend', x: 320, y: 670, width: 160 },
  ]

  const out = reconstructPageTextFromItems(items)  // susun ulang teks halaman dari potongan
  const lines = out.split('\n')  // pecah per baris
  assert.equal(lines[0], 'BUDI SANTOSO')  // baris pertama adalah nama
  // Seluruh kolom kiri selesai sebelum kolom kanan dimulai
  assert.ok(out.indexOf('TypeScript, PostgreSQL') < out.indexOf('PENGALAMAN KERJA'), out)  // kolom kiri (Keahlian) selesai sebelum kolom kanan dimulai
  assert.ok(out.indexOf('PENGALAMAN KERJA') < out.indexOf('Software Engineer — PT Nusantara'), out)  // kolom kanan terbaca berurutan dari atas ke bawah
})

// Perilaku: header/footer yang berulang di tiga halaman atau lebih dibuang, isi halaman dipertahankan.
test('47.1 P2-3: stripRepeatedHeadersFooters membuang header/footer berulang >= 3 halaman tetapi menjaga heading seksi', () => {
  // Fixture: tiga halaman dengan header "Curriculum Vitae" dan footer "Page N of 3".
  const pages = [
    'Curriculum Vitae — Budi\nPENGALAMAN KERJA\nPT Satu\nPage 1 of 3',  // halaman 1 dengan header dan footer berulang
    'Curriculum Vitae — Budi\nPT Dua\nPage 2 of 3',
    'Curriculum Vitae — Budi\nPENDIDIKAN\nUniversitas Contoh\nPage 3 of 3',  // halaman 3 dengan header dan footer berulang
  ]
  const cleaned = stripRepeatedHeadersFooters(pages)  // hapus header dan footer berulang
  assert.equal(cleaned[0], 'PENGALAMAN KERJA\nPT Satu')  // halaman 1 tinggal isi
  assert.equal(cleaned[1], 'PT Dua')  // halaman 2 tinggal isi
  assert.equal(cleaned[2], 'PENDIDIKAN\nUniversitas Contoh')  // halaman 3 tinggal isi
})

// Perilaku: worker thread benar-benar dihentikan saat timeout (worker.terminate), tidak menggantung di latar.
test('47.1 P2-6: parsePdfInWorker menghentikan worker thread secara nyata saat timeout (worker.terminate)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pdf-worker-timeout-'))  // folder sementara untuk skrip worker palsu
  try {  // uji di dalam try agar folder bisa dibersihkan di finally
    const busyWorker = path.join(dir, 'busy-worker.mjs')  // skrip worker palsu yang tidak pernah selesai (setInterval)
    // Loop sibuk selama worker belum di-terminate; bila tidak dihentikan, proses tes akan macet 5 detik.
    writeFileSync(
      busyWorker,
      `setInterval(() => {}, 50);\n`,
      'utf8'
    )
    const started = Date.now()  // catat waktu mulai
    await assert.rejects(  // parsing harus ditolak dengan galat pdf_parse_timeout
      () => parsePdfInWorker(Buffer.from('%PDF-1.4'), { timeoutMs: 120, workerUrl: pathToFileURL(busyWorker) }),
      /pdf_parse_timeout/
    )
    const elapsed = Date.now() - started  // hitung lama menunggu
    assert.ok(elapsed < 1000, `worker timeout harus memutus cepat, bukan ${elapsed}ms`)  // dihentikan cepat (di bawah 1 detik), batas timeout uji 120 ms
  } finally {  // finally selalu jalan, juga bila assert gagal
    rmSync(dir, { recursive: true, force: true })  // bersihkan folder sementara
  }
})
