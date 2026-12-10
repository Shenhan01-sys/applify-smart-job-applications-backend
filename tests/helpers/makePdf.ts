// Helper (bukan tes): membuat PDF teks minimal tanpa pustaka PDF, supaya tes ekstraksi teks tidak bergantung alat luar.
// Struktur PDF: objek bernomor (katalog, daftar halaman, font, lalu halaman+isi), tabel xref berisi posisi tiap objek, dan trailer.
/**
 * Pembuat PDF teks minimal untuk uji. Satu halaman per elemen `pages`, satu baris teks per elemen halaman,
 * font Helvetica standar (tanpa penyematan font), pengodean WinAnsi sehingga "·" (0xB7) ikut terbaca.
 * Tidak memakai pustaka PDF mana pun, jadi uji ekstraksi tidak bergantung pada alat di luar paket.
 */
const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')

// makePdf: satu halaman per elemen pages, satu baris teks per elemen halaman.
export function makePdf(pages: string[][]): Buffer {
  const objects: Buffer[] = []  // daftar objek PDF
  const add = (body: string | Buffer): number => {  // add: simpan satu objek dan kembalikan nomornya
    objects.push(Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1'))  // objek dikodekan latin1
    return objects.length // nomor objek berbasis 1
  }

  // Objek 1 = katalog, 2 = daftar halaman, 3 = font; halaman dan isi mulai dari 4.
  add('<< /Type /Catalog /Pages 2 0 R >>')  // objek 1: katalog menunjuk daftar halaman
  add('') // diisi setelah semua halaman diketahui
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')  // objek 3: font Helvetica

  const pageIds: number[] = []  // nomor objek tiap halaman
  for (const lines of pages) {  // tiap halaman
    const ops = ['BT', '/F1 11 Tf', '14 TL', '50 780 Td']  // operator teks: mulai teks, font 11, jarak baris 14, posisi awal
    for (const line of lines) ops.push(`(${esc(line)}) Tj`, 'T*')  // tiap baris: tulis teks lalu pindah baris
    ops.push('ET')  // akhiri teks
    const stream = Buffer.from(ops.join('\n'), 'latin1')  // jadikan aliran (stream)
    const contentId = add(Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`, 'latin1'), stream, Buffer.from('\nendstream', 'latin1')]))  // objek isi halaman beserta panjang stream
    const pageId = add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`)  // objek halaman menunjuk isi dan font
    pageIds.push(pageId)  // catat nomor halaman
  }
  objects[1] = Buffer.from(`<< /Type /Pages /Kids [${pageIds.map((i) => `${i} 0 R`).join(' ')}] /Count ${pageIds.length} >>`, 'latin1')  // isi objek 2 dengan daftar halaman sebenarnya

  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')]  // potongan byte keluaran dimulai dari header %PDF-1.4
  const offsets: number[] = []  // posisi byte tiap objek (untuk xref)
  let pos = chunks[0].length  // posisi berjalan
  objects.forEach((obj, i) => {  // tulis tiap objek
    offsets.push(pos)  // catat posisinya
    const part = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), obj, Buffer.from('\nendobj\n', 'latin1')])  // bungkus dengan "N 0 obj ... endobj"
    chunks.push(part)  // tambahkan ke keluaran
    pos += part.length  // geser posisi
  })
  const xref = [`xref\n0 ${objects.length + 1}\n`, '0000000000 65535 f \n', ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)].join('')  // tabel xref: posisi tiap objek, 10 digit
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pos}\n%%EOF\n`, 'latin1'))  // trailer menunjuk katalog dan posisi xref, lalu penanda akhir file
  return Buffer.concat(chunks)  // gabungkan semua potongan menjadi satu Buffer
}
