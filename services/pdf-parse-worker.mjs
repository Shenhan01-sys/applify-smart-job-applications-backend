/**
 * ============================================================================
 * services/pdf-parse-worker.mjs  -  Skrip "pekerja latar" (worker thread) pengurai PDF
 * ============================================================================
 *
 * PERAN FILE
 *   Ini BUKAN modul yang di-import biasa. File ini dijalankan sebagai worker thread Node.js terpisah oleh
 *   `parsePdfInWorker` di services/linkedin-pdf.ts (`new Worker(scriptUrl, { workerData })`). Tugasnya: membuka
 *   PDF dengan pustaka `unpdf` (pembungkus pdf.js), mengambil teks beserta koordinatnya, lalu mengirim hasilnya
 *   kembali ke thread utama lewat `parentPort.postMessage`. Mengurai PDF itu berat di CPU; kalau dilakukan di
 *   thread utama dan PDF-nya "jahat" atau sangat rumit, seluruh server Fastify ikut macet. Di worker thread,
 *   thread utama cukup memanggil `worker.terminate()` saat timeout (20 detik) dan pekerjaan CPU benar-benar berhenti.
 *   Ekstensi `.mjs` membuat Node memperlakukan file ini sebagai ES module murni tanpa kompilasi TypeScript.
 *   Karena itu `tsc` (perintah build) tidak menyalinnya ke folder dist. Image Docker menyalinnya sendiri ke
 *   /app/services, dan `resolveWorkerScriptUrl` di linkedin-pdf.ts mencarinya lewat jalur `../../services/`
 *   dari dist/services (ada tes deploy-config yang menjaga hal ini).
 *
 * POSISI DI ALUR APPLIFY
 *   Rute POST /api/profile/import/linkedin-pdf (api/routes/profile-import.ts)
 *     -> linkedInImportService.importFromPdf (services/linkedin-import.service.ts)
 *     -> extractPdfPages -> parsePdfInWorker (services/linkedin-pdf.ts)
 *     -> FILE INI (di thread terpisah) -> pesan hasil dikembalikan ke linkedin-pdf.ts.
 *   Pemakai lain: tidak ada. (tests/deploy-config.test.ts hanya memeriksa file ini ikut terkemas saat deploy.)
 *
 * ANALOGI LARAVEL/MySQL
 *   Seperti Job di antrean Laravel (queue worker) yang dijalankan di proses terpisah supaya request web tidak
 *   tertahan. Bedanya, di sini "antrean"-nya hanya satu thread dalam proses Node yang sama, dan komunikasinya
 *   lewat pesan (postMessage), bukan lewat database/Redis.
 *
 * PROTOKOL PESAN (yang dikirim ke thread utama; hanya SATU pesan per worker)
 *   { ok: true,  itemsPerPage: [[item, ...], ...] }   -> cara utama: potongan teks + koordinat tiap halaman
 *   { ok: true,  fallbackPages: ['teks hal 1', ...] } -> cadangan bila koordinat tidak tersedia
 *   { ok: false, errorCode: 'pdf_too_long', numPages } -> PDF melebihi batas halaman
 *   { ok: false, errorName: '...' }                   -> galat lain (InvalidInput atau nama galat pustaka)
 *
 * DAFTAR ISI
 *   - run()  : satu-satunya fungsi; dijalankan langsung di baris paling bawah file.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Kenapa pakai worker thread, bukan langsung di route?
 *   J: Supaya timeout nyata. Promise.race pada kode sinkron/CPU-bound tidak bisa menghentikan pekerjaan; worker
 *      yang di-terminate bisa. Juga mencegah PDF berat memblokir event loop server untuk pengguna lain.
 *   T: Apa yang terjadi bila `extractTextItems` gagal?
 *   J: Dibungkus try/catch; bila gagal atau kosong, worker memakai `extractText` (teks per halaman tanpa
 *      koordinat) sebagai cadangan, jadi impor tidak langsung gagal.
 *   T: Kenapa `pdf.destroy()` ada di blok finally?
 *   J: Agar memori pdf.js dilepas pada semua jalur (sukses, terlalu panjang, atau galat di tengah).
 */

// Modul bawaan Node.js untuk worker thread. `parentPort` = saluran kirim pesan ke thread utama (pembuat worker).
// `workerData` = data yang diberikan pembuatnya saat `new Worker(..., { workerData })`; di sini berisi
// { buffer: Uint8Array isi PDF, maxPages: batas halaman }.
import { parentPort, workerData } from 'node:worker_threads'
// `unpdf` = pustaka pembungkus pdf.js yang ramah lingkungan server (tanpa DOM/canvas).
//   - getDocumentProxy : membuka PDF dari byte -> objek dokumen (punya numPages, destroy);
//   - extractTextItems : teks per halaman sebagai potongan (item) dengan koordinat x/y (dipakai untuk menyusun ulang kolom);
//   - extractText      : teks polos per halaman (cadangan).
import { extractText, extractTextItems, getDocumentProxy } from 'unpdf'

/*
 * Penjelasan tambahan untuk run() (JSDoc asli ada tepat di bawah blok ini).
 *
 * Tujuan   : mengubah byte PDF menjadi teks per halaman (dengan koordinat bila bisa) lalu melapor ke thread utama.
 * Masukan  : lewat `workerData` (bukan parameter): `buffer` (Uint8Array) dan `maxPages` (angka, bawaan 25).
 * Keluaran : tidak mengembalikan apa-apa; hasilnya dikirim sebagai satu pesan lewat `parentPort.postMessage`.
 * Langkah  :
 *   1. Baca `buffer` dan `maxPages` dari workerData. `Number(...) || 25` = bila maxPages kosong/NaN/0 pakai 25.
 *   2. Bila `buffer` bukan Uint8Array, kirim { ok:false, errorName:'InvalidInput' } lalu berhenti.
 *   3. Buka dokumen dengan getDocumentProxy (salinan byte baru, karena pdf.js boleh "mengambil" buffer aslinya).
 *   4. Bila jumlah halaman melebihi batas, kirim { ok:false, errorCode:'pdf_too_long', numPages } lalu berhenti.
 *   5. Coba extractTextItems; bila hasilnya larik tak kosong, kirim { ok:true, itemsPerPage }.
 *   6. Bila tidak, pakai extractText (mergePages:false = satu string per halaman) dan kirim { ok:true, fallbackPages }.
 *   7. Apa pun jalurnya, blok finally memanggil pdf.destroy() untuk membebaskan memori.
 * Kasus tepi: PDF rusak/berkata sandi membuat getDocumentProxy melempar galat -> ditangkap `run().catch` di bawah.
 * Kalau diubah: bila cek `numPages > maxPages` dihapus, PDF ratusan halaman akan diurai penuh (lambat, memakan
 *   memori) sampai timeout 20 detik. Bila cadangan extractText dihapus, PDF yang gagal pada extractTextItems
 *   langsung dianggap galat.
 */
/**
 * Worker thread terpisah untuk mengurai PDF dengan `unpdf` (audit 47.1 P2-6).
 * Bila timeout terjadi di thread utama, `worker.terminate()` memutus proses CPU `pdf.js` secara nyata.
 */
async function run() {
  // Isi PDF yang dikirim dari thread utama.
  const bytes = workerData?.buffer
  // `?.` (optional chaining) = bila workerData undefined, hasilnya undefined, tidak melempar galat.
  // Batas halaman (bawaan 25).
  const maxPages = Number(workerData?.maxPages) || 25
  // Bukan Uint8Array: input tidak valid.
  if (!(bytes instanceof Uint8Array)) {
    // Laporkan galat InvalidInput ke thread utama.
    parentPort?.postMessage({ ok: false, errorName: 'InvalidInput' })
    // Keluar.
    return
  }

  // Buka dokumen PDF.
  const pdf = await getDocumentProxy(new Uint8Array(bytes))
  // try: bagian finally di bawah selalu membersihkan dokumen.
  try {
    // Terlalu banyak halaman:
    if (pdf.numPages > maxPages) {
      // laporkan pdf_too_long beserta jumlah halaman.
      parentPort?.postMessage({ ok: false, errorCode: 'pdf_too_long', numPages: pdf.numPages })
      // Keluar.
      return
    }

    // itemsPerPage = larik halaman; tiap halaman = larik item { str, x, y, width, height, hasEOL }.
    let itemsPerPage = null
    // try: ambil teks beserta posisi tiap item.
    try {
      // Ekstrak item teks per halaman.
      const extracted = await extractTextItems(pdf)
      // Ada item:
      if (Array.isArray(extracted?.items) && extracted.items.length > 0) {
        // simpan.
        itemsPerPage = extracted.items
      }
    } catch {  // ekstraksi item gagal
      // Kegagalan di sini tidak fatal: jatuh ke extractText di bawah.
      itemsPerPage = null
    }

    // Ada item berposisi:
    if (itemsPerPage) {
      // kirim hasil item per halaman.
      parentPort?.postMessage({ ok: true, itemsPerPage })
      // Keluar.
      return
    }

    // Cadangan: teks per halaman tanpa koordinat. `text` bisa berupa larik string (mergePages:false) atau string tunggal;
    // `String(text ?? '')` mengubah null/undefined menjadi string kosong.
    const { text } = await extractText(pdf, { mergePages: false })
    // Pastikan berupa larik teks per halaman.
    const fallbackPages = Array.isArray(text) ? text : [String(text ?? '')]
    // Kirim hasil cadangan.
    parentPort?.postMessage({ ok: true, fallbackPages })
  } finally {  // selalu jalan
    // finally selalu jalan, juga setelah `return` di atas, jadi memori dokumen selalu dilepas.
    try {
      // Bebaskan memori dokumen.
      await pdf?.destroy?.()
    } catch {  // galat saat membebaskan diabaikan
      // Abaikan kegagalan pembersihan memori pdf.js
    }
  }
}

// Titik masuk: worker langsung menjalankan run() begitu file dimuat. Galat tak tertangani (mis. PDF rusak)
// diubah menjadi pesan { ok:false, errorName } supaya thread utama tahu dan tidak menunggu sampai timeout.
run().catch((err) => {
  // Galat tak terduga: laporkan nama galat saja.
  parentPort?.postMessage({ ok: false, errorName: err?.name ?? 'Error' })
})
