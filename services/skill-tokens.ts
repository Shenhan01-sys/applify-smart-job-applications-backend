/**
 * Token teknologi bersama untuk pencocokan skill (kotak centang skill) dan pemeriksaan klaim esai. Tidak ada nama yang
 * khusus untuk satu pengguna.
 */

/**
 * Token pendek atau kata biasa yang mudah cocok dengan teks lain ("go-to-market", "AI tools", "API", "R&D", "Swift delivery",
 * "react to feedback"). Token seperti ini hanya dihitung bila pengguna menulisnya persis di daftar skill.
 */
export const AMBIGUOUS_SKILL_TOKENS: ReadonlySet<string> = new Set([
  'go', 'r', 'c', 'ai', 'ml', 'js', 'ts', 'api', 'ui', 'ux', 'qa', 'bi', 'it', 'swift', 'spark', 'express', 'next', 'dart', 'julia',
  'react', 'rails', 'spring', 'node',
])

/** Padanan nama yang sama persis untuk satu teknologi. Pencocokan padanan tetap tunduk pada aturan token ambigu. */
export const SKILL_SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['js', 'javascript'],
  ['ts', 'typescript'],
  ['postgres', 'postgresql'],
  ['mongo', 'mongodb'],
  ['node', 'node.js', 'nodejs'],
  ['golang', 'go'],
  ['c#', 'csharp', 'c sharp'],
  ['c++', 'cpp'],
  ['k8s', 'kubernetes'],
  ['react', 'reactjs', 'react.js'],
  ['vue', 'vuejs', 'vue.js'],
  ['next.js', 'nextjs'],
  ['sklearn', 'scikit-learn'],
]

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Token utuh: tidak menempel pada huruf, angka, "+", atau "#" ("java" tidak cocok dengan "javascript", "c" tidak dengan "c++"). */
export function hasWholeToken(textLower: string, token: string): boolean {
  if (!token || !textLower) return false
  return new RegExp(`(?<![a-z0-9+#])${escapeRegex(token)}(?![a-z0-9+#])`, 'i').test(textLower)
}

/** Nama itu sendiri ditambah padanannya (huruf kecil). */
export function synonymsOf(nameLower: string): string[] {
  const group = SKILL_SYNONYM_GROUPS.find((g) => g.includes(nameLower))
  return group ? [...group] : [nameLower]
}
