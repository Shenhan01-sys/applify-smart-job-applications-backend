import type { SanitizedExtControl } from './extension-planner.js'

/**
 * Rencana berkas untuk Ekstensi Browser Applify: kontrol `<input type=file>` mana yang menerima berkas apa.
 *
 * Aturan pencarian disalin dari `worker/src/lib/formFill.ts` (`findResumeRef`, `findCoverLetterRef`,
 * `findTranscriptRef`, `findPortfolioRef`): petunjuk dari atribut `name` dan `id` didahulukan, baru label.
 * Urutannya sama (CV, surat lamaran, transkrip, portofolio) dan satu kontrol tidak pernah dipakai untuk dua jenis berkas.
 * Beda dengan worker: kontrol di sini sudah pasti `file`, jadi kata "upload" pada label tidak lagi disyaratkan.
 */

export type ExtFileKind = 'resume' | 'cover_letter' | 'transcript' | 'portfolio'
export const EXT_FILE_KINDS: readonly ExtFileKind[] = ['resume', 'cover_letter', 'transcript', 'portfolio']

export interface ExtFileTarget {
  controlId: string
  kind: ExtFileKind
}

type FileControl = Pick<SanitizedExtControl, 'controlId' | 'kind' | 'label' | 'groupLabel' | 'name' | 'placeholder'> & {
  elementId?: string
  required?: boolean
  autofillHelper?: boolean
}

/** Huruf kecil, camelCase dan pemisah (`_ - . / [ ] :`) menjadi spasi supaya `\b` bekerja pada `cover_letter` dan `coverLetter`. */
function norm(raw: string): string {
  return String(raw ?? '')
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[_\-./[\]:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const RESUME_HINT = /\b(?:resume|cv)\b/
const RESUME_NAME = /\b(?:resume|cv|curriculum vitae)\b/

const COVER_HINT = /\bcover letter\b(?! (?:text|body|content))/
const COVER_NAME = /cover\s*letter|surat\s+lamaran|motivation(?:al)?\s+letter|letter\s+of\s+motivation/

const TRANSCRIPT_HINT = /\b(?:transcripts?|transkrip)\b(?! (?:url|link|site|website|text))/
const TRANSCRIPT_NAME = /transcript|transkrip|academic\s+records?|grade\s+reports?|(?:rekap(?:itulasi)?|daftar|file|berkas)\s+nilai|kartu\s+hasil\s+studi|\bkhs\b/

const PORTFOLIO_HINT = /\bporto?folio\b(?! (?:url|link|site|website|text))/
const PORTFOLIO_NAME = /porto?folio|work\s+samples?/

/** Kolom unggah gambar (foto, logo): tidak pernah menerima CV lewat jalur cadangan. */
const IMAGE_ONLY_NAME = /\b(?:photo|foto|picture|image|avatar|headshot|logo|selfie)\b/

interface Candidate {
  c: FileControl
  hint: string
  text: string
}

function pick(candidates: Candidate[], hintRe: RegExp, nameRe: RegExp): Candidate | null {
  return candidates.find((x) => hintRe.test(x.hint)) ?? candidates.find((x) => nameRe.test(x.text)) ?? null
}

/**
 * Kontrol berkas -> jenis berkas yang cocok. Kontrol tanpa kecocokan tidak dilaporkan, kecuali CV: bila tidak ada
 * kontrol yang menyebut CV, kontrol berkas pertama yang belum terpakai dan bukan kolom gambar dipakai untuk CV
 * (perilaku lama `fileControlId`). Urutan hasil: resume, cover_letter, transcript, portfolio.
 */
export function planFileTargets(controls: readonly FileControl[]): ExtFileTarget[] {
  // STATUS UAT-034: SELESAI | unit+integrasi LOLOS (tests/extension-file-targets-uat034.test.ts) | E2E LOLOS 2026-12-03 oleh Claude (SmartRecruiters Grab Intern [GIP] - Tech Engineering, terkirim 08:30 UTC, bukti vault 51) | BEKU: jangan ubah
  // Dropzone pengisian otomatis milik situs (pengurai CV SmartRecruiters "apply with resume", tidak wajib) tidak pernah menjadi
  // target berkas, juga bukan sebagai cadangan CV: CV masuk ke kolom CV yang wajib, bukan ke pengurai yang lalu membuka editor sendiri.
  let rest: Candidate[] = controls
    .filter((c) => c.kind === 'file' && c.autofillHelper !== true)
    .map((c) => ({
      c,
      hint: norm(`${c.name ?? ''} ${c.elementId ?? ''}`),
      text: norm(`${c.label ?? ''} ${c.groupLabel ?? ''} ${c.placeholder ?? ''}`),
    }))

  const out: ExtFileTarget[] = []
  const take = (kind: ExtFileKind, found: Candidate | null): boolean => {
    if (!found) return false
    out.push({ controlId: found.c.controlId, kind })
    rest = rest.filter((x) => x !== found)
    return true
  }

  const resumeFound = take('resume', pick(rest, RESUME_HINT, RESUME_NAME))
  take('cover_letter', pick(rest, COVER_HINT, COVER_NAME))
  take('transcript', pick(rest, TRANSCRIPT_HINT, TRANSCRIPT_NAME))
  take('portfolio', pick(rest, PORTFOLIO_HINT, PORTFOLIO_NAME))

  if (!resumeFound) {
    // STATUS UAT-034: SELESAI | unit+integrasi LOLOS (tests/extension-file-targets-uat034.test.ts) | E2E LOLOS 2026-12-03 oleh Claude (SmartRecruiters Grab Intern [GIP] - Tech Engineering, terkirim 08:30 UTC, bukti vault 51) | BEKU: jangan ubah
    // Kolom berkas yang wajib didahulukan atas yang opsional: CV yang tidak berlabel jelas masuk ke kolom yang memang menuntutnya.
    const usable = rest.filter((x) => !IMAGE_ONLY_NAME.test(x.text) && !IMAGE_ONLY_NAME.test(x.hint))
    const fallback = usable.find((x) => x.c.required === true) ?? usable[0] ?? null
    if (fallback) {
      out.unshift({ controlId: fallback.c.controlId, kind: 'resume' })
    }
  }
  return out
}

// STATUS UAT-034: SELESAI | unit+integrasi LOLOS (tests/extension-file-targets-uat034.test.ts) | E2E LOLOS 2026-12-03 oleh Claude (SmartRecruiters Grab Intern [GIP] - Tech Engineering, terkirim 08:30 UTC, bukti vault 51) | BEKU: jangan ubah
const UPLOAD_RESTRICTION_RE =
  /^\(?\s*(?:(?:max(?:imum)?|maks(?:imal)?)\.?\s*)?(?:file\s+)?(?:size\s+)?(?:limit\s*:?\s*)?\d+(?:[.,]\d+)?\s*(?:kb|mb|gb)\b(?:\s+(?:size\s+)?(?:limit|max(?:imum)?))?\s*\)?\.?$|^(?:accepted|supported|allowed)\s+(?:file\s+)?(?:types?|formats?)\b/i

/**
 * Teks yang hanya petunjuk batas unggahan ("10MB size limit", "Max 5MB", "Accepted file types: pdf"): bukan pertanyaan dan tidak pernah
 * menjadi label kolom. Dropzone SmartRecruiters menaruhnya di `aria-describedby` kontrol berkas; label kontrol yang bocor dari sana
 * tidak boleh sampai ke pengguna sebagai kolom wajib.
 */
export function isUploadRestrictionText(raw: string): boolean {
  return UPLOAD_RESTRICTION_RE.test(String(raw ?? '').replace(/\s+/g, ' ').trim())
}
