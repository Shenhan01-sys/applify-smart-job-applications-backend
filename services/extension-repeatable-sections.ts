/**
 * services/extension-repeatable-sections.ts: menyusun baris pendidikan dan pengalaman kerja untuk bagian formulir yang bisa diulang (tombol "+ Add").
 *
 * PERAN FILE
 * Beberapa formulir (mis. Workable) punya bagian Education dan Experience yang barisnya ditambah lewat tombol "+ Add". Ekstensi meminta bagian yang kosong (`repeatableSections` di badan `plan-form`),
 * dan backend membalas dengan baris dari tabel `education` dan `work_experiences`. Tidak ada AI dan tidak ada nilai karangan di jalur ini: hanya baris yang ada; tanggal yang tidak lengkap dikirim `YYYY` atau null, bukan ditebak.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipakai services/extension-planner.ts (`buildRepeatableSections`, `sanitizeRequestedSections`, tipe `RepeatableSections`; api/routes/extension.ts, POST /plan-form).
 * - Memanggil services/degree-facts.ts (`educationYear`: membaca tahun yang sah dari kolom).
 * - Bentuk data harus sama dengan `extension/src/lib/repeatableSections.ts` (ekstensi).
 * - Fungsi murni: tanpa jaringan dan database.
 *
 * ANALOGI LARAVEL
 * Mirip API Resource yang mengubah koleksi relasi Eloquent (`$user->education`, `$user->workExperiences`) menjadi array JSON bersih untuk dikirim ke klien, dengan batas jumlah dan panjang.
 *
 * DAFTAR ISI
 * - REPEATABLE_SECTION_NAMES, RepeatableSectionName, MAX_REPEATABLE_ENTRIES: nama bagian dan batas baris.
 * - RepeatableEducationEntry, RepeatableExperienceEntry, RepeatableSections: bentuk hasil.
 * - MAX_FIELD, MAX_DESCRIPTION, CONTROL_CHARS_RE, line, text: pembersih teks.
 * - sanitizeRequestedSections, monthOf: pembantu.
 * - educationEntries, experienceEntries: pembentuk baris.
 * - buildRepeatableSections: fungsi utama.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa tanggal pendidikan hanya tahun? Profil menyimpan tahun saja (`YYYY`); backend tidak mengarang bulan.
 * 2. Kenapa pendidikan yang masih berjalan tidak mengirim tanggal selesai? `end_year` hanyalah perkiraan lulus, bukan tanggal berakhir; mengisinya akan mengklaim sudah lulus.
 * 3. Bagaimana pengalaman diurutkan dan dibatasi? Yang sedang dijalani dulu, lalu tanggal mulai terbaru; maksimum 3 baris per bagian.
 */
// `educationYear(nilai)` dari degree-facts.ts: mengembalikan tahun empat digit yang masuk akal (1900 sampai 2100) sebagai angka, atau 0 bila tidak ada atau tidak sah.
import { educationYear } from './degree-facts.js'

/**
 * Baris profil untuk bagian berulang di formulir lamaran yang diisi lewat tombol "+ Add" (Workable: Education dan
 * Experience). Ekstensi meminta bagian yang kosong di halaman (`repeatableSections` di badan `plan-form`), backend
 * membalas dengan baris dari tabel `education` dan `work_experiences`. Tidak ada AI di jalur ini dan tidak ada nilai
 * karangan: hanya baris yang ada, tanggal yang tidak lengkap dikirim sebagai `YYYY` (atau `null`), bukan ditebak.
 *
 * Bentuknya harus sama dengan `extension/src/lib/repeatableSections.ts`.
 */

// Dua bagian yang dikenal. `as const` = tuple read-only bertipe literal; `RepeatableSectionName` = 'education' | 'experience' (`(typeof X)[number]` mengambil tipe elemen array).
export const REPEATABLE_SECTION_NAMES = ['education', 'experience'] as const
export type RepeatableSectionName = (typeof REPEATABLE_SECTION_NAMES)[number]  // tipe: education atau experience

// Maksimum 3 baris per bagian per jawaban; sama dengan `MAX_SECTION_ENTRIES` di ekstensi (ubah bersama).
/** Paling banyak baris per bagian dalam satu jawaban. Sama dengan `MAX_SECTION_ENTRIES` di ekstensi. */
export const MAX_REPEATABLE_ENTRIES = 3

// RepeatableEducationEntry: satu baris pendidikan: institusi, gelar, bidang studi, tahun mulai/selesai (string `YYYY` atau null).
export interface RepeatableEducationEntry {
  institution: string  // nama institusi
  degree: string  // gelar
  fieldOfStudy: string  // bidang studi
  /** `YYYY` (profil hanya menyimpan tahun) atau null. */
  startDate: string | null
  endDate: string | null  // tahun selesai `YYYY` atau null
}

// RepeatableExperienceEntry: satu baris pengalaman: jabatan, perusahaan, deskripsi, tanggal mulai/selesai (`YYYY-MM` atau null), dan `current` (masih menjabat).
export interface RepeatableExperienceEntry {
  title: string  // jabatan
  company: string  // perusahaan
  description: string  // deskripsi
  /** `YYYY-MM` atau null. */
  startDate: string | null
  endDate: string | null  // bulan selesai `YYYY-MM` atau null
  current: boolean  // true bila masih menjabat
}

// RepeatableSections: hasil akhir: setiap bagian opsional (`?`); bagian tanpa baris dihilangkan, jadi `{}` berarti tidak ada yang bisa diisi.
export interface RepeatableSections {
  education?: RepeatableEducationEntry[]  // baris pendidikan (opsional)
  experience?: RepeatableExperienceEntry[]  // baris pengalaman (opsional)
}

// Batas panjang field pendek 255 karakter dan deskripsi 1500 karakter.
const MAX_FIELD = 255
const MAX_DESCRIPTION = 1500  // batas deskripsi 1500 karakter

// Karakter kontrol yang diganti spasi: `[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]+` = kode 0-8, 0b-1f (termasuk baris baru lain), DEL dan kontrol C1 (7f-9f), serta pemisah baris/paragraf Unicode (2028, 2029). Tab (09) dan LF (0a) tidak termasuk. Flag `g`.
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]+/g

// line: membersihkan teks SATU BARIS: bukan string = ''; ganti karakter kontrol dengan spasi, rapatkan spasi, `trim`, potong sampai `max`.
const line = (raw: unknown, max: number): string =>
  typeof raw === 'string' ? raw.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : ''  // bukan string: ''; selain itu karakter kontrol jadi spasi, spasi dirapatkan, trim, lalu dipotong

// text: membersihkan teks MULTI-BARIS (deskripsi): samakan akhir baris `\r\n?` menjadi `\n`, ganti karakter kontrol dengan spasi, `trim`, potong sampai `max`.
const text = (raw: unknown, max: number): string =>
  typeof raw === 'string' ? raw.replace(/\r\n?/g, '\n').replace(CONTROL_CHARS_RE, ' ').trim().slice(0, max) : ''  // bukan string: ''; selain itu akhir baris disamakan, karakter kontrol jadi spasi, trim, lalu dipotong

// sanitizeRequestedSections: menyaring nama bagian yang diminta ekstensi: bukan array = []; selain itu hanya nama yang dikenal, tanpa duplikat (`filter` pada daftar nama sah, urutan mengikuti daftar sah). Parameter: `raw`.
/** Nama bagian yang diminta ekstensi: hanya yang dikenal, tanpa duplikat. Selain array menghasilkan daftar kosong. */
export function sanitizeRequestedSections(raw: unknown): RepeatableSectionName[] {
  if (!Array.isArray(raw)) return []  // bukan larik: kosong
  return REPEATABLE_SECTION_NAMES.filter((name) => raw.includes(name))  // pertahankan hanya nama yang dikenal, urutan tetap, tanpa duplikat
}

// monthOf: mengubah tanggal `YYYY-MM-DD` menjadi `YYYY-MM`; null bila bukan string, tidak cocok `^(\d{4})-(\d{2})`, atau bulan di luar 1-12. Tanggal impor hanya-tahun sudah disimpan sebagai `YYYY-01-01`.
/** Kolom `date` (`YYYY-MM-DD`) -> `YYYY-MM`; null bila kosong atau bukan tanggal. Tanggal impor hanya-tahun sudah `YYYY-01-01`. */
function monthOf(raw: unknown): string | null {
  const m = typeof raw === 'string' ? /^(\d{4})-(\d{2})/.exec(raw.trim()) : null  // cocokkan `YYYY-MM` di awal tanggal
  if (!m) return null  // tidak cocok: null
  const month = Number(m[2])  // bulan sebagai angka
  return month >= 1 && month <= 12 ? `${m[1]}-${m[2]}` : null  // bulan 1 sampai 12: `YYYY-MM`; selain itu null
}

// educationEntries: baris pendidikan dari tabel `education`. Langkah: bersihkan `institution` (wajib; tanpa institusi dilewati); `start` dari `educationYear(start_year)`; `end` = 0 bila baris masih berjalan (`is_current === true`), selain itu `educationYear(end_year)`;
// susun entri dengan tahun sebagai string atau null; berhenti di 3 baris (`break`). Parameter: `rows` (diurutkan oleh pemanggil: yang berjalan dan terbaru lebih dulu).
function educationEntries(rows: any[]): RepeatableEducationEntry[] {
  const out: RepeatableEducationEntry[] = []  // hasil entri pendidikan
  for (const r of rows) {  // tiap baris tabel `education`
    const institution = line(r?.institution, MAX_FIELD)  // institusi bersih
    if (!institution) continue  // tanpa institusi: lewati
    const start = educationYear(r?.start_year)  // tahun mulai
    // Baris yang masih berjalan: `end_year` hanya perkiraan lulus, bukan tanggal berakhir, jadi tidak dikirim.
    const end = r?.is_current === true ? 0 : educationYear(r?.end_year)
    out.push({  // tambah entri
      institution,  // institusi
      degree: line(r?.degree, MAX_FIELD),  // gelar
      fieldOfStudy: line(r?.field_of_study, MAX_FIELD),  // bidang studi
      startDate: start ? String(start) : null,  // tahun mulai sebagai teks, atau null
      endDate: end ? String(end) : null,  // tahun selesai sebagai teks, atau null
    })
    if (out.length >= MAX_REPEATABLE_ENTRIES) break  // batas 3 baris tercapai: berhenti
  }
  return out  // kembalikan entri
}

// experienceEntries: baris pengalaman dari tabel `work_experiences`. Langkah: buang baris tanpa jabatan; urutkan (sedang menjabat dulu, lalu `start_date` terbaru lewat `localeCompare` terbalik); ambil 3 teratas; `current` hanya bila `is_current === true`
// (tanggal selesai kosong TIDAK dianggap klaim masih bekerja); `endDate` null bila `current`. `isCurrent(a) ? -1 : 1` pada pembanding sort menaruh yang berjalan di depan.
/** Peran yang sedang dijalani lebih dulu, lalu tanggal mulai terbaru. Baris tanpa posisi dilewati (kolom wajib di formulir). */
function experienceEntries(rows: any[]): RepeatableExperienceEntry[] {
  const usable = rows.filter((r) => r && line(r.role_title, MAX_FIELD))  // ambil baris yang punya jabatan
  const isCurrent = (r: any): boolean => r.is_current === true  // true bila `is_current` tepat true
  usable.sort((a, b) => {  // urutkan: yang berjalan lebih dulu
    if (isCurrent(a) !== isCurrent(b)) return isCurrent(a) ? -1 : 1  // satu berjalan, satu tidak: yang berjalan di depan
    return String(b.start_date ?? '').localeCompare(String(a.start_date ?? ''))  // sama-sama berjalan atau tidak: tanggal mulai terbaru dulu (perbandingan teks)
  })
  return usable.slice(0, MAX_REPEATABLE_ENTRIES).map((r) => {  // ambil paling banyak 3, lalu ubah menjadi entri
    // Masih menjabat hanya bila `is_current` bernilai true. Tanggal berakhir yang kosong tidak dianggap klaim masih bekerja.
    const current = isCurrent(r)
    return {  // entri pengalaman
      title: line(r.role_title, MAX_FIELD),  // jabatan
      company: line(r.company_name, MAX_FIELD),  // perusahaan
      description: text(r.description, MAX_DESCRIPTION),  // deskripsi multi-baris
      startDate: monthOf(r.start_date),  // bulan mulai
      endDate: current ? null : monthOf(r.end_date),  // berjalan: tanpa tanggal selesai
      current,  // penanda masih menjabat
    }
  })
}

// buildRepeatableSections: fungsi utama. Parameter: `args.requested` (bagian yang diminta, sudah disaring), `workRows`, `educationRows` (hasil query; harus array agar dipakai). Nilai kembali: `RepeatableSections` dengan hanya bagian yang diminta DAN punya baris.
// Efek samping: tidak ada. Kalau diubah: bila batas 3 baris dinaikkan, harus dinaikkan juga di ekstensi (`MAX_SECTION_ENTRIES`) supaya kedua sisi sepakat.
/**
 * Baris untuk bagian yang diminta. `educationRows` sudah terurut oleh pemanggil (`orderedEducation`: yang sedang
 * berjalan dan terbaru lebih dulu). Bagian tanpa baris dihilangkan, jadi `{}` berarti tidak ada yang bisa diisi.
 */
export function buildRepeatableSections(args: {
  requested: readonly RepeatableSectionName[]  // bagian yang diminta
  workRows: unknown  // baris tabel `work_experiences` (belum tentu larik)
  educationRows: unknown  // baris tabel `education` (belum tentu larik)
}): RepeatableSections {  // hasil: bagian yang bisa diisi
  const out: RepeatableSections = {}  // hasil kosong
  if (args.requested.includes('education') && Array.isArray(args.educationRows)) {  // diminta dan datanya larik
    const education = educationEntries(args.educationRows)  // susun entri pendidikan
    if (education.length > 0) out.education = education  // hanya bila ada baris
  }
  if (args.requested.includes('experience') && Array.isArray(args.workRows)) {  // pengalaman diminta dan datanya larik
    const experience = experienceEntries(args.workRows)  // susun entri pengalaman
    if (experience.length > 0) out.experience = experience  // hanya bila ada baris
  }
  return out  // kembalikan hasil
}
