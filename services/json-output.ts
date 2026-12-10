/**
 * ============================================================================
 * services/json-output.ts  -  "Satpam" untuk jawaban LLM yang harus berupa SATU objek JSON
 * ============================================================================
 *
 * PERAN FILE
 *   Model bahasa (LLM) sering membungkus jawaban JSON dengan "sampah": blok pikiran `<think>...</think>`,
 *   pagar kode markdown (tiga tanda backtick), atau kalimat pembuka seperti "Berikut hasilnya:". File ini berisi
 *   SATU fungsi, `acceptJsonObject`, yang membersihkan sampah itu lalu memeriksa apakah sisanya benar-benar
 *   objek JSON yang valid. Kalau valid, teks JSON yang bersih dikembalikan. Kalau tidak, jawaban DITOLAK
 *   (ok: false) sehingga rantai model di `ai-pipeline.service.ts` mencoba model berikutnya.
 *
 * POSISI DI ALUR APPLIFY
 *   - Dipanggil lewat `aiPipelineService.completeJson` (services/ai-pipeline.service.ts, parameter `accept`).
 *     `completeJson` dipakai oleh beberapa fitur, jadi rute yang akhirnya memakai file ini antara lain:
 *       * POST /api/profile/import/linkedin-pdf   (services/linkedin-import.service.ts -> ekstraksi profil dari PDF)
 *       * POST /api/jobs/off-portal/parse         (services/off-portal-ai.service.ts)
 *       * POST /api/extension/plan-form           (services/extension-planner.ts)
 *       * POST /api/extension/classify-submit     (services/submit-classifier.service.ts)
 *   - Dipanggil juga langsung oleh `validateAgentToolCall` di services/agent-loop.ts (jalur agen ekstensi,
 *     rute POST /api/extension/agent/start dan /step lewat services/agent-run.service.ts) untuk memeriksa
 *     panggilan alat yang dikeluarkan model.
 *   - Fungsi pembersih yang dipakai (`stripReasoning`, `stripCodeFence`) ada di services/ai-output-guard.ts.
 *
 * ANALOGI LARAVEL/MySQL
 *   Mirip validator di Laravel yang menolak input sebelum masuk Controller: jawaban model "dicek dulu"
 *   sebelum boleh dipakai oleh kode lain. Bedanya, di sini yang divalidasi adalah jawaban AI, bukan request pengguna.
 *
 * DAFTAR ISI
 *   - acceptJsonObject(raw): AcceptOutcome  - bersihkan, potong ke {...}, JSON.parse, kembalikan ok/gagal.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Kenapa tidak langsung JSON.parse jawaban model?
 *   J: Model sering menambahkan teks di sekeliling JSON (blok pikiran, pagar kode, kata pengantar). JSON.parse
 *      langsung akan melempar galat. Fungsi ini membuang pembungkusnya dulu supaya jawaban yang sebenarnya benar
 *      tidak ikut ditolak.
 *   T: Kenapa array JSON (mis. `[1,2]`) ditolak?
 *   J: Pemakainya (impor profil, panggilan alat agen, rencana form) selalu mengharapkan SATU objek. Cabang
 *      `Array.isArray(parsed)` menolaknya dengan alasan `json_not_object`.
 *   T: Apa gunanya larik `repaired` pada hasil?
 *   J: Hanya catatan diagnostik: perbaikan apa yang dilakukan (pikiran dibuang, pagar kode dibuang, JSON
 *      diekstrak dari teks lebih panjang). Tidak mempengaruhi isi `text`.
 */

// Tipe `AcceptOutcome` (hasil terima/tolak: { ok: true, text, warnings, repaired } atau { ok: false, reasons })
// serta dua pembersih teks LLM:
//   - stripReasoning: membuang blok penalaran model (tag think dan sejenisnya) dari jawaban;
//   - stripCodeFence: membuang pagar kode markdown yang membungkus seluruh jawaban.
// Berkas sumbernya ada di services/ai-output-guard.ts. `type AcceptOutcome` pada import adalah import khusus tipe
// (hilang saat dikompilasi ke JavaScript, hanya dipakai pemeriksa TypeScript).
import { stripCodeFence, stripReasoning, type AcceptOutcome } from './ai-output-guard.js'

/*
 * Penjelasan tambahan untuk acceptJsonObject (JSDoc asli ada tepat di bawah blok ini).
 *
 * Parameter : raw   - teks mentah jawaban model (boleh berisi blok pikiran, pagar kode, kata pengantar).
 * Nilai kembali (tipe AcceptOutcome dari ai-output-guard.ts):
 *   - sukses : { ok: true, text, warnings: [], repaired: [...] }
 *              `text` = potongan JSON yang sudah lolos JSON.parse (string, BUKAN objek hasil parse).
 *              Pemanggil yang butuh objeknya harus JSON.parse sendiri (agent-loop.ts memang melakukannya).
 *   - gagal  : { ok: false, reasons: [kode...] } dengan kode salah satu dari
 *              'empty' (kosong setelah dibersihkan), 'json_unparseable' (tidak ada kurung kurawal
 *              berpasangan atau JSON.parse gagal), 'json_not_object' (hasil parse null, angka, string, atau larik).
 * Langkah kerja:
 *   1. stripReasoning  : buang blok penalaran model; kalau hasilnya kosong, tolak dengan 'empty'.
 *   2. stripCodeFence  : buang pagar kode markdown di awal/akhir jawaban.
 *   3. Cari `{` PERTAMA dan `}` TERAKHIR, lalu potong di antaranya (menyingkirkan kata pengantar/penutup).
 *   4. JSON.parse potongan itu; tolak bila bukan objek polos.
 *   5. Susun daftar `repaired` sebagai catatan perbaikan yang terjadi.
 * Efek samping: tidak ada (fungsi murni, tanpa I/O).
 * Kalau diubah: bila pengecekan Array.isArray dihapus, jawaban berupa larik akan lolos dan kode pemanggil
 *   yang mengharapkan objek bisa gagal di tempat lain. Bila pencarian `{` ... `}` diganti JSON.parse(raw)
 *   langsung, jawaban yang diberi kata pengantar akan ikut ditolak (lebih banyak model dianggap gagal).
 */
/**
 * Penjaga keluaran model yang harus berupa SATU objek JSON (mis. impor profil dari PDF LinkedIn). Sengaja di
 * berkas terpisah: ai-output-guard.ts punya salinan identik di Edge Function (supabase/functions/_shared) dan
 * tes menjaga keduanya tetap sama, jadi berkas itu tidak diubah untuk keperluan backend saja.
 *
 * Blok penalaran dan pagar kode dibuang, lalu objek dipotong dari `{` pertama sampai `}` terakhir dan harus
 * lolos JSON.parse. `text` hasilnya JSON polos. Yang gagal ditolak, sehingga rantai model lanjut ke model berikutnya.
 */
export function acceptJsonObject(raw: string): AcceptOutcome {
  // Langkah 1: buang blok penalaran. `r.text` = teks bersih, `r.removed` = true bila ada yang dibuang.
  const r = stripReasoning(raw)
  // Teks kosong setelah penalaran dibuang: tolak dengan alasan 'empty'. Contoh: model hanya menjawab blok penalaran tanpa isi, hasilnya ditolak dan pemanggil boleh mencoba ulang atau memakai cadangan.
  if (!r.text) return { ok: false, reasons: ['empty'] }
  // Langkah 2: buang pagar kode markdown. Hasilnya string baru; `fenced !== r.text` nanti menandakan ada pagar yang dibuang.
  const fenced = stripCodeFence(r.text)
  // Langkah 3: indexOf('{') = posisi kurung kurawal buka pertama, lastIndexOf('}') = posisi tutup terakhir
  // (keduanya -1 bila tidak ada). `end <= start` menangkap kasus "}" muncul sebelum "{" atau tidak ada pasangan.
  const start = fenced.indexOf('{')
  const end = fenced.lastIndexOf('}')  // posisi "}" terakhir, -1 bila tidak ada
  // Tidak ada pasangan kurung kurawal yang masuk akal: tolak dengan alasan 'json_unparseable' (jawaban tanpa objek JSON, misalnya hanya kalimat biasa).
  if (start < 0 || end <= start) return { ok: false, reasons: ['json_unparseable'] }
  // slice(start, end + 1): +1 karena batas akhir slice bersifat eksklusif, supaya "}" ikut terbawa.
  const slice = fenced.slice(start, end + 1)
  // try: urai potongan teks sebagai JSON.
  try {
    // Langkah 4: JSON.parse melempar SyntaxError bila bukan JSON valid -> ditangkap di catch di bawah.
    const parsed = JSON.parse(slice)
    // Tolak null (typeof null === 'object' di JavaScript, makanya dicek !parsed lebih dulu), nilai primitif, dan larik.
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reasons: ['json_not_object'] }
  // catch: potongan teks bukan JSON valid (misalnya koma berlebih atau tanda kutip tidak ditutup); tolak dengan alasan 'json_unparseable', tidak ada perbaikan otomatis.
  } catch {
    // `catch {` tanpa variabel galat (optional catch binding): galat tidak dipakai, cukup tahu parse gagal.
    return { ok: false, reasons: ['json_unparseable'] }
  }
  // Langkah 5: catatan diagnostik. Pola `...(kondisi ? [x] : [])` = sisipkan elemen x ke larik hanya bila kondisi benar
  // (spread larik kosong tidak menambah apa pun).
  const repaired = [
    ...(r.removed ? ['reasoning_removed'] : []),  // Blok penalaran ada yang dibuang
    ...(fenced !== r.text ? ['code_fence_removed'] : []),  // Pagar kode markdown dibuang
    ...(slice !== fenced ? ['json_extracted'] : []),  // JSON diambil dari teks yang punya kalimat lain di sekitarnya
  ]
  // `text: slice` = JSON polos. `warnings: []` selalu kosong karena fungsi ini tidak membuat peringatan.
  return { ok: true, text: slice, warnings: [], repaired }
}
