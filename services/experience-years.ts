/**
 * experience-years.ts: menghitung total lama pengalaman kerja (bulan dan tahun) dari riwayat kerja pengguna.
 *
 * PERAN FILE
 * Formulir lowongan sering bertanya "berapa tahun pengalaman kerja Anda?". Kalau profil tidak punya angka itu (kolom `profiles.experience_years` kosong dan Pengaturan Otomasi tidak mengisinya), jawabannya tidak boleh jatuh ke 0 padahal pengguna punya riwayat kerja. File ini menghitung angka itu dari baris tabel `work_experiences`: tiap baris diubah menjadi rentang bulan, rentang yang tumpang tindih digabung, lalu bulan dijumlahkan dan dibagi 12. Fungsinya murni: tanpa jaringan, tanpa database, jam sekarang dikirim sebagai argumen supaya mudah dites.
 *
 * POSISI DI ALUR APPLIFY
 * - Backend: services/extension-planner.ts (`deriveExperienceYears(workExperiences)` tanpa opsi, untuk perencana isian ekstensi) dan services/approval-answers.service.ts (jawaban kartu persetujuan; memakai opsi `excludeInternships` dan `conservativeYearOnly`).
 * - Worker: worker/src/lib/ai.ts memanggil salinan file ini dengan pola dua langkah yang sama seperti approval-answers (lihat di bawah).
 * - Berkas ini tidak memanggil file lain.
 *
 * SALINAN (DUA TEMPAT, ISI HARUS SAMA PERSIS BYTE DEMI BYTE)
 *   1. backend/services/experience-years.ts   (sumber kebenaran)
 *   2. worker/src/lib/experienceYears.ts      (nama berkas camelCase di worker)
 * Kenapa diduplikasi dan tidak diimpor dari satu tempat: backend dan worker adalah dua repositori yang dideploy sendiri-sendiri (Railway), jadi worker tidak bisa mengimpor dari folder backend. Tes worker/tests/experience-years.test.ts membaca kedua berkas dan memastikan sama persis (tes dilewati bila repositori backend tidak ada di samping worker). Ubah di backend lalu salin ke worker.
 *
 * ANALOGI LARAVEL
 * Seperti sebuah method di Model/Service yang menjumlahkan durasi dari banyak baris `work_experiences` dengan Carbon, tetapi dengan aturan "gabungkan periode yang beririsan" supaya dua pekerjaan paralel tidak dihitung dua kali.
 *
 * DAFTAR ISI
 * - WorkPeriodRow, ExperienceYearsOptions, ExperienceYears: tipe masukan, opsi, dan hasil.
 * - INTERNSHIP_TITLE_RE, isInternshipPeriod: deteksi baris magang.
 * - YEAR_ONLY_NOTE_RE, isYearOnlyPeriod: deteksi baris yang tanggalnya hanya berupa tahun.
 * - monthIndex: mengubah tanggal teks menjadi nomor bulan berurutan.
 * - deriveExperienceYears: fungsi utama.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa bulan dihitung, bukan tahun saja? Dengan nomor bulan (tahun*12 + bulan) selisih dan penggabungan rentang menjadi aritmetika bilangan bulat biasa; tahun baru dibulatkan ke bawah di akhir.
 * 2. Bagaimana dua pekerjaan paralel tidak dihitung ganda? Rentang diurutkan menurut bulan mulai, lalu rentang yang beririsan atau tepat bersambung digabung sebelum bulan dijumlahkan.
 * 3. Kenapa magang bisa dikeluarkan? Jawaban "tahun pengalaman kerja" menjadi menggelembung bila magang ikut dihitung (catatan 47.1 P2-5). Pemanggil mencoba tanpa magang dulu, dan kalau tidak ada baris yang terpakai barulah menghitung dengan magang.
 * 4. Apa arti `skipped`? Jumlah baris yang tidak ikut dihitung: tanggal mulai tidak terbaca, mulai di masa depan, selesai sebelum mulai, atau disaring sebagai magang.
 */

/**
 * Total lama pengalaman kerja dari baris `work_experiences` (start_date, end_date, is_current).
 * Dipakai bila `profiles.experience_years` dan Pengaturan Otomasi tidak mengisi "tahun pengalaman", supaya
 * jawaban formulir tidak jatuh ke 0 padahal profil memuat riwayat kerja. Fungsi murni: tanpa jaringan dan database.
 *
 * Berkas ini disalin byte demi byte ke worker/src/lib/experienceYears.ts (paket terpisah); ubah keduanya sekaligus.
 * Tes di worker/tests/experience-years.test.ts memeriksa kesamaannya.
 *
 * Aturan:
 *   - Tanggal dibaca per bulan (`YYYY-MM-DD`, `YYYY-MM`, atau stempel ISO). Bulan mulai dan bulan selesai ikut
 *     dihitung, karena tanggal selesai tersimpan sebagai tanggal 1 bulan terakhir bekerja (impor LinkedIn).
 *   - Peran yang masih berjalan (`is_current` atau tanpa tanggal selesai) dihitung sampai bulan ini.
 *   - Periode yang tumpang tindih digabung: dua pekerjaan paralel tidak dihitung dua kali.
 *   - Baris dengan tanggal mulai tidak terbaca, di masa depan, atau selesai sebelum mulai dilewati dan dihitung.
 *   - Tahun dibulatkan ke bawah dari total bulan.
 *   - Opsi `excludeInternships` menyaring baris magang (`employment_type === 'internship'` atau judul peran
 *     magang/intern/trainee) agar jawaban "tahun pengalaman kerja" tidak menggelembung oleh magang (47.1 P2-5).
 *   - Opsi `conservativeYearOnly` memperlakukan baris hanya-tahun (Jan s.d. Des yang ditandai catatan hanya-tahun)
 *     secara konservatif (mengambil bulan tengah Jul–Jun alih-alih 12 bulan penuh per tahun batas).
 */

/**
 * WorkPeriodRow: bentuk minimal satu baris `work_experiences` yang dibaca fungsi ini. Semua kolom bertipe `unknown` dan opsional (`?`), karena data bisa datang dari database yang belum tentu lengkap, jadi tiap kolom diperiksa tipenya sebelum dipakai.
 *
 *   - start_date, end_date: tanggal teks ("YYYY-MM-DD", "YYYY-MM", atau stempel ISO).
 *   - is_current: `true` bila masih bekerja di sana.
 *   - employment_type: jenis kerja, mis. 'internship'.
 *   - role_title: judul peran.
 *   - notes: catatan baris (teks atau daftar teks), dipakai mendeteksi baris yang hanya-tahun.
 */
export interface WorkPeriodRow {
  // Tanggal mulai kerja, string `YYYY-MM-DD` atau `YYYY-MM`; bertipe `unknown` karena baris datang dari database dan tidak dipercaya bentuknya. Kolom `start_date` di tabel pengalaman kerja.
  start_date?: unknown
  // Tanggal selesai kerja; kosong (null atau string kosong) berarti masih bekerja.
  end_date?: unknown
  // Penanda "masih bekerja di sini"; hanya `true` yang dianggap benar.
  is_current?: unknown
  // Jenis hubungan kerja (mis. `internship`); dipakai untuk mengenali magang.
  employment_type?: unknown
  // Judul jabatan; dipakai mengenali kata magang atau trainee bila `employment_type` kosong.
  role_title?: unknown
  // Catatan baris (string atau larik string); dipakai mengenali rentang yang hanya berisi tahun.
  notes?: unknown
}

/**
 * ExperienceYearsOptions: dua saklar perilaku.
 *
 *   - excludeInternships: baris magang tidak dihitung dan masuk `skipped`.
 *   - conservativeYearOnly: baris yang hanya punya tahun diperlakukan hati-hati (lihat `deriveExperienceYears`, langkah 5).
 */
export interface ExperienceYearsOptions {
  // Opsi: bila `true`, baris magang tidak dihitung. Tanda `?` membuat opsi ini boleh dihilangkan (nilai bawaan false).
  excludeInternships?: boolean
  // Opsi: bila `true`, rentang yang hanya berisi tahun dihitung konservatif (dipangkas kira-kira 6 bulan di tiap ujung).
  conservativeYearOnly?: boolean
}

/**
 * ExperienceYears: hasil perhitungan. Isi tiap bidang dijelaskan pada komentar di dalamnya.
 */
export interface ExperienceYears {
  /** Total bulan bekerja setelah periode yang tumpang tindih digabung. */
  months: number
  /** Total bulan dibagi 12, dibulatkan ke bawah. */
  years: number
  /** Banyak baris yang dipakai. */
  used: number
  /** Banyak baris yang dilewati karena tanggalnya tidak sah atau disaring. */
  skipped: number
}

/**
 * INTERNSHIP_TITLE_RE: regex pengenal judul peran magang.
 *
 * Bagian pola: `\b` = batas kata; `(?:intern|internship|magang|trainee)` = salah satu dari empat kata, tanpa grup tangkapan (`?:`); `\b` penutup; flag `i` = tidak membedakan huruf besar kecil. Karena memakai batas kata, "Intern" dan "Magang Backend" cocok, tetapi "Internal Auditor" tidak.
 */
const INTERNSHIP_TITLE_RE = /\b(?:intern|internship|magang|trainee)\b/i

/**
 * isInternshipPeriod: apakah baris ini periode magang.
 *
 * Parameter: `row` baris riwayat kerja.
 * Nilai kembali: `true` bila `employment_type` (dipangkas dan dihuruf-kecilkan) sama dengan 'internship', atau judul peran cocok `INTERNSHIP_TITLE_RE`.
 *
 * Kalau diubah: mengubah regex memengaruhi baris mana yang disaring dari hitungan tahun. Mis. kata "trainee" dihapus: peserta trainee mulai dihitung sebagai pengalaman penuh.
 */
export function isInternshipPeriod(row: WorkPeriodRow): boolean {
  // Magang jalur pertama: `employment_type` berupa string, setelah `trim()` dan huruf kecil sama dengan `internship`.
  if (typeof row.employment_type === 'string' && row.employment_type.trim().toLowerCase() === 'internship') {
    // Cocok: baris ini magang.
    return true
  }
  // Magang jalur kedua: `role_title` berupa string dan memuat kata intern, internship, magang, atau trainee. `&&` memastikan `.test()` tidak dipanggil pada nilai bukan string.
  return typeof row.role_title === 'string' && INTERNSHIP_TITLE_RE.test(row.role_title)
}

/**
 * YEAR_ONLY_NOTE_RE: regex untuk catatan yang menandai bahwa tanggal baris itu aslinya hanya tahun (hasil impor PDF LinkedIn yang tidak mencantumkan bulan; services/linkedin-import.ts menulis catatan seperti "Bulan mulai tidak tercantum di PDF, diisi Januari."). Cocok dengan "hanya tahun" atau "bulan mulai/selesai tidak tercantum" (`(?:mulai|selesai)` = salah satu kata), tidak membedakan huruf besar kecil.
 */
const YEAR_ONLY_NOTE_RE = /hanya tahun|bulan (?:mulai|selesai) tidak tercantum/i

/**
 * isYearOnlyPeriod: apakah baris ini hanya punya tahun (bulan sebenarnya tidak diketahui).
 *
 * `notes` bisa berupa larik (diperiksa elemen demi elemen dengan `some`; `String(n ?? '')` menjaga elemen null agar tidak melempar galat) atau string. Selain itu dianggap bukan hanya-tahun.
 */
function isYearOnlyPeriod(row: WorkPeriodRow): boolean {
  // Kalau `notes` berupa larik (array)...
  if (Array.isArray(row.notes)) {
    // ...cukup satu elemen yang memuat penanda "hanya tahun" atau "bulan mulai/selesai tidak tercantum" (`some`); tiap elemen diubah ke string dulu, null menjadi string kosong.
    return row.notes.some((n) => YEAR_ONLY_NOTE_RE.test(String(n ?? '')))
  }
  // Kalau `notes` berupa satu string...
  if (typeof row.notes === 'string') {
    // ...uji langsung dengan regex penanda yang sama.
    return YEAR_ONLY_NOTE_RE.test(row.notes)
  }
  // Bukan larik dan bukan string (atau kosong): dianggap bukan rentang hanya-tahun.
  return false
}

/**
 * monthIndex: mengubah tanggal teks menjadi nomor bulan berurutan (angka bulat) supaya rentang bisa dihitung dengan pengurangan.
 *
 * Rumus: tahun * 12 + (bulan - 1). Contoh: "2024-03-15" menjadi 2024*12 + 2.
 * Nilai kembali: nomor bulan, atau `null` bila bukan string, tidak berawalan "YYYY-MM", tahun < 1950, atau bulan di luar 1..12.
 *
 * `number | null` adalah tipe gabungan (union): hasilnya angka atau null. Regex /^(\d{4})-(\d{2})/: awal teks, empat digit tahun (grup 1), tanda hubung, dua digit bulan (grup 2); bagian sesudahnya (hari, jam, zona waktu) diabaikan, sehingga stempel ISO panjang pun terbaca.
 */
const monthIndex = (v: unknown): number | null => {
  // Bukan string: tidak bisa dibaca, kembalikan null (tanda "tanggal tidak valid").
  if (typeof v !== 'string') return null
  // Ambil empat digit tahun dan dua digit bulan dari awal string (`^(\d{4})-(\d{2})`); sisa string (hari) diabaikan. `exec` mengembalikan null bila tidak cocok.
  const m = /^(\d{4})-(\d{2})/.exec(v.trim())
  // Format tanggal tidak cocok: null.
  if (!m) return null
  // Grup 1 regex (tahun) diubah ke angka.
  const year = Number(m[1])
  // Grup 2 regex (bulan, 01 sampai 12) diubah ke angka.
  const month = Number(m[2])
  // Tolak tahun sebelum 1950 dan bulan di luar 1..12 sebagai data rusak.
  if (year < 1950 || month < 1 || month > 12) return null
  // Nomor bulan absolut = tahun x 12 + (bulan - 1). Contoh: 2024-03 menjadi 24290. Dengan angka tunggal ini selisih bulan cukup dengan pengurangan.
  return year * 12 + (month - 1)
}

/**
 * deriveExperienceYears: menghitung total bulan dan tahun pengalaman dari daftar baris riwayat kerja.
 *
 * Parameter:
 *   - rows: daftar baris `work_experiences` (`unknown`; bukan larik atau kosong dianggap tidak ada riwayat).
 *   - now: tanggal acuan "sekarang", bawaan `new Date()`. Bulan sekarang dibaca dalam UTC. Argumen ini ada supaya tes bisa membekukan waktu.
 *   - opts: opsi `excludeInternships` dan `conservativeYearOnly`.
 * Nilai kembali: `{ months, years, used, skipped }`, atau `null` bila `rows` bukan larik atau kosong.
 *
 * Langkah kerja:
 *   1. Hitung `nowIdx`, nomor bulan sekarang.
 *   2. Untuk tiap baris: bila `excludeInternships` aktif dan baris magang, lewati (skipped+1).
 *   3. Tentukan bulan mulai. Baris dianggap "berjalan" (`open`) bila `is_current === true` atau tanggal selesai kosong; bulan selesainya diganti bulan sekarang.
 *   4. Lewati baris bila mulai/selesai tak terbaca, mulai di masa depan (`start > nowIdx`), atau selesai sebelum mulai.
 *   5. Bila `conservativeYearOnly` aktif, baris hanya-tahun, dan rentangnya penuh (>= 12 bulan, Januari tahun mulai sampai Desember tahun selesai, bukan berjalan, tahun selesai > tahun mulai): geser menjadi Juli tahun mulai sampai Juni tahun selesai. Contoh: 2023-01..2024-12 (24 bulan) menjadi 2023-07..2024-06 (12 bulan), supaya "2023 - 2024" bernilai sekitar satu tahun, bukan dua.
 *   6. Simpan rentang [mulai, min(selesai, sekarang)].
 *   7. Urutkan rentang menurut bulan mulai, lalu gabungkan yang beririsan atau tepat bersambung (mulai <= selesai sebelumnya + 1).
 *   8. Jumlahkan bulan tiap rentang gabungan (selesai - mulai + 1, bulan mulai dan bulan selesai ikut dihitung). Tahun = bulan / 12 dibulatkan ke bawah.
 *
 * Efek samping: tidak ada; `rows` tidak diubah.
 *
 * Kalau diubah: mengganti `s <= cur[1] + 1` menjadi `s <= cur[1]` tidak mengubah total bulan (dua rentang yang tepat bersambung tetap dijumlahkan benar), hanya berhenti menggabungkannya. Menghapus penggabungan sama sekali membuat dua pekerjaan paralel dihitung dua kali. Mengganti `Math.floor` menjadi `Math.round` menaikkan 1 tahun 7 bulan menjadi 2 tahun; itu melebih-lebihkan pengalaman dan bertentangan dengan aturan "dibulatkan ke bawah" di komentar lama file ini. Salinan di worker harus diubah bersamaan.
 */
/** null bila `rows` bukan daftar atau kosong (tidak ada riwayat kerja yang bisa dihitung). */
export function deriveExperienceYears(
  // `rows`: daftar pengalaman kerja mentah; bertipe `unknown` supaya dicek dulu.
  rows: unknown,
  // `now`: tanggal acuan; bawaan hari ini. Dibuat parameter agar tes bisa memakai tanggal tetap.
  now: Date = new Date(),
  // `opts`: opsi tambahan (magang, rentang hanya-tahun); bawaan objek kosong berarti semua baris dihitung apa adanya.
  opts: ExperienceYearsOptions = {}
// Hasil: `ExperienceYears`, atau null bila tidak ada baris sama sekali.
): ExperienceYears | null {
  // Penjaga masukan: bukan larik atau kosong berarti tidak ada riwayat yang bisa dihitung. Pemanggil membedakan `null` (tidak ada data) dari hasil dengan `years: 0` (ada data tetapi tidak ada yang terpakai).
  if (!Array.isArray(rows) || rows.length === 0) return null
  // Nomor bulan sekarang dengan rumus yang sama seperti `monthIndex` (`getUTCMonth()` sudah berbasis 0, jadi tidak perlu dikurangi 1). Memakai UTC supaya hasil tidak bergantung zona waktu server.
  const nowIdx = now.getUTCFullYear() * 12 + now.getUTCMonth()
  // `spans` menampung rentang [bulanMulai, bulanSelesai]. Tipe `[number, number]` adalah tuple: larik dengan tepat dua angka.
  const spans: Array<[number, number]> = []
  // Penghitung baris yang dilewati karena tanggal rusak, di masa depan, atau magang yang dikecualikan.
  let skipped = 0
  // Loop tiap baris pengalaman satu per satu (`for...of`, seperti `foreach` di PHP).
  for (const r of rows) {
    // Elemen yang bukan objek (null, angka) diganti objek kosong `{}` lalu di-cast ke WorkPeriodRow; baris kosong ini nanti gugur di pemeriksaan tanggal (skipped).
    const row = (r && typeof r === 'object' ? r : {}) as WorkPeriodRow
    // Bila opsi `excludeInternships` aktif dan baris ini magang, jangan dihitung.
    if (opts.excludeInternships && isInternshipPeriod(row)) {
      // Tambah penghitung baris yang dilewati.
      skipped++
      // `continue`: lompat ke baris berikutnya.
      continue
    }
    // Bulan mulai sebagai nomor bulan absolut (bisa null bila tanggal tak terbaca); `let` karena nilainya dapat dipangkas di bawah.
    let start = monthIndex(row.start_date)
    // `open` = baris masih berjalan. `row.end_date == null` (dua tanda sama dengan, sengaja) bernilai benar untuk null maupun undefined.
    const open = row.is_current === true || row.end_date == null || row.end_date === ''
    // Baris yang masih berjalan berakhir di bulan sekarang; selain itu bulan selesai dibaca dari `end_date` (bisa `null` bila tidak terbaca).
    let end = open ? nowIdx : monthIndex(row.end_date)
    // Baris dilewati bila: tanggal mulai atau selesai tak terbaca, mulai di masa depan, atau selesai lebih awal dari mulai. Sesudah pemeriksaan ini TypeScript tahu `start` dan `end` bukan null (penyempitan tipe).
    if (start === null || end === null || start > nowIdx || end < start) {
      // Baris tidak valid atau tidak masuk akal: tambah penghitung dilewati...
      skipped++
      // ...lalu lanjut ke baris berikutnya.
      continue
    }
    // Mode konservatif: hanya berlaku bila opsinya aktif, baris ditandai hanya-tahun, dan rentangnya minimal 11 bulan selisih (hampir setahun penuh atau lebih).
    if (opts.conservativeYearOnly && isYearOnlyPeriod(row) && end - start >= 11) {
      // Rentang hanya-tahun (mis. 2023 - 2024 disimpan 2023-01 .. 2024-12 = 24 bln): pangkas 6 bulan di kedua ujung
      // bila rentang penuh agar 1 tahun hanya-tahun bernilai ~12 bulan (bukan 24 bulan).
      const startYear = Math.floor(start / 12)
      // Tahun selesai = nomor bulan selesai dibagi 12 dibulatkan ke bawah.
      const endYear = Math.floor(end / 12)
      // Syarat pangkas: mulai tepat bulan Januari (sisa bagi 12 = 0), baris sudah selesai (bukan `open`), selesai di bulan Desember (sisa 11), dan tahun selesai lebih besar dari tahun mulai.
      if (start % 12 === 0 && !open && end % 12 === 11 && endYear > startYear) {
        // Geser mulai ke bulan Juli tahun mulai (bulan ke-6 dihitung dari 0), memangkas separuh tahun di ujung awal.
        start = startYear * 12 + 6
        // Geser selesai ke bulan Juni tahun selesai, memangkas separuh tahun di ujung akhir. Contoh: 2023-01 sampai 2024-12 (24 bulan) menjadi 2023-07 sampai 2024-06 (12 bulan).
        end = endYear * 12 + 5
      }
    }
    // Bulan selesai dibatasi paling jauh bulan sekarang, jadi tanggal selesai di masa depan tidak menambah pengalaman.
    spans.push([start, Math.min(end, nowIdx)])
  }
  // Urutkan menurut bulan mulai (naik). Pengurutan ini syarat algoritma penggabungan di bawah: rentang yang beririsan menjadi bersebelahan.
  spans.sort((a, b) => a[0] - b[0])
  // Total bulan bekerja (hasil akhir), mulai dari nol.
  let months = 0
  // `cur` = rentang gabungan yang sedang dibangun. Loop di bawah: rentang pertama menjadi `cur`; rentang berikutnya yang mulai paling lambat sebulan sesudah `cur` berakhir (`s <= cur[1] + 1`) digabung dengan memperpanjang akhirnya; selain itu `cur` ditutup (bulannya dijumlahkan) dan rentang baru dimulai. `for (const [s, e] of spans)` adalah destructuring tuple.
  let cur: [number, number] | null = null
  // Telusuri rentang yang sudah urut; `[s, e]` adalah bulan mulai dan bulan selesai rentang ini (destructuring larik).
  for (const [s, e] of spans) {
    // Rentang pertama: jadikan rentang gabungan awal.
    if (!cur) cur = [s, e]
    else if (s <= cur[1] + 1) cur[1] = Math.max(cur[1], e) // tumpang tindih atau bersambung langsung
    else { // Rentang baru terpisah (ada jeda bulan): tutup rentang gabungan lama dan mulai yang baru.
      // Tambahkan lama rentang lama: selesai - mulai + 1 (ditambah 1 karena bulan awal dan akhir sama-sama dihitung).
      months += cur[1] - cur[0] + 1
      // Mulai rentang gabungan baru dari rentang ini.
      cur = [s, e]
    }
  }
  // Rentang gabungan terakhir belum ditutup di dalam loop, jadi dijumlahkan di sini. `+ 1` karena bulan mulai dan bulan selesai sama-sama dihitung.
  if (cur) months += cur[1] - cur[0] + 1
  // `used` = jumlah baris yang dihitung (sebelum digabung), `skipped` = jumlah baris yang dilewati. `Math.floor` membulatkan ke bawah: 23 bulan menjadi 1 tahun.
  return { months, years: Math.floor(months / 12), used: spans.length, skipped }
}
