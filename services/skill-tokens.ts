/*
 * =====================================================================================================
 * services/skill-tokens.ts  |  TOKEN TEKNOLOGI BERSAMA UNTUK PENCOCOKAN SKILL
 * =====================================================================================================
 *
 * PERAN FILE
 *   Kumpulan kecil konstanta dan fungsi pembantu untuk mencocokkan nama teknologi (skill) dengan teks lain, misalnya
 *   saat mengisi kotak centang skill di formulir atau saat memeriksa apakah esai AI mengklaim skill yang tidak ada di
 *   profil. Isinya murni data dan fungsi tanpa akses database atau jaringan.
 *
 * POSISI DI ALUR APPLIFY
 *   Dipakai oleh services/extension-planner.ts (perencana pengisian formulir ekstensi, rute POST /api/extension/plan-form di
 *   api/routes/extension.ts) dan services/essay-grounding.ts (pemeriksaan klaim esai). Tidak ada rute yang memanggilnya langsung.
 *
 * ANALOGI LARAVEL
 *   Mirip file helper / config statis (config/skills.php) plus beberapa fungsi Str:: kecil.
 *
 * DAFTAR ISI
 *   AMBIGUOUS_SKILL_TOKENS   token pendek/kata biasa yang mudah salah cocok ("go", "r", "swift", ...)
 *   SKILL_SYNONYM_GROUPS     kelompok nama berbeda untuk teknologi yang sama (js = javascript, ...)
 *   escapeRegex()            mengamankan teks agar aman dimasukkan ke RegExp
 *   hasWholeToken()          apakah token muncul sebagai kata utuh dalam teks
 *   synonymsOf()             nama itu sendiri ditambah padanannya
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Kenapa token seperti "go" atau "r" perlu daftar khusus?
 *   J: Token sependek itu cocok dengan banyak kata biasa ("go-to-market", "R&D"). Aturannya: hanya dihitung bila
 *      pengguna menulisnya persis di daftar skill.
 *   T: Mengapa "java" tidak cocok dengan "javascript"?
 *   J: hasWholeToken menolak token yang menempel pada huruf, angka, "+" atau "#" di kiri/kanannya.
 *   T: Apa gunanya escapeRegex?
 *   J: Nama teknologi seperti "c++" dan "c#" memuat karakter spesial regex; tanpa di-escape, "c++" tidak valid sebagai regex.
 */
/**
 * Token teknologi bersama untuk pencocokan skill (kotak centang skill) dan pemeriksaan klaim esai. Tidak ada nama yang
 * khusus untuk satu pengguna.
 */

/**
 * Token pendek atau kata biasa yang mudah cocok dengan teks lain ("go-to-market", "AI tools", "API", "R&D", "Swift delivery",
 * "react to feedback"). Token seperti ini hanya dihitung bila pengguna menulisnya persis di daftar skill.
 */
// ReadonlySet<string> = himpunan tak berubah. `new Set([...])` membuat himpunan dari array. Kalau diubah: menghapus "go"
// dari sini membuat kata "go" di teks biasa dihitung sebagai skill Golang.
export const AMBIGUOUS_SKILL_TOKENS: ReadonlySet<string> = new Set([
  'go', 'r', 'c', 'ai', 'ml', 'js', 'ts', 'api', 'ui', 'ux', 'qa', 'bi', 'it', 'swift', 'spark', 'express', 'next', 'dart', 'julia',  // kata pendek yang bisa berarti bahasa pemrograman atau kata biasa
  'react', 'rails', 'spring', 'node',  // nama framework yang juga kata umum
])

/** Padanan nama yang sama persis untuk satu teknologi. Pencocokan padanan tetap tunduk pada aturan token ambigu. */
// Tipe `readonly (readonly string[])[]` = array yang tidak bisa diubah, berisi array string yang tidak bisa diubah juga.
// Tiap baris = satu teknologi dengan nama-nama alternatifnya. Dipakai synonymsOf().
export const SKILL_SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['js', 'javascript'],  // JavaScript
  ['ts', 'typescript'],  // TypeScript
  ['postgres', 'postgresql'],  // PostgreSQL
  ['mongo', 'mongodb'],  // MongoDB
  ['node', 'node.js', 'nodejs'],  // Node.js
  ['golang', 'go'],  // Go (go dan golang)
  ['c#', 'csharp', 'c sharp'],  // C#
  ['c++', 'cpp'],  // C++
  ['k8s', 'kubernetes'],  // Kubernetes
  ['react', 'reactjs', 'react.js'],  // React
  ['vue', 'vuejs', 'vue.js'],  // Vue
  ['next.js', 'nextjs'],  // Next.js
  ['sklearn', 'scikit-learn'],  // scikit-learn
]

/**
 * Mengamankan teks agar dapat disisipkan ke `new RegExp(...)`.
 * Regex `/[.*+?^${}()|[\]\\]/g` mencocokkan SATU karakter spesial regex (titik, bintang, plus, tanda tanya, ^, $, {, },
 * (, ), |, [, ], dan backslash); setiap kecocokan diganti `\\$&` = backslash + karakter yang cocok (`$&` = kecocokan itu
 * sendiri). Contoh: "c++" -> "c\+\+". Kalau dihapus: nama seperti "c++" membuat RegExp melempar SyntaxError.
 */
export function escapeRegex(s: string): string {
  // Escape: tiap karakter khusus regex diberi garis miring terbalik di depannya ($& = seluruh teks yang cocok). Tanpa ini, token seperti "c++" dianggap pola regex dan memicu galat.
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Token utuh: tidak menempel pada huruf, angka, "+", atau "#" ("java" tidak cocok dengan "javascript", "c" tidak dengan "c++"). */
// Parameter: textLower = teks sudah huruf kecil; token = kata yang dicari. Nilai kembali: true bila token ada sebagai
// token utuh. Regex dibangun dinamis: `(?<![a-z0-9+#])` (lookbehind negatif: sebelum token TIDAK boleh ada huruf, angka,
// "+" atau "#") + token ter-escape + `(?![a-z0-9+#])` (lookahead negatif: sesudahnya juga tidak boleh). Flag `i` = tidak
// peka huruf besar-kecil. Token atau teks kosong -> false. Contoh: "java" vs "javascript" -> false; "c" vs "c++" -> false.
export function hasWholeToken(textLower: string, token: string): boolean {
  // Token atau teks kosong: false.
  if (!token || !textLower) return false
  // Bangun regex dinamis: token utuh tidak menempel pada huruf, angka, + atau # di kiri dan kanan; huruf besar-kecil tidak dibedakan.
  return new RegExp(`(?<![a-z0-9+#])${escapeRegex(token)}(?![a-z0-9+#])`, 'i').test(textLower)
}

/** Nama itu sendiri ditambah padanannya (huruf kecil). */
// Mencari kelompok padanan yang memuat nama (`find` + `includes`). Bila ada, kembalikan salinan kelompok lewat spread `[...group]`
// (salinan agar array konstanta asli tidak ikut berubah bila pemanggil memodifikasi hasilnya); bila tidak ada, [nameLower] saja.
export function synonymsOf(nameLower: string): string[] {
  // Cari kelompok padanan yang memuat nama itu.
  const group = SKILL_SYNONYM_GROUPS.find((g) => g.includes(nameLower))
  // Ada: kembalikan salinan kelompok (supaya konstanta asli tidak berubah); tidak ada: hanya nama itu sendiri.
  return group ? [...group] : [nameLower]
}
