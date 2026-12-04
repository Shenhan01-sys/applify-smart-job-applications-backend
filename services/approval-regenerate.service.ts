/**
 * Tombol "Tulis ulang" di layar persetujuan: surat lamaran pada permintaan persetujuan yang masih pending
 * ditulis ulang lewat AIPipelineService (Numes, Gemini, OpenRouter, Groq, Anthropic terakhir), lalu disimpan.
 * Tidak ada yang dikirim; pengguna tetap harus menyetujui versi yang tampil di layar.
 */

import { checkGrounding, sanitizeLetter, type OutputWarning } from './ai-output-guard.js'
import { experienceMismatchNote, findExperienceMismatches } from './experience-figure.js'
import { applyClaimGuards, buildClaimFacts, type ClaimFacts } from './claim-guards.js'
import {
  experienceYearsFromAnswers,
  loadDeclaredYears,
  reflagExperienceMismatch,
  type ApprovalAnswer,
} from './approval-answers.service.js'

export const DEFAULT_REGENERATE_INSTRUCTIONS = 'Make it more concise and highlight relevant experience'
const MAX_INSTRUCTIONS = 500

export class ApprovalNotFoundError extends Error {
  readonly statusCode = 404
}
export class ApprovalExpiredError extends Error {
  readonly statusCode = 410
}
/** Anggaran waktu satu "Tulis ulang surat" (draf + satu percobaan ulang), sama dengan anggaran rantai AI bawaan. */
const REGENERATE_BUDGET_MS = Number(process.env.AI_CHAIN_BUDGET_MS) > 0 ? Number(process.env.AI_CHAIN_BUDGET_MS) : 90_000
/** Sisa waktu minimum untuk mencoba ulang; kurang dari ini, draf pertama dipakai dengan peringatan. */
const REGENERATE_RETRY_MIN_MS = 15_000

export class EmptyDraftError extends Error {
  readonly statusCode = 502
}
export class AiFailedError extends Error {
  readonly statusCode = 502
}

export interface RegenerateDb {
  from(table: string): any
}

export interface RegenerateAI {
  regenerateCoverLetter(p: {
    original: string
    instructions: string
    jobTitle: string
    company: string
    jobDescription: string
    userId?: string
    /** Angka lama pengalaman dari profil/pengaturan (BL-017); surat hasil tulis ulang hanya boleh memuat angka ini. */
    experienceYears?: number
    claimFacts?: ClaimFacts
    /** Durasi pengalaman yang masih salah pada percobaan sebelumnya, dilarang diulang. */
    avoidClaims?: string[]
    /** Batas waktu bersama (epoch ms) untuk draf pertama dan percobaan ulang. */
    deadlineAt?: number
  }): Promise<string>
  lastModelUsed?: string | null
}

export function cleanInstructions(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : ''
  return (text || DEFAULT_REGENERATE_INSTRUCTIONS).slice(0, MAX_INSTRUCTIONS)
}

/**
 * Clean the model's reply: code fences, <think> reasoning blocks, a "Here is the letter:" preamble and markdown
 * bold are removed; the body itself is kept as written. (The pipeline already vets replies; this also covers a
 * different AI implementation passed in.)
 */
export function cleanLetter(raw: string): string {
  return sanitizeLetter(raw).text
}

// STATUS UAT-064: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E BELUM
export async function regenerateApprovalCoverLetter(
  db: RegenerateDb,
  ai: RegenerateAI,
  args: { userId: string; approvalId: string; instructions?: unknown; now?: Date }
): Promise<{ coverLetter: string; model: string | null; warnings: OutputWarning[]; answers: ApprovalAnswer[] | null }> {
  const now = args.now ?? new Date()
  const { data: row, error } = await db
    .from('approval_requests')
    .select('*')
    .eq('id', args.approvalId)
    .eq('user_id', args.userId)
    .eq('status', 'pending')
    .maybeSingle()
  if (error || !row) throw new ApprovalNotFoundError('Approval request not found')
  if (new Date(row.expires_at).getTime() <= now.getTime()) throw new ApprovalExpiredError('Approval request has expired')

  let jobDescription = ''
  if (row.job_id) {
    const { data: job } = await db.from('jobs').select('description').eq('id', row.job_id).maybeSingle()
    jobDescription = String(job?.description ?? '')
  }

  // STATUS BL-017: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/experience-figure-regenerate.test.ts) | E2E BELUM
  // Satu angka lama pengalaman, urutan sama dengan POST /api/approvals: nilai di jawaban tersimpan, lalu Pengaturan
  // Otomasi/profil. Surat hasil tulis ulang diperiksa terhadap angka itu; yang menyimpang dicoba ulang sekali.
  const storedAnswers: ApprovalAnswer[] | null = Array.isArray(row.answers) && row.answers.length > 0 ? row.answers : null
  const figureYears = (storedAnswers ? experienceYearsFromAnswers(storedAnswers) : null) ?? (await loadDeclaredYears(db, args.userId))
  // STATUS UAT-064: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/integration/uat064-claims.test.ts) | E2E BELUM
  let claimFacts: ClaimFacts | undefined
  try {
    const safeQuery = async (fn: () => Promise<any>) => {
      try {
        return await fn()
      } catch {
        return null
      }
    }
    const [work, education, skills, achievements] = await Promise.all([
      safeQuery(() => db.from('work_experiences').select('role_title, description, start_date, end_date, is_current').eq('user_id', args.userId).limit(100)),
      safeQuery(() => db.from('education').select('degree, field_of_study, institution, start_year, end_year, is_current, gpa, max_gpa').eq('user_id', args.userId).limit(20)),
      safeQuery(() => db.from('user_skills').select('name, category, proficiency_level').eq('user_id', args.userId).limit(100)),
      safeQuery(() => db.from('achievements').select('title, issuer, achievement_date, description').eq('user_id', args.userId).limit(50)),
    ])
    if (work && !work.error && education && !education.error && (Array.isArray(work.data) || Array.isArray(education.data))) {
      const hasSkills = Boolean(skills && !skills.error && Array.isArray(skills.data))
      const hasAchievements = Boolean(achievements && !achievements.error && Array.isArray(achievements.data))
      claimFacts = buildClaimFacts({
        workExperiences: work.data,
        education: education.data,
        ...(hasSkills ? { skills: skills.data } : {}),
        ...(hasAchievements ? { achievements: achievements.data } : {}),
      })
      if (!hasSkills) claimFacts.languages = null
      if (!hasAchievements) claimFacts.achievements = null
    }
  } catch { /* Legacy callers without profile access keep their existing behavior. */ }

  // STATUS BL-017: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/experience-figure-regenerate.test.ts) | E2E BELUM
  // Satu batas waktu untuk draf pertama dan percobaan ulang, supaya tulis ulang tidak bisa memakan dua kali anggaran rantai AI.
  const deadlineAt = Date.now() + REGENERATE_BUDGET_MS
  const draftOnce = async (avoidClaims?: string[]): Promise<string> => {
    let drafted: string
    try {
      drafted = await ai.regenerateCoverLetter({
        deadlineAt,
        original: String(row.cover_letter ?? ''),
        instructions: cleanInstructions(args.instructions),
        jobTitle: row.job_title,
        company: row.company,
        jobDescription,
        userId: args.userId,
        ...(figureYears !== null ? { experienceYears: figureYears } : {}),
        ...(claimFacts ? { claimFacts } : {}),
        ...(avoidClaims && avoidClaims.length > 0 ? { avoidClaims } : {}),
      })
    } catch (e: any) {
      // Teks galat penyedia AI hanya untuk log server; klien menerima pesan tetap.
      console.warn('[regenerate] AI gagal menulis ulang:', String(e?.message ?? e).slice(0, 200))
      throw new AiFailedError('AI tidak bisa menulis ulang saat ini. Coba lagi nanti.')
    }
    return applyClaimGuards(cleanLetter(drafted ?? ''), claimFacts).text
  }

  let coverLetter = await draftOnce()
  if (!coverLetter) throw new EmptyDraftError('AI returned an empty cover letter')

  let mismatches = figureYears !== null && !claimFacts?.experience ? findExperienceMismatches(coverLetter, figureYears) : []
  // Percobaan ulang hanya bila sisa anggaran masih cukup untuk satu panggilan model.
  if (figureYears !== null && mismatches.length > 0 && deadlineAt - Date.now() > REGENERATE_RETRY_MIN_MS) {
    // Satu percobaan ulang, dengan durasi yang salah disebut di prompt. Bila percobaan ulang gagal atau kosong, draf
    // pertama tetap dipakai (dengan peringatan); galat percobaan ulang tidak boleh membuang surat yang sudah ada.
    try {
      const retry = await draftOnce([...new Set(mismatches.map((m) => m.text))])
      if (retry) {
        const retryMismatches = findExperienceMismatches(retry, figureYears)
        if (retryMismatches.length <= mismatches.length) {
          coverLetter = retry
          mismatches = retryMismatches
        }
      }
    } catch {
      /* draf pertama dipertahankan */
    }
  }

  // Penanda kartu "Total pengalaman kerja (tahun)" dihitung ulang dari surat baru: catatan basi hilang, atau catatan
  // baru muncul. Disimpan bersama suratnya. Tanpa jawaban tersimpan, hanya suratnya yang ditulis.
  let nextAnswers: ApprovalAnswer[] | null = null
  if (storedAnswers) {
    const reflagged = reflagExperienceMismatch(storedAnswers, coverLetter, claimFacts?.experience ? null : figureYears)
    if (JSON.stringify(reflagged) !== JSON.stringify(storedAnswers)) nextAnswers = reflagged
  }

  // Guarded on 'pending': a request approved or rejected meanwhile is not touched.
  const { error: upErr } = await db
    .from('approval_requests')
    .update({ cover_letter: coverLetter, ...(nextAnswers ? { answers: nextAnswers } : {}) })
    .eq('id', args.approvalId)
    .eq('user_id', args.userId)
    .eq('status', 'pending')
  if (upErr) throw new Error(`could not save regenerated cover letter: ${upErr.message}`)

  // The rewrite may not add facts. Numbers and percentages that the original letter did not contain are returned
  // as warnings for the approval screen (the user decides; nothing is silently trusted). The profile's experience
  // figure is a legitimate number even when the original letter said something else.
  const warnings: OutputWarning[] = checkGrounding(
    coverLetter,
    {
      text: String(row.cover_letter ?? ''),
      ...(figureYears !== null ? { extraNumbers: [figureYears, Math.round(figureYears * 12)] } : {}),
    },
    { sections: false }
  )
  if (figureYears !== null && mismatches.length > 0) {
    // Sama dengan generateCoverLetter: surat yang masih menyebut angka lain dilaporkan sebagai peringatan.
    const values = [...new Set(mismatches.map((m) => m.text))]
    warnings.push({
      kind: 'unsupported_number',
      values: values.slice(0, 12),
      count: values.length,
      message: experienceMismatchNote(mismatches, figureYears, 'Surat'),
    })
  }
  return { coverLetter, model: ai.lastModelUsed ?? null, warnings, answers: nextAnswers ?? storedAnswers }
}
