import { COUNTRY_QUESTION, mergeProfileIntoSettings, type AnswersDb, type ApprovalAnswer } from './approval-answers.service.js'
import { COUNTRY_BOUND_QUESTIONS, explainCountryBound } from './country-bound-questions.js'

// STATUS UAT-049: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/country-bound-questions.test.ts, tests/country-bound-cards.test.ts) | E2E BELUM
/**
 * Alasan di kartu pribadi yang terikat negara (UAT-049 / REQ-057). Kartu "Butuh sponsor visa?" hanya dibuat saat
 * persetujuan dibuat bila relevan (standardQuestions). Alasannya sendiri dihitung di sini, saat persetujuan dikirim ke
 * layar, bukan disimpan di approval_requests.answers: penyegaran kartu saat dibaca (refreshApprovalAnswers) membangun
 * ulang kartu berbasis pengaturan tanpa kolom `reason`, jadi alasan yang disimpan akan terhapus pada pembacaan pertama.
 *
 * Persetujuan pending yang dibuat sebelum perbaikan ini masih menyimpan kartu visa untuk semua lowongan. Pada layar,
 * kartu itu dibuang bila tidak relevan dan diberi alasan bila relevan, memakai aturan yang sama dengan pembuatan.
 * Baris approval_requests tidak diubah. Tidak pernah melempar: gagal membaca lowongan atau pengaturan mengembalikan baris apa adanya.
 *
 * Negara pelamar diambil dari kartu "Negara" pada baris itu sendiri, yang sudah disegarkan dari pengaturan dan profil
 * (jadi alasan memakai negara yang sama dengan yang dilihat pengguna, dan pengaturan tidak dibaca dua kali per permintaan).
 * Baris tanpa kartu itu (mis. kartu dari klien) memakai pembacaan pengaturan dan profil, sekali per permintaan.
 */

const hasCountryBoundCard = (row: Record<string, any>): boolean =>
  Array.isArray(row?.answers) && row.answers.some((a: any) => a && COUNTRY_BOUND_QUESTIONS.has(a.question))

/** Jawaban kartu "Negara" pada baris; null bila baris tidak punya kartu itu. */
function countryFromCard(row: Record<string, any>): string | null {
  const card = (row.answers as any[]).find((a) => a && a.question === COUNTRY_QUESTION)
  return card ? String(card.answer ?? '') : null
}

export async function explainCountryBoundCards<T extends Record<string, any>>(
  db: AnswersDb,
  userId: string,
  rows: T[],
  warn: (message: string, err?: unknown) => void = (m, e) => console.warn(m, (e as Error)?.message ?? e)
): Promise<T[]> {
  const candidates = rows.filter((r) => hasCountryBoundCard(r) && typeof r.job_id === 'string' && r.job_id)
  if (candidates.length === 0) return rows

  let jobs: Map<string, { location?: unknown; description?: unknown }>
  let fallbackCountry: unknown
  try {
    const jobIds = [...new Set(candidates.map((r) => r.job_id as string))]
    const needFallback = candidates.some((r) => countryFromCard(r) === null)
    const [jobsRes, settingsRes, profileRes] = await Promise.all([
      db.from('jobs').select('id, location, description').in('id', jobIds),
      needFallback ? db.from('user_automation_settings').select('*').eq('user_id', userId).maybeSingle() : Promise.resolve(null),
      needFallback ? db.from('profiles').select('*').eq('id', userId).maybeSingle() : Promise.resolve(null),
    ])
    const failed = jobsRes?.error ?? settingsRes?.error ?? profileRes?.error
    if (failed) {
      warn('[approval-answers] alasan kartu visa tidak dihitung (data tidak terbaca):', failed)
      return rows
    }
    jobs = new Map((jobsRes?.data ?? []).map((j: any) => [String(j.id), j] as const))
    if (needFallback) fallbackCountry = mergeProfileIntoSettings(settingsRes?.data ?? {}, profileRes?.data ?? null).settings.country
  } catch (e) {
    warn('[approval-answers] alasan kartu visa tidak dihitung (data tidak terbaca):', e)
    return rows
  }

  return rows.map((row) => {
    if (!candidates.includes(row)) return row
    const job = jobs.get(row.job_id as string)
    if (!job) return row
    const verdict = explainCountryBound(job, countryFromCard(row) ?? fallbackCountry)
    const answers = (row.answers as ApprovalAnswer[]).flatMap((card) => {
      if (!card || !COUNTRY_BOUND_QUESTIONS.has(card.question)) return [card]
      return verdict.relevant ? [{ ...card, reason: verdict.reason }] : []
    })
    return { ...row, answers }
  })
}
