// Helper (bukan tes): memuat fixture teks PDF LinkedIn sintetis dan mengubahnya menjadi halaman teks atau PDF mini.
// Dipakai tes impor LinkedIn (tests/linkedin-import*.test.ts). Fixture-nya fiktif dan tidak diubah.
import { readFileSync } from 'node:fs'  // readFileSync: baca file fixture
import { makePdf } from './makePdf.ts'  // makePdf: pembuat PDF teks minimal (tests/helpers/makePdf.ts)

/**
 * Pemuat fixture PDF LinkedIn SINTETIS (tests/fixtures/linkedin/*.txt). Tokoh dan perusahaannya fiktif.
 * Baris berawalan "# " adalah komentar; halaman dipisah baris `---PAGE---`.
 */
// fixturePages: baca satu fixture, buang baris komentar "# ", lalu pecah per halaman pada `---PAGE---`.
export function fixturePages(name = 'synthetic-profile-en.txt'): string[][] {
  const raw = readFileSync(new URL(`../fixtures/linkedin/${name}`, import.meta.url), 'utf8')  // baca isi file fixture
  const lines = raw.split('\n').filter((l) => !l.startsWith('# '))  // buang baris komentar
  const pages: string[][] = [[]]  // mulai dengan satu halaman kosong
  for (const l of lines) {  // tiap baris
    if (l.trim() === '---PAGE---') pages.push([])  // penanda halaman: mulai halaman baru
    else if (l.trim() !== '') pages[pages.length - 1].push(l)  // baris teks biasa masuk halaman terakhir
  }
  return pages  // kembalikan daftar halaman
}

export const fixtureText = (name?: string): string => fixturePages(name).map((p) => p.join('\n')).join('\n')  // fixtureText: seluruh teks fixture digabung
export const fixturePdf = (name?: string): Buffer => makePdf(fixturePages(name))  // fixturePdf: fixture dijadikan buffer PDF sungguhan

/** Tanggal tetap supaya uji tidak bergantung pada hari ini. */
export const NOW = new Date('2026-11-20T10:00:00.000Z')  // NOW: waktu acuan tetap 20 Nov 2026
