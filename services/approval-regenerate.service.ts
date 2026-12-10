/**
 * services/approval-regenerate.service.ts: tombol "Tulis ulang" pada layar persetujuan: menulis ulang surat lamaran pada persetujuan yang masih `pending` lewat AI, lalu menyimpannya.
 *
 * PERAN FILE
 * Pengguna di /approvals bisa meminta AI menulis ulang suratnya (opsional dengan instruksi seperti "lebih singkat"). Fungsi `regenerateApprovalCoverLetter` membaca persetujuan milik pengguna, menyusun fakta profil (agar AI tidak mengarang),
 * memanggil AI (rantai Numes, Gemini, OpenRouter, Groq, Anthropic terakhir) untuk draf, membersihkannya, MEMERIKSA hasilnya (penjaga klaim dan angka pengalaman, satu percobaan ulang bila angkanya menyimpang), menyimpan, dan mengembalikan peringatan untuk layar.
 * Tidak ada yang dikirim ke perusahaan; pengguna tetap harus menyetujui versi yang tampil (human-in-the-loop). Penanda UAT-064 menandai fungsi utama BEKU (lolos uji end-to-end).
 *
 * POSISI DI ALUR APPLIFY
 * - Dipanggil api/routes/approval.ts (prefix /api/approvals, rute POST /:id/regenerate) dengan `aiPipelineService` sebagai `ai` (services/ai-pipeline.service.ts). Rute menangkap `ApprovalNotFoundError` (404), `ApprovalExpiredError` (410), `EmptyDraftError`/`AiFailedError` (502).
 * - Memanggil: services/ai-output-guard.ts (`sanitizeLetter`, `checkGrounding`), services/experience-figure.ts (`findExperienceMismatches`, `experienceMismatchNote`), services/claim-guards.ts (`buildClaimFacts`, `applyClaimGuards`),
 *   services/approval-answers.service.ts (`experienceYearsFromAnswers`, `loadDeclaredYears`, `reflagExperienceMismatch`). Database lewat klien yang diteruskan pemanggil (`RegenerateDb`).
 *
 * ANALOGI LARAVEL
 * Mirip Action/Service class `RegenerateCoverLetter::handle($approval)`: baca model, panggil layanan eksternal (AI) dengan Policy "hanya milik user dan masih pending", validasi hasil, `update()` bersyarat, kembalikan DTO.
 *
 * DAFTAR ISI
 * - DEFAULT_REGENERATE_INSTRUCTIONS, MAX_INSTRUCTIONS, REGENERATE_BUDGET_MS, REGENERATE_RETRY_MIN_MS: konstanta.
 * - ApprovalNotFoundError, ApprovalExpiredError, EmptyDraftError, AiFailedError: galat dengan `statusCode`.
 * - RegenerateDb, RegenerateAI: antarmuka yang disuntikkan.
 * - cleanInstructions, cleanLetter: pembersih.
 * - regenerateApprovalCoverLetter: fungsi utama.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa UPDATE dibatasi `status = 'pending'`? Bila persetujuan sudah disetujui atau ditolak selagi AI berpikir, suratnya tidak boleh berubah di bawah pengguna.
 * 2. Bagaimana mencegah AI mengarang angka pengalaman? Angka resmi dari profil/pengaturan dikirim ke prompt, hasilnya diperiksa `findExperienceMismatches`, satu percobaan ulang bila menyimpang, dan sisa penyimpangan menjadi peringatan di layar.
 * 3. Berapa lama maksimal "Tulis ulang"? Satu anggaran waktu bersama untuk draf pertama dan percobaan ulang (bawaan 90 detik, env `AI_CHAIN_BUDGET_MS`); percobaan ulang hanya bila sisa waktu >= 15 detik.
 */
/**
 * Tombol "Tulis ulang" di layar persetujuan: surat lamaran pada permintaan persetujuan yang masih pending
 * ditulis ulang lewat AIPipelineService (Numes, Gemini, OpenRouter, Groq, Anthropic terakhir), lalu disimpan.
 * Tidak ada yang dikirim; pengguna tetap harus menyetujui versi yang tampil di layar.
 */

// Dari ai-output-guard.ts: `sanitizeLetter` (membersihkan balasan model), `checkGrounding` (membandingkan angka di hasil dengan teks asal untuk mendeteksi angka karangan), tipe `OutputWarning`.
import { checkGrounding, sanitizeLetter, type OutputWarning } from './ai-output-guard.js'  // `checkGrounding`: cari angka di surat baru yang tak ada di surat asli; `sanitizeLetter`: bersihkan balasan model; `OutputWarning`: tipe peringatan (services/ai-output-guard.ts)
// Dari experience-figure.ts: pemeriksa angka lama pengalaman dan penyusun catatannya.
import { experienceMismatchNote, findExperienceMismatches } from './experience-figure.js'  // penjaga angka lama pengalaman: temukan yang menyimpang dan susun catatannya (services/experience-figure.ts)
// Dari claim-guards.ts: `buildClaimFacts` (fakta resmi dari data profil), `applyClaimGuards` (membuang kalimat klaim yang tidak didukung fakta), tipe `ClaimFacts`.
import { applyClaimGuards, buildClaimFacts, type ClaimFacts } from './claim-guards.js'  // penjaga klaim: buat fakta resmi dari profil dan buang kalimat yang tak didukung fakta (services/claim-guards.ts)
// Dari approval-answers.service.ts: `experienceYearsFromAnswers` (angka tahun dari kartu jawaban), `loadDeclaredYears` (angka dari pengaturan/profil), `reflagExperienceMismatch` (hitung ulang penanda kartu), tipe `ApprovalAnswer`.
import {
  experienceYearsFromAnswers,  // angka tahun dari kartu jawaban
  loadDeclaredYears,  // angka tahun dari pengaturan atau profil
  reflagExperienceMismatch,  // hitung ulang penanda ketidakcocokan pengalaman pada kartu
  type ApprovalAnswer,  // tipe satu kartu jawaban
} from './approval-answers.service.js'

// Instruksi bawaan bila pengguna tidak menulis (bahasa Inggris karena dikirim ke model): "Make it more concise and highlight relevant experience". `MAX_INSTRUCTIONS` = 500 karakter.
export const DEFAULT_REGENERATE_INSTRUCTIONS = 'Make it more concise and highlight relevant experience'  // instruksi bawaan bila pengguna tidak menulis (Inggris, karena dikirim ke model)
const MAX_INSTRUCTIONS = 500  // instruksi dipotong maksimal 500 karakter

// Empat kelas galat sederhana (turunan `Error`) dengan `statusCode` HTTP tetap: ApprovalNotFoundError 404, ApprovalExpiredError 410, EmptyDraftError 502 (AI mengembalikan surat kosong), AiFailedError 502 (AI gagal). Rute memakai `statusCode` untuk membalas.
export class ApprovalNotFoundError extends Error {
  readonly statusCode = 404  // persetujuan tidak ditemukan: status 404
}
export class ApprovalExpiredError extends Error {
  readonly statusCode = 410  // persetujuan sudah kedaluwarsa: status 410
}
// REGENERATE_BUDGET_MS: anggaran waktu total satu "Tulis ulang" (draf + satu percobaan ulang). Dari env `AI_CHAIN_BUDGET_MS` bila angka positif, selain itu 90.000 ms (`90_000`). `Number(undefined)` bernilai NaN sehingga `> 0` salah dan bawaan dipakai.
// `REGENERATE_RETRY_MIN_MS` (15.000 ms): sisa waktu minimum agar percobaan ulang dilakukan; kurang dari itu draf pertama dipakai dengan peringatan.
/** Anggaran waktu satu "Tulis ulang surat" (draf + satu percobaan ulang), sama dengan anggaran rantai AI bawaan. */
const REGENERATE_BUDGET_MS = Number(process.env.AI_CHAIN_BUDGET_MS) > 0 ? Number(process.env.AI_CHAIN_BUDGET_MS) : 90_000  // anggaran waktu total: dari env `AI_CHAIN_BUDGET_MS` bila angka positif, selain itu 90 detik
/** Sisa waktu minimum untuk mencoba ulang; kurang dari ini, draf pertama dipakai dengan peringatan. */
const REGENERATE_RETRY_MIN_MS = 15_000  // sisa waktu minimal untuk percobaan ulang: 15 detik

export class EmptyDraftError extends Error {
  readonly statusCode = 502  // AI mengembalikan draf kosong: status 502
}
export class AiFailedError extends Error {
  readonly statusCode = 502  // AI gagal: status 502
}

// RegenerateDb: antarmuka database minimal (`from(tabel)`); longgar agar mudah ditiru di tes.
export interface RegenerateDb {
  from(table: string): any  // hanya butuh `from(tabel)`; longgar supaya mudah ditiru di tes
}

// RegenerateAI: antarmuka layanan AI yang disuntikkan: `regenerateCoverLetter(p)` menerima surat asli, instruksi, judul, perusahaan, deskripsi, id pengguna, angka pengalaman resmi, fakta klaim, durasi salah yang dilarang diulang (`avoidClaims`), dan `deadlineAt` bersama; mengembalikan teks surat. `lastModelUsed` = nama model yang dipakai.
export interface RegenerateAI {
  regenerateCoverLetter(p: {  // fungsi penulis ulang surat yang disuntikkan:
    original: string  // surat asli
    instructions: string  // instruksi pengguna
    jobTitle: string  // judul lowongan
    company: string  // perusahaan
    jobDescription: string  // deskripsi lowongan
    userId?: string  // id pengguna (opsional)
    /** Angka lama pengalaman dari profil/pengaturan (BL-017); surat hasil tulis ulang hanya boleh memuat angka ini. */
    experienceYears?: number
    claimFacts?: ClaimFacts  // fakta resmi untuk penjaga klaim (opsional)
    /** Durasi pengalaman yang masih salah pada percobaan sebelumnya, dilarang diulang. */
    avoidClaims?: string[]
    /** Batas waktu bersama (epoch ms) untuk draf pertama dan percobaan ulang. */
    deadlineAt?: number
  }): Promise<string>  // hasil: teks surat baru
  lastModelUsed?: string | null  // model yang dipakai pada panggilan terakhir
}

// cleanInstructions: membersihkan instruksi pengguna: bukan string = kosong; rapatkan spasi dan `trim`; kosong = instruksi bawaan; dipotong 500 karakter.
export function cleanInstructions(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : ''  // bukan teks: kosong; selain itu rapatkan spasi dan pangkas
  return (text || DEFAULT_REGENERATE_INSTRUCTIONS).slice(0, MAX_INSTRUCTIONS)  // kosong memakai instruksi bawaan, lalu potong 500 karakter
}

// cleanLetter: membersihkan balasan model dengan `sanitizeLetter(raw).text`: pagar kode, blok penalaran `<think>`, kalimat pembuka ("Here is the letter:"), dan tebal markdown dibuang; isi surat dipertahankan. Juga melindungi bila implementasi AI lain yang disuntikkan.
/**
 * Clean the model's reply: code fences, <think> reasoning blocks, a "Here is the letter:" preamble and markdown
 * bold are removed; the body itself is kept as written. (The pipeline already vets replies; this also covers a
 * different AI implementation passed in.)
 */
export function cleanLetter(raw: string): string {
  return sanitizeLetter(raw).text  // ambil teks bersih dari hasil `sanitizeLetter`
}

// Fungsi inti `regenerateApprovalCoverLetter` (BEKU, jangan diubah).
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
// regenerateApprovalCoverLetter: menulis ulang surat pada persetujuan pending.
//
// Parameter: `db`, `ai` (RegenerateAI), `args` ({ userId, approvalId, instructions?, now? }). Nilai kembali: `{ coverLetter, model, warnings, answers }`.
// Langkah kerja:
// 1. Baca persetujuan. Padanan SQL: `SELECT * FROM approval_requests WHERE id = ? AND user_id = ? AND status = 'pending' LIMIT 1`. Tidak ada = `ApprovalNotFoundError` (404); `expires_at` sudah lewat = `ApprovalExpiredError` (410).
// 2. Baca deskripsi lowongan dari `jobs` (bila ada `job_id`).
// 3. Tentukan angka pengalaman resmi: dari kartu jawaban tersimpan, lalu Pengaturan Otomasi/profil (`??` urutan prioritas).
// 4. Kumpulkan fakta klaim paralel dari tiga tabel (`work_experiences`, `education`, `user_skills`) dengan `Promise.all`; tiap query dibungkus agar galat menjadi null; bila data utama kosong, perilaku lama dipertahankan tanpa fakta.
// 5. `draftOnce`: panggil AI dengan batas waktu bersama; galat AI dicatat di log server (teks asli tidak ke klien) dan menjadi `AiFailedError`; hasil dibersihkan lalu dilewatkan penjaga klaim.
// 6. Draf kosong = `EmptyDraftError`. Periksa angka pengalaman; bila menyimpang dan waktu cukup, SATU percobaan ulang dengan durasi salah disebut di prompt; percobaan ulang dipakai hanya bila penyimpangannya tidak lebih banyak; galatnya tidak membuang draf pertama.
// 7. Bila ada kartu jawaban tersimpan, hitung ulang penanda "Total pengalaman kerja" terhadap surat baru.
// 8. UPDATE `approval_requests` (surat dan, bila berubah, jawaban) dengan syarat `status = 'pending'`.
// 9. Hitung peringatan: `checkGrounding` (angka yang tidak ada di surat asli, kecuali angka pengalaman resmi) dan catatan bila angka pengalaman masih menyimpang.
// Efek samping: memanggil AI (berbayar), MENULIS `approval_requests`. Kalau diubah: bila syarat `pending` pada UPDATE dibuang, surat bisa berubah sesudah pengguna menyetujui; bila penjaga klaim dibuang, AI bebas menulis gelar atau pengalaman yang tidak ada.
export async function regenerateApprovalCoverLetter(
  db: RegenerateDb,  // klien database
  ai: RegenerateAI,  // layanan AI
  args: { userId: string; approvalId: string; instructions?: unknown; now?: Date }  // argumen: id pengguna, id persetujuan, instruksi (opsional), waktu patokan (opsional)
): Promise<{ coverLetter: string; model: string | null; warnings: OutputWarning[]; answers: ApprovalAnswer[] | null }> {  // hasil: surat baru, model, peringatan, dan kartu jawaban yang mungkin diperbarui
  const now = args.now ?? new Date()  // waktu patokan
  const { data: row, error } = await db  // baca persetujuan: SELECT * FROM approval_requests WHERE id = ? AND user_id = ? AND status = 'pending' LIMIT 1
    .from('approval_requests')  // tabel persetujuan
    .select('*')  // ambil semua kolom
    .eq('id', args.approvalId)  // id persetujuan
    .eq('user_id', args.userId)  // hanya milik pengguna ini
    .eq('status', 'pending')  // hanya yang masih menunggu keputusan
    .maybeSingle()  // 0 atau 1 baris
  if (error || !row) throw new ApprovalNotFoundError('Approval request not found')  // tidak ada atau galat: 404
  if (new Date(row.expires_at).getTime() <= now.getTime()) throw new ApprovalExpiredError('Approval request has expired')  // sudah lewat `expires_at`: 410

  let jobDescription = ''  // deskripsi lowongan, mulai kosong
  if (row.job_id) {  // ada lowongan terkait
    const { data: job } = await db.from('jobs').select('description').eq('id', row.job_id).maybeSingle()  // SELECT description FROM jobs WHERE id = ? LIMIT 1
    jobDescription = String(job?.description ?? '')  // simpan deskripsi (kosong bila tak ada)
  }

  // (Angka pengalaman resmi) Urutan prioritas sama dengan POST /api/approvals: nilai di jawaban tersimpan dulu, lalu Pengaturan Otomasi/profil. Operator `??` memilih yang pertama tidak null; `await` di dalam ekspresi memanggil database hanya bila perlu.
  // STATUS BL-017: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/experience-figure-regenerate.test.ts) | E2E BELUM
  // Satu angka lama pengalaman, urutan sama dengan POST /api/approvals: nilai di jawaban tersimpan, lalu Pengaturan
  // Otomasi/profil. Surat hasil tulis ulang diperiksa terhadap angka itu; yang menyimpang dicoba ulang sekali.
  const storedAnswers: ApprovalAnswer[] | null = Array.isArray(row.answers) && row.answers.length > 0 ? row.answers : null  // kartu jawaban tersimpan (null bila kosong)
  const figureYears = (storedAnswers ? experienceYearsFromAnswers(storedAnswers) : null) ?? (await loadDeclaredYears(db, args.userId))  // angka pengalaman resmi: dari kartu tersimpan, cadangan dari pengaturan atau profil
  // STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
  let claimFacts: ClaimFacts | undefined  // fakta klaim untuk penjaga (undefined bila tak terbaca)
  try {  // galat membaca data profil ditangkap di `catch`
    // `safeQuery`: pembungkus query yang menelan galat dan mengembalikan null, supaya kegagalan membaca satu tabel tidak menggagalkan seluruh tulis ulang.
    const safeQuery = async (fn: () => Promise<any>) => {  // pembungkus query: galat jadi null supaya satu tabel gagal tidak membatalkan semuanya
      try {  // coba jalankan query
        return await fn()  // kembalikan hasilnya
      } catch {  // gagal: null
        return null
      }
    }
    // Tiga query berjalan PARALEL. Padanan SQL: `SELECT role_title, description, start_date, end_date, is_current FROM work_experiences WHERE user_id = ? LIMIT 100`; `SELECT degree, field_of_study, institution, start_year, end_year, is_current, gpa, max_gpa FROM education WHERE user_id = ? LIMIT 20`; `SELECT name, category, proficiency_level FROM user_skills WHERE user_id = ? LIMIT 100`.
    const [work, education, skills] = await Promise.all([  // tiga query paralel: pengalaman kerja, pendidikan, skill
      safeQuery(() => db.from('work_experiences').select('role_title, description, start_date, end_date, is_current').eq('user_id', args.userId).limit(100)),  // SELECT role_title, description, start_date, end_date, is_current FROM work_experiences WHERE user_id = ? LIMIT 100
      safeQuery(() => db.from('education').select('degree, field_of_study, institution, start_year, end_year, is_current, gpa, max_gpa').eq('user_id', args.userId).limit(20)),  // SELECT degree, field_of_study, institution, ... FROM education WHERE user_id = ? LIMIT 100
      safeQuery(() => db.from('user_skills').select('name, category, proficiency_level').eq('user_id', args.userId).limit(100)),  // SELECT name, category, proficiency_level FROM user_skills WHERE user_id = ? LIMIT 100
    ])
    if (work && !work.error && education && !education.error && (Array.isArray(work.data) || Array.isArray(education.data))) {  // pengalaman dan pendidikan terbaca tanpa galat dan setidaknya satu berisi larik
      const hasSkills = Boolean(skills && !skills.error && Array.isArray(skills.data))  // skill terbaca atau tidak
      claimFacts = buildClaimFacts({  // susun fakta klaim resmi dari data profil
        workExperiences: work.data,  // pengalaman kerja
        education: education.data,  // pendidikan
        ...(hasSkills ? { skills: skills.data } : {}),  // skill hanya bila terbaca
      })
      if (!hasSkills) claimFacts.languages = null  // skill tak terbaca: daftar bahasa tidak diketahui (null)
    }
  } catch { /* Legacy callers without profile access keep their existing behavior. */ }  // galat lain: perilaku lama dipertahankan

  // Satu batas waktu untuk draf pertama dan percobaan ulang (`deadlineAt = sekarang + anggaran`), supaya tulis ulang tidak memakan dua kali anggaran rantai AI.
  // STATUS BL-017: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/experience-figure-regenerate.test.ts) | E2E BELUM
  // Satu batas waktu untuk draf pertama dan percobaan ulang, supaya tulis ulang tidak bisa memakan dua kali anggaran rantai AI.
  const deadlineAt = Date.now() + REGENERATE_BUDGET_MS  // batas waktu bersama untuk draf pertama dan percobaan ulang
  const draftOnce = async (avoidClaims?: string[]): Promise<string> => {  // satu kali menulis draf; `avoidClaims` = durasi salah yang dilarang diulang
    let drafted: string  // teks draf
    try {  // galat AI ditangkap di `catch`
      drafted = await ai.regenerateCoverLetter({  // panggil model untuk menulis ulang surat
        deadlineAt,  // batas waktu bersama
        original: String(row.cover_letter ?? ''),  // surat asli
        instructions: cleanInstructions(args.instructions),  // instruksi yang sudah dibersihkan
        jobTitle: row.job_title,  // judul lowongan
        company: row.company,  // perusahaan
        jobDescription,  // deskripsi lowongan
        userId: args.userId,  // id pengguna
        // Spread bersyarat: properti hanya ditambahkan bila nilainya ada (`...(kondisi ? { k: v } : {})`; spread dari objek kosong tidak menambah apa-apa). Pola sama untuk `claimFacts` dan `avoidClaims`.
        ...(figureYears !== null ? { experienceYears: figureYears } : {}),
        ...(claimFacts ? { claimFacts } : {}),  // angka pengalaman resmi bila ada
        ...(avoidClaims && avoidClaims.length > 0 ? { avoidClaims } : {}),  // fakta klaim bila ada
      })  // larangan durasi salah bila ada
    } catch (e: any) {  // AI gagal
      // Teks galat penyedia AI hanya untuk log server; klien menerima pesan tetap.
      console.warn('[regenerate] AI gagal menulis ulang:', String(e?.message ?? e).slice(0, 200))
      throw new AiFailedError('AI tidak bisa menulis ulang saat ini. Coba lagi nanti.')  // lempar galat dengan pesan tetap (rincian hanya di log)
    }
    return applyClaimGuards(cleanLetter(drafted ?? ''), claimFacts).text  // bersihkan balasan, buang kalimat klaim yang tak didukung fakta, ambil teksnya
  }

  let coverLetter = await draftOnce()  // tulis draf pertama
  if (!coverLetter) throw new EmptyDraftError('AI returned an empty cover letter')  // draf kosong: 502

  // Penyimpangan hanya diperiksa bila ada angka resmi DAN fakta klaim tidak menyediakan pembagian pengalaman sendiri (`!claimFacts?.experience`).
  let mismatches = figureYears !== null && !claimFacts?.experience ? findExperienceMismatches(coverLetter, figureYears) : []  // cari angka pengalaman yang menyimpang dari angka resmi (kosong bila tak perlu)
  // Percobaan ulang hanya bila sisa anggaran masih cukup untuk satu panggilan model.
  if (figureYears !== null && mismatches.length > 0 && deadlineAt - Date.now() > REGENERATE_RETRY_MIN_MS) {  // percobaan ulang hanya bila masih menyimpang dan sisa waktu cukup
    // Satu percobaan ulang, dengan durasi yang salah disebut di prompt. Bila percobaan ulang gagal atau kosong, draf
    // pertama tetap dipakai (dengan peringatan); galat percobaan ulang tidak boleh membuang surat yang sudah ada.
    try {
      // `[...new Set(...)]` membuang durasi salah yang kembar sebelum dikirim sebagai "jangan ulangi" ke AI.
      const retry = await draftOnce([...new Set(mismatches.map((m) => m.text))])  // tulis ulang dengan larangan durasi salah (tanpa duplikat)
      if (retry) {  // percobaan ulang menghasilkan teks
        const retryMismatches = findExperienceMismatches(retry, figureYears)  // cek penyimpangan pada hasil ulang
        if (retryMismatches.length <= mismatches.length) {  // pakai hasil ulang hanya bila tidak lebih buruk dari draf pertama
          coverLetter = retry  // ganti surat
          mismatches = retryMismatches  // ganti daftar penyimpangan
        }
      }
    } catch {  // percobaan ulang gagal: draf pertama dipertahankan
      /* draf pertama dipertahankan */
    }
  }

  // Penanda kartu "Total pengalaman kerja (tahun)" dihitung ulang dari surat baru: catatan basi hilang, atau catatan
  // baru muncul. Disimpan bersama suratnya. Tanpa jawaban tersimpan, hanya suratnya yang ditulis.
  let nextAnswers: ApprovalAnswer[] | null = null  // kartu jawaban baru (null bila tak berubah)
  if (storedAnswers) {  // hanya bila ada kartu tersimpan
    const reflagged = reflagExperienceMismatch(storedAnswers, coverLetter, claimFacts?.experience ? null : figureYears)  // hitung ulang penanda pengalaman dari surat baru
    // Perbandingan lewat `JSON.stringify` (cara sederhana membandingkan dua struktur): kartu hanya ditulis ulang bila hasilnya berubah.
    if (JSON.stringify(reflagged) !== JSON.stringify(storedAnswers)) nextAnswers = reflagged  // simpan kartu hanya bila berubah
  }

  // Guarded on 'pending': a request approved or rejected meanwhile is not touched.
  const { error: upErr } = await db  // UPDATE approval_requests SET cover_letter = ?, [answers = ?] WHERE id = ? AND user_id = ? AND status = 'pending'
    .from('approval_requests')  // tabel persetujuan
    .update({ cover_letter: coverLetter, ...(nextAnswers ? { answers: nextAnswers } : {}) })  // ubah surat, dan kartu bila berubah
    .eq('id', args.approvalId)  // id persetujuan
    .eq('user_id', args.userId)  // hanya milik pengguna ini
    .eq('status', 'pending')  // hanya selama masih pending (tidak menimpa yang sudah disetujui)
  if (upErr) throw new Error(`could not save regenerated cover letter: ${upErr.message}`)  // gagal menyimpan: lempar galat

  // The rewrite may not add facts. Numbers and percentages that the original letter did not contain are returned
  // as warnings for the approval screen (the user decides; nothing is silently trusted). The profile's experience
  // figure is a legitimate number even when the original letter said something else.
  const warnings: OutputWarning[] = checkGrounding(  // periksa angka dan persentase baru di surat dibanding surat asli
    coverLetter,  // surat baru
    {  // acuan: surat asli
      text: String(row.cover_letter ?? ''),  // surat asli sebagai teks
      ...(figureYears !== null ? { extraNumbers: [figureYears, Math.round(figureYears * 12)] } : {}),  // angka pengalaman resmi (dan dalam bulan) dianggap sah
    },
    { sections: false }  // tanpa pemeriksaan bagian
  )
  if (figureYears !== null && mismatches.length > 0) {  // masih ada penyimpangan pengalaman
    // Sama dengan generateCoverLetter: surat yang masih menyebut angka lain dilaporkan sebagai peringatan.
    const values = [...new Set(mismatches.map((m) => m.text))]  // durasi salah tanpa duplikat
    warnings.push({  // tambahkan peringatan
      kind: 'unsupported_number',  // jenis peringatan: angka tak didukung
      values: values.slice(0, 12),  // maksimal 12 nilai
      count: values.length,  // jumlah nilai
      message: experienceMismatchNote(mismatches, figureYears, 'Surat'),  // pesan penjelasan untuk layar persetujuan
    })
  }
  return { coverLetter, model: ai.lastModelUsed ?? null, warnings, answers: nextAnswers ?? storedAnswers }  // kembalikan surat baru, model, peringatan, dan kartu terbaru (atau kartu lama)
}
