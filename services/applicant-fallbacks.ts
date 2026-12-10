/**
 * applicant-fallbacks.ts: aturan cadangan untuk data pelamar (negara, kota, status visa) yang kosong di Pengaturan Otomasi.
 *
 * PERAN FILE
 * Pengguna sering tidak mengisi kolom seperti negara, kota, atau "perlu sponsor visa" di Pengaturan Otomasi (tabel `user_automation_settings`), padahal formulir lowongan menanyakannya. File ini menurunkan jawaban cadangan dari data lain: negara dan kota dari teks lokasi di Profil ("Yogyakarta, Indonesia"), nama kota yang bersih untuk kotak cari portal ("Yogyakarta dan Sekitarnya" menjadi "Yogyakarta"), dan penilaian apakah nilai `require_visa` hanya nilai bawaan database yang belum pernah dipilih pengguna. Semua fungsinya murni: tanpa jaringan dan tanpa database.
 *
 * POSISI DI ALUR APPLIFY (siapa memanggil file ini)
 * - Backend: services/approval-answers.service.ts (jawaban di layar persetujuan), services/form-autofill.service.ts (pengisi formulir otomatis), services/extension-planner.ts (perencana isian ekstensi), services/country-question.ts, services/country-bound-questions.ts, dan services/us-work-authorization.ts.
 * - Worker: worker/src/lib/ai.ts (pembuat data kandidat) memanggil salinannya supaya backend dan worker sepakat.
 * - Berkas ini tidak memanggil file lain.
 *
 * SALINAN (DUA TEMPAT, ISI HARUS SAMA PERSIS BYTE DEMI BYTE)
 *   1. backend/services/applicant-fallbacks.ts   (sumber kebenaran)
 *   2. worker/src/lib/applicantFallbacks.ts      (nama berkas camelCase di worker)
 * Kenapa diduplikasi dan tidak diimpor dari satu tempat: backend dan worker adalah dua repositori yang dideploy sendiri-sendiri, jadi worker tidak bisa mengimpor dari folder backend. Tes worker/tests/applicant-fallbacks.test.ts membandingkan kedua berkas byte demi byte (dilewati bila backend tidak ada di samping worker); backend/tests/applicant-fallbacks.test.ts dan visa-default.test.ts menguji perilakunya. Ubah di backend lalu salin ke worker.
 *
 * ANALOGI LARAVEL
 * Seperti helper kecil (`app/Support/Location.php`) dengan beberapa static method yang mengubah string lokasi bebas menjadi nilai terstruktur; daftar negara dan kota di atas bertindak seperti tabel referensi (seeder) yang disimpan di kode, bukan di MySQL.
 *
 * DAFTAR ISI
 * - UNCONFIRMED_DEFAULT_CONFIDENCE: skor keyakinan untuk jawaban dari nilai bawaan database.
 * - COUNTRY_NAMES, normalizeName, COUNTRY_BY_NAME: kamus nama negara (kanonik Inggris, alias Indonesia, singkatan).
 * - INDONESIA_PLACES, normalizePlace, INDONESIA_PLACE_SET, PLACE_PREFIX, PLACE_SUFFIX, INDONESIA_PLACE_WORDS, isIndonesiaPlace: daftar dan pencocok provinsi dan kota Indonesia.
 * - locationParts: memecah teks lokasi per koma.
 * - countryFromLocation, cityFromLocation: negara dan kota dari teks lokasi.
 * - searchableCityName: nama kota bersih untuk kotak cari.
 * - isUnconfirmedVisaDefault: apakah `require_visa` hanya nilai bawaan database.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa negara diturunkan dari daftar tetap dan bukan memanggil layanan geokoding? Hasilnya harus deterministik, tanpa jaringan, dan tidak boleh menebak: negara yang salah pada pertanyaan seperti izin kerja berakibat buruk. Karena itu "Atlanta, Georgia" sengaja menghasilkan null, dan nama ambigu seperti "Georgia" atau "Jordan" sengaja tidak ada di daftar negara.
 * 2. Kenapa nilai "No" (huruf N besar) pada `require_visa` dianggap belum dipilih? Itu nilai bawaan kolom di database production (pada 200 baris snapshot 3 Oktober 2026 semuanya "No", padahal seed tidak pernah mengisinya). Halaman Pengaturan Agen menyimpan pilihan pengguna dengan huruf kecil ("no" atau "yes"). Jawaban dari nilai bawaan diberi keyakinan 0,6 supaya ditandai untuk dicek.
 * 3. Apa yang terjadi pada lokasi "Indonesia, Remote"? Bagian terakhir bukan nama negara, tetapi ada nama negara di bagian lain, sehingga maksudnya tidak jelas dan hasilnya null.
 * 4. Bagaimana sebuah bagian lokasi dikenali sebagai tempat di Indonesia (`isIndonesiaPlace`)? Pertama dicocokkan utuh dengan daftar ("Sleman"), lalu setelah awalan dan akhiran dibuang ("Kota Bandung" menjadi "bandung"), lalu dicari sebagai kata utuh di dalam teks yang susunannya lain ("Special Region Yogyakarta"). Pencarian kata utuh hanya memakai nama minimal enam huruf agar nama pendek seperti "Bali" tidak salah cocok di tengah teks.
 */

/**
 * Aturan cadangan untuk data pelamar yang kosong di Pengaturan Otomasi (`user_automation_settings`). Fungsi murni:
 * tanpa jaringan dan database. Dipakai jawaban formulir di layar persetujuan (approval-answers.service.ts,
 * form-autofill.service.ts) dan pembuat data kandidat worker (worker/src/lib/ai.ts), supaya keduanya sepakat.
 *
 * Berkas ini disalin byte demi byte ke worker/src/lib/applicantFallbacks.ts (paket terpisah); ubah keduanya sekaligus.
 * Tes di worker/tests/applicant-fallbacks.test.ts memeriksa kesamaannya.
 *
 * Dua aturan:
 *   1. Negara diturunkan dari teks lokasi Profil dengan dua cara. Pertama, bagian terakhir (setelah koma terakhir)
 *      adalah nama negara yang dikenal: "Yogyakarta, Indonesia" menghasilkan "Indonesia". Nama negara yang tertulis
 *      jelas selalu menang: "Jakarta, Singapore" menghasilkan "Singapore". Kedua, bila tidak ada satu bagian pun yang
 *      berupa nama negara, dan salah satu bagiannya provinsi atau kota Indonesia yang dikenal (daftar tetap
 *      INDONESIA_PLACES: 38 provinsi, ibu kota provinsi, dan beberapa kota besar), hasilnya "Indonesia":
 *      "Daerah Istimewa Yogyakarta" dan "Sleman, Yogyakarta" menghasilkan "Indonesia". Kota atau provinsi lain tetap
 *      tidak ditebak: "Atlanta, Georgia" menghasilkan null. Daftarnya sengaja tanpa nama yang juga dipakai negara
 *      lain.
 *   2. "No" pada `require_visa` (huruf N besar, persis) adalah nilai bawaan kolom di database production, bukan
 *      pilihan pengguna. Pada 200 baris snapshot 3 Oktober 2026 (.backup/2026-10-03-db-reconcile) semuanya "No"
 *      padahal skrip seed tidak pernah mengisinya, dan database/schema.sql tidak memuat nilai bawaan itu (hanya
 *      live schema yang memuatnya). Halaman Pengaturan Agen menyimpan pilihan pengguna dengan huruf kecil
 *      ("no" atau "yes"), jadi "No" persis berarti belum pernah dipilih.
 */

/**
 * UNCONFIRMED_DEFAULT_CONFIDENCE: nilai keyakinan (0 sampai 1) untuk jawaban yang datanya hanya nilai bawaan database. 0,6 berarti "sedang"; pemanggil membandingkannya dengan ambang tertentu sehingga jawaban itu selalu ditandai untuk dicek pengguna.
 *
 * Dipakai services/form-autofill.service.ts pada jawaban pertanyaan sponsor visa (nilai biasa 0,95 diganti 0,6 bila `require_visa` hanya nilai bawaan).
 *
 * Kalau diubah: angka lebih besar dari ambang cek membuat jawaban dari nilai bawaan tidak lagi ditandai "perlu dicek". Itu berbahaya karena nilai "No" di sana bukan pilihan pengguna.
 */
/** Keyakinan jawaban yang datanya hanya nilai bawaan database: "sedang", jadi selalu ditandai untuk dicek. */
export const UNCONFIRMED_DEFAULT_CONFIDENCE = 0.6

/**
 * COUNTRY_NAMES: daftar nama negara kanonik (bahasa Inggris, sesuai daftar negara di formulir lowongan) beserta alias.
 *
 * Bentuk tiap elemen: `[kanonik, ...alias]` dengan tipe `[string, ...string[]]` (tuple: minimal satu string, sisanya bebas). Contoh: ['Singapore', 'singapura'] artinya "Singapura" dan "Singapore" keduanya dikenali dan dikembalikan sebagai "Singapore". Alias mencakup nama Indonesia (jepang, jerman, belanda), singkatan (usa, uk, uae), dan variasi tulisan.
 *
 * Sengaja tidak memuat nama yang juga nama kota atau negara bagian ("Georgia", "Jordan"), karena ambigu.
 *
 * Kalau diubah: menambah negara memperluas pengenalan; menambah nama ambigu membuat lokasi seperti "Atlanta, Georgia" salah dibaca sebagai negara Georgia.
 */
/**
 * Nama negara kanonik (bahasa Inggris, sesuai daftar negara di formulir lowongan) beserta nama lain dalam bahasa
 * Indonesia dan singkatannya. Sengaja tanpa nama yang juga nama kota atau negara bagian ("Georgia", "Jordan").
 */
const COUNTRY_NAMES: Array<[string, ...string[]]> = [
  ['Indonesia', 'republik indonesia', 'republic of indonesia'], // nama kanonik Indonesia dan dua nama resmi
  ['Malaysia'], // Malaysia, tanpa alias
  ['Singapore', 'singapura'], // Singapore dan alias Indonesia singapura
  ['Thailand'], // Thailand
  ['Vietnam', 'viet nam'], // Vietnam dan penulisan dua kata
  ['Philippines', 'the philippines', 'filipina'], // Philippines, bentuk "the", dan alias filipina
  ['Brunei', 'brunei darussalam'], // Brunei dan nama resmi
  ['Cambodia', 'kamboja'], // Cambodia dan alias kamboja
  ['Laos'], // Laos
  ['Myanmar', 'burma'], // Myanmar dan nama lama Burma
  ['Timor-Leste', 'timor leste', 'east timor', 'timor timur'], // Timor-Leste dan berbagai penulisannya
  ['India'], // India
  ['Pakistan'], // Pakistan
  ['Bangladesh'], // Bangladesh
  ['Sri Lanka'], // Sri Lanka
  ['Japan', 'jepang'], // Japan dan alias jepang
  ['South Korea', 'korea selatan', 'republic of korea'], // South Korea, alias Indonesia, dan nama resmi
  ['China', 'tiongkok', 'cina', "people's republic of china"], // China, tiongkok, cina, dan nama resmi
  ['Hong Kong'], // Hong Kong
  ['Taiwan'], // Taiwan
  ['Australia'], // Australia
  ['New Zealand', 'selandia baru'], // New Zealand dan alias selandia baru
  ['United States', 'united states of america', 'usa', 'u.s.a.', 'us', 'u.s.', 'amerika serikat'], // United States dengan singkatan usa, us, dan alias amerika serikat
  ['Canada', 'kanada'], // Canada dan alias kanada
  ['Mexico', 'meksiko'], // Mexico dan alias meksiko
  ['Brazil', 'brasil'], // Brazil dan alias brasil
  ['Argentina'], // Argentina
  ['Chile'], // Chile
  ['Colombia', 'kolombia'], // Colombia dan alias kolombia
  ['Peru'], // Peru
  ['United Kingdom', 'uk', 'u.k.', 'great britain', 'britania raya', 'inggris'], // United Kingdom dengan singkatan uk, great britain, britania raya, dan inggris
  ['Ireland', 'irlandia'], // Ireland dan alias irlandia
  ['France', 'prancis'], // France dan alias prancis
  ['Germany', 'jerman', 'deutschland'], // Germany, jerman, dan deutschland
  ['Netherlands', 'the netherlands', 'belanda'], // Netherlands, bentuk "the", dan alias belanda
  ['Belgium', 'belgia'], // Belgium dan alias belgia
  ['Luxembourg', 'luksemburg'], // Luxembourg dan alias luksemburg
  ['Spain', 'spanyol'], // Spain dan alias spanyol
  ['Portugal'], // Portugal
  ['Italy', 'italia'], // Italy dan alias italia
  ['Switzerland', 'swiss'], // Switzerland dan alias swiss
  ['Austria'], // Austria
  ['Sweden', 'swedia'], // Sweden dan alias swedia
  ['Norway', 'norwegia'], // Norway dan alias norwegia
  ['Denmark'], // Denmark
  ['Finland', 'finlandia'], // Finland dan alias finlandia
  ['Poland', 'polandia'], // Poland dan alias polandia
  ['Czech Republic', 'czechia', 'republik ceko', 'ceko'], // Czech Republic, czechia, dan alias Indonesia
  ['Hungary', 'hongaria'], // Hungary dan alias hongaria
  ['Romania', 'rumania'], // Romania dan alias rumania
  ['Greece', 'yunani'], // Greece dan alias yunani
  ['Turkey', 'turkiye', 'turki'], // Turkey, turkiye, dan turki
  ['Russia', 'rusia'], // Russia dan alias rusia
  ['Ukraine', 'ukraina'], // Ukraine dan alias ukraina
  ['Israel'], // Israel
  ['United Arab Emirates', 'uae', 'u.a.e.', 'uni emirat arab'], // United Arab Emirates dengan singkatan uae dan alias Indonesia
  ['Saudi Arabia', 'arab saudi'], // Saudi Arabia dan alias arab saudi
  ['Qatar'], // Qatar
  ['Egypt', 'mesir'], // Egypt dan alias mesir
  ['South Africa', 'afrika selatan'], // South Africa dan alias afrika selatan
  ['Nigeria'], // Nigeria
  ['Kenya'], // Kenya
]

/**
 * normalizeName: menyeragamkan teks nama sebelum dicocokkan ke kamus.
 *
 * Langkah: `normalize('NFD')` menguraikan huruf beraksen menjadi huruf dasar + tanda aksen terpisah; `replace(/[...]/g, '')` membuang tanda aksen itu (rentang Unicode U+0300 sampai U+036F, "combining diacritical marks"), sehingga "Türkiye" menjadi "turkiye"; `toLowerCase()`; spasi berulang menjadi satu; `trim()`.
 */
const normalizeName = (s: string): string =>
  // Mulai dari teks `s`.
  s
    // `normalize('NFD')` memecah huruf beraksen menjadi huruf dasar plus tanda aksen terpisah.
    .normalize('NFD')
    // Buang tanda aksen (rentang karakter gabung Unicode) sehingga "Türkiye" menjadi "Turkiye".
    .replace(/[̀-ͯ]/g, '')
    // Ubah ke huruf kecil.
    .toLowerCase()
    // Ratakan spasi ganda menjadi satu spasi.
    .replace(/\s+/g, ' ')
    // Buang spasi di tepi.
    .trim()

/**
 * COUNTRY_BY_NAME: kamus (Map) dari nama yang sudah dinormalkan ke nama negara kanonik. Dibangun sekali saat modul dimuat oleh loop di bawah.
 */
const COUNTRY_BY_NAME: Map<string, string> = new Map()
// Membangun kamus pencarian: tiap nama (kanonik dan alias, sudah dinormalkan) dipetakan ke nama kanoniknya. Destructuring `[canonical, ...aliases]` memisahkan elemen pertama dari sisanya (rest).
for (const [canonical, ...aliases] of COUNTRY_NAMES) {
  // Untuk tiap nama (nama kanonik dan semua aliasnya), simpan ke kamus dengan kunci nama yang sudah dinormalkan dan nilai nama kanonik; jadi pencarian alias apa pun menghasilkan nama kanonik.
  for (const name of [canonical, ...aliases]) COUNTRY_BY_NAME.set(normalizeName(name), canonical)
}

/**
 * INDONESIA_PLACES: daftar provinsi dan kota Indonesia yang cukup pasti menunjukkan negaranya (38 provinsi dengan nama resmi, nama Inggris, singkatan umum, ibu kota provinsi, dan beberapa kota besar). Dipakai agar lokasi tanpa nama negara ("Daerah Istimewa Yogyakarta", "Sleman, Yogyakarta") tetap dikenali sebagai Indonesia.
 *
 * Sengaja tanpa nama yang juga nama tempat di negara lain, dan tanpa nama pulau atau wilayah luas ("Sumatera", "Kalimantan", "Timur"). Komentar `// Sumatera` dan seterusnya di dalam larik hanya pengelompok per wilayah.
 *
 * Kalau diubah: menambah nama yang juga ada di negara lain membuat lokasi negara itu salah dibaca sebagai Indonesia.
 */
/**
 * Provinsi dan kota di Indonesia yang cukup pasti menunjukkan negaranya. Isinya 38 provinsi (nama resmi, nama
 * Inggris, singkatan umum), ibu kota tiap provinsi, dan beberapa kota besar. Sengaja tanpa nama yang juga nama
 * tempat di negara lain, dan tanpa nama pulau atau wilayah luas ("Sumatera", "Kalimantan", "Timur").
 */
const INDONESIA_PLACES: string[] = [
  // Sumatera
  'Aceh', 'Nanggroe Aceh Darussalam', 'Daerah Istimewa Aceh', 'Banda Aceh',
  'Sumatera Utara', 'Sumatra Utara', 'North Sumatra', 'North Sumatera', 'Sumut', 'Medan', // Sumatera Utara: nama provinsi, ejaan lain, singkatan, ibu kota Medan
  'Sumatera Barat', 'Sumatra Barat', 'West Sumatra', 'West Sumatera', 'Sumbar', 'Padang', // Sumatera Barat: provinsi, ejaan lain, singkatan, ibu kota Padang
  'Riau', 'Pekanbaru', // Riau dan ibu kota Pekanbaru
  'Kepulauan Riau', 'Riau Islands', 'Kepri', 'Tanjung Pinang', 'Tanjungpinang', 'Batam', // Kepulauan Riau: provinsi, ejaan Inggris, singkatan, kota Tanjung Pinang dan Batam
  'Jambi', // Jambi
  'Sumatera Selatan', 'Sumatra Selatan', 'South Sumatra', 'South Sumatera', 'Sumsel', 'Palembang', // Sumatera Selatan: provinsi, ejaan lain, singkatan, ibu kota Palembang
  'Kepulauan Bangka Belitung', 'Bangka Belitung', 'Bangka Belitung Islands', 'Babel', 'Pangkal Pinang', 'Pangkalpinang', // Kepulauan Bangka Belitung: provinsi, ejaan lain, singkatan, ibu kota Pangkal Pinang
  'Bengkulu', // Bengkulu
  'Lampung', 'Bandar Lampung', // Lampung dan ibu kota Bandar Lampung
  // Jawa
  'DKI Jakarta', 'DKI', 'DKJ', 'Daerah Khusus Jakarta', 'Daerah Khusus Ibukota Jakarta', 'Daerah Khusus Ibu Kota Jakarta',
  'Special Capital Region of Jakarta', 'Jakarta Capital Region', 'Jakarta', 'Jakarta Raya', 'Jabodetabek', // Jakarta: nama resmi Inggris, nama umum, dan Jabodetabek
  'Jakarta Pusat', 'Jakarta Selatan', 'Jakarta Barat', 'Jakarta Timur', 'Jakarta Utara', // Lima wilayah administrasi Jakarta (nama Indonesia)
  'Central Jakarta', 'South Jakarta', 'West Jakarta', 'East Jakarta', 'North Jakarta', // Lima wilayah administrasi Jakarta (nama Inggris)
  'Jawa Barat', 'West Java', 'Jabar', 'Bandung', 'Bekasi', 'Depok', 'Bogor', 'Cirebon', 'Karawang', // Jawa Barat: provinsi, ejaan Inggris, singkatan, dan kota-kota besarnya
  'Banten', 'Serang', 'Tangerang', 'Tangerang Selatan', 'South Tangerang', // Banten: provinsi dan kota Serang, Tangerang, Tangerang Selatan
  'Jawa Tengah', 'Central Java', 'Jateng', 'Semarang', 'Surakarta', 'Solo', // Jawa Tengah: provinsi, ejaan Inggris, singkatan, dan kota-kota besarnya
  'Daerah Istimewa Yogyakarta', 'DI Yogyakarta', 'DIY', 'Special Region of Yogyakarta', 'Yogyakarta Special Region', // Daerah Istimewa Yogyakarta: nama resmi dan singkatan
  'Yogyakarta', 'Yogya', 'Jogja', 'Jogjakarta', 'Sleman', 'Bantul', 'Gunungkidul', 'Gunung Kidul', 'Kulon Progo', // Yogyakarta: kota dan kabupaten (Sleman, Bantul, Gunungkidul, Kulon Progo) dengan variasi ejaan
  'Jawa Timur', 'East Java', 'Jatim', 'Surabaya', 'Malang', // Jawa Timur: provinsi, ejaan Inggris, singkatan, Surabaya, Malang
  // Bali dan Nusa Tenggara
  'Bali', 'Denpasar',
  'Nusa Tenggara Barat', 'West Nusa Tenggara', 'NTB', 'Mataram', // Nusa Tenggara Barat: provinsi, ejaan Inggris, singkatan, ibu kota Mataram
  'Nusa Tenggara Timur', 'East Nusa Tenggara', 'NTT', 'Kupang', // Nusa Tenggara Timur: provinsi, ejaan Inggris, singkatan, ibu kota Kupang
  // Kalimantan
  'Kalimantan Barat', 'West Kalimantan', 'Kalbar', 'Pontianak',
  'Kalimantan Tengah', 'Central Kalimantan', 'Kalteng', 'Palangka Raya', 'Palangkaraya', // Kalimantan Tengah: provinsi, ejaan Inggris, singkatan, ibu kota Palangka Raya
  'Kalimantan Selatan', 'South Kalimantan', 'Kalsel', 'Banjarmasin', // Kalimantan Selatan: provinsi, ejaan Inggris, singkatan, ibu kota Banjarmasin
  'Kalimantan Timur', 'East Kalimantan', 'Kaltim', 'Samarinda', 'Balikpapan', // Kalimantan Timur: provinsi, ejaan Inggris, singkatan, kota Samarinda dan Balikpapan
  'Kalimantan Utara', 'North Kalimantan', 'Kaltara', 'Tanjung Selor', // Kalimantan Utara: provinsi, ejaan Inggris, singkatan, ibu kota Tanjung Selor
  // Sulawesi
  'Sulawesi Utara', 'North Sulawesi', 'Sulut', 'Manado',
  'Sulawesi Tengah', 'Central Sulawesi', 'Sulteng', 'Palu', // Sulawesi Tengah: provinsi, ejaan Inggris, singkatan, ibu kota Palu
  'Sulawesi Selatan', 'South Sulawesi', 'Sulsel', 'Makassar', // Sulawesi Selatan: provinsi, ejaan Inggris, singkatan, ibu kota Makassar
  'Sulawesi Tenggara', 'Southeast Sulawesi', 'South East Sulawesi', 'Sultra', 'Kendari', // Sulawesi Tenggara: provinsi, ejaan Inggris, singkatan, ibu kota Kendari
  'Gorontalo', // Gorontalo
  'Sulawesi Barat', 'West Sulawesi', 'Sulbar', 'Mamuju', // Sulawesi Barat: provinsi, ejaan Inggris, singkatan, ibu kota Mamuju
  // Maluku dan Papua
  'Maluku', 'Moluccas', 'Ambon',
  'Maluku Utara', 'North Maluku', 'Malut', 'Sofifi', 'Ternate', // Maluku Utara: provinsi, ejaan Inggris, singkatan, kota Sofifi dan Ternate
  'Papua', 'Jayapura', // Papua dan ibu kota Jayapura
  'Papua Barat', 'West Papua', 'Manokwari', // Papua Barat dan ibu kota Manokwari
  'Papua Selatan', 'South Papua', 'Merauke', // Papua Selatan dan ibu kota Merauke
  'Papua Tengah', 'Central Papua', 'Nabire', // Papua Tengah dan ibu kota Nabire
  'Papua Pegunungan', 'Highland Papua', 'Mountain Papua', 'Wamena', // Papua Pegunungan dan ibu kota Wamena
  'Papua Barat Daya', 'Southwest Papua', 'South West Papua', 'Sorong', // Papua Barat Daya dan kota Sorong
]

/**
 * normalizePlace: seperti normalizeName, ditambah titik dibuang dan tanda hubung menjadi spasi, sehingga "D.I. Yogyakarta" menjadi "di yogyakarta". Dipakai untuk daftar tempat dan untuk bagian lokasi yang diuji.
 */
/** Seperti normalizeName, ditambah titik dibuang dan tanda hubung jadi spasi ("D.I. Yogyakarta" -> "di yogyakarta"). */
const normalizePlace = (s: string): string => normalizeName(s).replace(/\./g, '').replace(/-/g, ' ').replace(/\s+/g, ' ').trim()

/**
 * INDONESIA_PLACE_SET: Set (himpunan) berisi seluruh INDONESIA_PLACES yang sudah dinormalkan, untuk pengecekan keanggotaan cepat (`has`).
 */
const INDONESIA_PLACE_SET: Set<string> = new Set(INDONESIA_PLACES.map(normalizePlace))

/**
 * PLACE_PREFIX dan PLACE_SUFFIX: regex pembuang awalan dan akhiran yang sering menempel di nama tempat ("Kota Bandung", "Kabupaten Sleman", "Greater Jakarta Area", "Yogyakarta City").
 *
 * PLACE_PREFIX: `^` = awal teks; `(?:kota|kabupaten|kab|provinsi|prov|greater|city of|province of)` = salah satu awalan; `\s+` = spasi sesudahnya. PLACE_SUFFIX: spasi lalu salah satu (metropolitan area, area, province, city, regency) sampai akhir teks (`$`).
 */
/** Awalan dan akhiran yang sering menempel di nama tempat: "Kota Bandung", "Greater Jakarta Area", "Yogyakarta City". */
const PLACE_PREFIX = /^(?:kota|kabupaten|kab|provinsi|prov|greater|city of|province of)\s+/
// Akhiran yang sering menempel: "metropolitan area", "area", "province", "city", "regency"; dibuang sebelum pencocokan ulang.
const PLACE_SUFFIX = /\s+(?:metropolitan area|area|province|city|regency)$/

/**
 * INDONESIA_PLACE_WORDS: daftar regex untuk mencari nama tempat Indonesia yang khas sebagai kata utuh di dalam teks yang susunannya lain ("Special Region Yogyakarta", "Jakarta Selatan").
 *
 * Langkah pembangunan: (1) ambil semua nama di INDONESIA_PLACE_SET; (2) saring yang panjangnya minimal enam huruf tanpa spasi, supaya nama pendek seperti "bali" atau "solo" tidak ikut cocok di teks yang bukan tempat di Indonesia; (3) ubah tiap nama jadi regex `(?:^|\s)NAMA(?:\s|$)` (nama harus dikelilingi awal teks atau spasi di kiri, dan spasi atau akhir teks di kanan); (4) karakter khusus regex di dalam nama di-escape dulu memakai `replace(/[.*+?^${}()|[\]\\]/g, '\\$&')`, di mana `$&` berarti "teks yang cocok".
 */
/**
 * Nama tempat yang cukup khas untuk dicari sebagai kata utuh di dalam teks yang susunannya lain
 * ("Special Region Yogyakarta", "Jakarta Selatan"). Hanya nama minimal enam huruf, supaya nama pendek seperti
 * "Bali" atau "Solo" tidak ikut cocok di teks yang bukan tempat di Indonesia.
 */
const INDONESIA_PLACE_WORDS: RegExp[] = [...INDONESIA_PLACE_SET]
  // Hanya nama dengan panjang minimal 6 karakter (tanpa spasi) yang dipakai sebagai kata, agar nama pendek tidak cocok secara tidak sengaja di dalam kata lain.
  .filter((name) => name.replace(/\s/g, '').length >= 6)
  // Ubah tiap nama menjadi regex: nama (karakter spesial di-escape) sebagai kata utuh, diapit awal teks atau spasi di kiri dan spasi atau akhir teks di kanan.
  .map((name) => new RegExp(`(?:^|\\s)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`))

/**
 * isIndonesiaPlace: apakah satu bagian lokasi adalah provinsi atau kota Indonesia yang dikenal.
 *
 * Parameter: `part` satu bagian teks lokasi.
 * Nilai kembali: `true` atau `false`.
 *
 * Langkah kerja:
 *   1. Normalkan bagian itu; bila persis ada di INDONESIA_PLACE_SET: true.
 *   2. Buang awalan dan akhiran (PLACE_PREFIX, PLACE_SUFFIX); bila hasilnya berbeda dan ada di himpunan: true. ("Kota Bandung" menjadi "bandung".)
 *   3. Bila salah satu regex kata utuh INDONESIA_PLACE_WORDS cocok: true (`some` berhenti di yang pertama cocok).
 *   4. Selain itu false.
 */
/** True bila satu bagian lokasi adalah provinsi atau kota Indonesia yang dikenal. */
const isIndonesiaPlace = (part: string): boolean => {
  // Normalkan bagian lokasi (huruf kecil, tanpa aksen, tanpa titik).
  const name = normalizePlace(part)
  // Cocok langsung dengan nama provinsi atau kota di himpunan: benar.
  if (INDONESIA_PLACE_SET.has(name)) return true
  // Buang awalan "Kota", "Kabupaten", "Provinsi", dan sejenisnya serta akhiran "area", "city", dan sejenisnya, lalu pangkas.
  const bare = name.replace(PLACE_PREFIX, '').replace(PLACE_SUFFIX, '').trim()
  // Bila nama berubah setelah dibuang dan hasilnya cocok dengan himpunan, benar.
  if (bare !== name && INDONESIA_PLACE_SET.has(bare)) return true
  // Terakhir, cocokkan sebagai kata utuh di dalam teks dengan daftar regex nama panjang.
  return INDONESIA_PLACE_WORDS.some((re) => re.test(name))
}

/**
 * locationParts: memecah teks lokasi menjadi bagian-bagian di antara koma.
 *
 * Bila `location` bukan string: larik kosong. Selain itu `split(',')`, setiap bagian dipangkas (`trim`), dan bagian kosong dibuang (`filter(Boolean)`). "Sleman,  Yogyakarta, " menjadi ["Sleman", "Yogyakarta"].
 */
const locationParts = (location: unknown): string[] =>
  // Kondisi ternary: hanya bila lokasi berupa string.
  typeof location === 'string'
    // Cabang benar: ambil string lokasi.
    ? location
        // Pecah dengan koma menjadi bagian (mis. "Jakarta, Indonesia" menjadi dua bagian).
        .split(',')
        // Pangkas spasi tiap bagian.
        .map((p) => p.trim())
        // Buang bagian kosong (`filter(Boolean)`).
        .filter(Boolean)
    // Cabang salah: bukan string, kembalikan larik kosong.
    : []

/**
 * countryFromLocation: menurunkan negara dari teks lokasi bebas.
 *
 * Parameter: `location` teks lokasi (bentuk bebas).
 * Nilai kembali: nama negara kanonik bahasa Inggris ("Amerika Serikat" menjadi "United States"), atau `null` bila tidak ada petunjuk yang pasti.
 *
 * Langkah kerja:
 *   1. Pecah lokasi per koma; kosong: null.
 *   2. Bila BAGIAN TERAKHIR adalah nama negara: itulah hasilnya, apa pun bagian lain.
 *   3. Bila ada nama negara di bagian lain (bukan terakhir), mis. "Indonesia, Remote": null karena maksudnya tidak jelas.
 *   4. Tanpa nama negara, bila salah satu bagian provinsi atau kota Indonesia yang dikenal: "Indonesia". Selain itu null.
 *
 * Efek samping: tidak ada.
 *
 * Kalau diubah: urutan langkah 2 sebelum 3 membuat "Jakarta, Singapore" menghasilkan "Singapore" (nama negara yang tertulis jelas menang atas kota Indonesia). Memindahkan langkah 4 ke depan membuat "Jakarta, Singapore" menjadi "Indonesia", salah. Menghapus langkah 3 membuat "Indonesia, Remote" menjadi "Indonesia" lewat tebakan.
 */
/**
 * Negara dari teks lokasi bebas, atau null bila tidak ada petunjuk yang pasti. Hasilnya selalu nama kanonik
 * bahasa Inggris ("Amerika Serikat" -> "United States"). Urutannya:
 *   1. Bagian terakhir adalah nama negara ("Yogyakarta, Indonesia" -> "Indonesia"): itu hasilnya, apa pun
 *      bagian lainnya.
 *   2. Ada nama negara di bagian lain ("Indonesia, Remote"): null, karena maksudnya tidak jelas.
 *   3. Tanpa nama negara, salah satu bagian provinsi atau kota Indonesia yang dikenal ("Daerah Istimewa
 *      Yogyakarta", "Sleman, Yogyakarta") -> "Indonesia".
 */
export function countryFromLocation(location: unknown): string | null {
  // Pecah lokasi menjadi bagian.
  const parts = locationParts(location)
  // Lokasi kosong: tidak ada negara, kembalikan null.
  if (parts.length === 0) return null
  // `parts[parts.length - 1]` = bagian terakhir. `Map.get` mengembalikan nama kanonik atau `undefined` bila bukan nama negara, sehingga `if (explicit)` hanya benar untuk nama negara yang dikenal.
  const explicit = COUNTRY_BY_NAME.get(normalizeName(parts[parts.length - 1]))
  // Bagian terakhir adalah nama negara yang dikenal: kembalikan nama kanoniknya (mis. "Singapura" menjadi "Singapore").
  if (explicit) return explicit
  // Sampai sini bagian terakhir BUKAN negara. Bila bagian lain ternyata nama negara, lokasinya ambigu: null.
  if (parts.some((p) => COUNTRY_BY_NAME.has(normalizeName(p)))) return null
  // `some(isIndonesiaPlace)`: true bila ada satu saja bagian yang dikenal sebagai tempat di Indonesia. Fungsi diteruskan langsung sebagai callback (sama dengan `(p) => isIndonesiaPlace(p)`).
  return parts.some(isIndonesiaPlace) ? 'Indonesia' : null
}

/**
 * cityFromLocation: kota dari teks lokasi bebas, yaitu bagian sebelum koma pertama.
 *
 * Parameter: `location` teks lokasi.
 * Nilai kembali: bagian pertama, atau `null` bila lokasi kosong atau hanya berisi nama negara ("Indonesia" tidak punya kota; nama negara tidak boleh dipakai sebagai kota).
 *
 * Lokasi satu bagian berupa provinsi ("Daerah Istimewa Yogyakarta") tetap dipakai apa adanya karena itu yang diketik pengguna; jawaban dari Profil ditandai "sedang" supaya dicek.
 *
 * Kalau diubah: bila pemeriksaan "satu bagian nama negara" dihapus, kolom kota formulir terisi nama negara.
 */
/**
 * Kota dari teks lokasi bebas: bagian sebelum koma pertama. Lokasi yang hanya berisi nama negara ("Indonesia")
 * tidak punya kota, jadi hasilnya null, bukan nama negara yang dipakai sebagai kota. Lokasi satu bagian yang
 * berupa provinsi ("Daerah Istimewa Yogyakarta") tetap dipakai apa adanya: itu yang diketik pengguna, dan jawaban
 * dari Profil memang ditandai "sedang" supaya dicek.
 */
export function cityFromLocation(location: unknown): string | null {
  // Pecah lokasi menjadi bagian.
  const parts = locationParts(location)
  // Lokasi kosong: tidak ada kota, null.
  if (parts.length === 0) return null
  // Hanya satu bagian dan itu nama negara (mis. "Indonesia"): bukan kota, null.
  if (parts.length === 1 && COUNTRY_BY_NAME.has(normalizeName(parts[0]))) return null
  // Kota = bagian pertama lokasi.
  return parts[0]
}

/**
 * searchableCityName: nama kota yang bersih untuk kotak cari kota di portal (combobox pencarian).
 *
 * "Yogyakarta dan Sekitarnya" dan "Greater Jakarta Area" tidak ada di daftar saran portal, jadi dicari "Yogyakarta" dan "Jakarta".
 *
 * Parameter: `city` teks kota (bentuk bebas).
 * Nilai kembali: kota yang sudah dibersihkan; teks tanpa embel-embel dikembalikan apa adanya; `null` hanya bila kosong.
 *
 * Langkah kerja (urut): (1) buang "dan/and/&/+ sekitarnya/surroundings/vicinity/environs" sampai akhir teks; (2) buang awalan "Greater "; (3) buang akhiran " area" atau " metropolitan area" atau " metro area"; (4) rapikan spasi.
 *
 * Kalau diubah: bagian ini berstatus BEKU (penanda STATUS UAT-031 tepat di bawah komentar ini): jangan diubah kecuali tugasnya menyebut file ini. Bila embel-embel tidak dibuang, kotak cari portal tidak menemukan saran dan pengisian formulir gagal.
 */
// STATUS UAT-031: SELESAI | unit+integrasi LOLOS (tests/saved-answer-fit.test.ts, tests/extension-planner-saved-answer-fit.test.ts) | E2E LOLOS 2026-12-03 oleh Claude (SmartRecruiters Grab Intern [GIP] - Tech Engineering, terkirim 08:30 UTC, bukti vault 51) | BEKU: jangan ubah
/**
 * Nama kota untuk kotak cari kota (combobox pencarian): hanya kata kota, tanpa embel-embel wilayah. "Yogyakarta dan Sekitarnya"
 * dan "Greater Jakarta Area" tidak ada di daftar saran portal, jadi dicari "Yogyakarta" dan "Jakarta". Teks tanpa embel-embel
 * dikembalikan apa adanya; null hanya bila kosong.
 */
export function searchableCityName(city: unknown): string | null {
  // Mulai dari kota (string dipangkas; bila bukan string, kosong).
  let c = typeof city === 'string' ? city.trim() : ''
  // Kosong: tidak ada nama yang bisa dicari, null.
  if (!c) return null
  // Rantai pembersihan pada `c`:
  c = c
    // Regex 1: spasi opsional, lalu "&", "+", atau kata "dan"/"and" (`\b` batas kata), spasi opsional, lalu salah satu kata sekitarnya (sekitarnya, sekitar, surroundings, surrounding area(s), vicinity, environs), lalu `.*$` = sisa teks sampai akhir ikut dibuang. Flag `i` = tidak membedakan huruf besar kecil.
    .replace(/\s*(?:&|\+|\b(?:dan|and)\b)\s*(?:sekitarnya|sekitar|surroundings|surrounding areas?|vicinity|environs)\b.*$/i, '')
    // Membuang awalan "Greater " ("Greater Jakarta" menjadi "Jakarta").
    .replace(/^greater\s+/i, '')
    // Membuang akhiran " area", " metropolitan area", atau " metro area" di akhir teks (`$`).
    .replace(/\s+(?:metropolitan|metro)?\s*area$/i, '')
    // Ratakan spasi ganda.
    .replace(/\s+/g, ' ')
    // Pangkas spasi tepi.
    .trim()
  // Kembalikan nama bersih, atau null bila akhirnya kosong.
  return c || null
}

/**
 * isUnconfirmedVisaDefault: apakah `require_visa` hanya berisi nilai bawaan database.
 *
 * Parameter: `value` isi kolom `require_visa` (bentuk bebas).
 * Nilai kembali: `true` hanya bila `value` string yang sesudah dipangkas persis "No" (huruf N besar). Nilai kosong bukan nilai bawaan ini: itu "belum diisi" dan ditangani pemanggil.
 *
 * Alasan: "No" huruf besar adalah nilai bawaan kolom di database production (database/schema.sql tidak memuat nilai bawaan itu; hanya live schema), sedangkan Pengaturan Agen menyimpan pilihan pengguna dengan huruf kecil ("no" atau "yes").
 *
 * Kalau diubah: perbandingan huruf besar kecil di sini disengaja. Membuatnya tak peka huruf menjadikan pilihan "no" yang sungguh dipilih pengguna ikut dianggap belum dipilih.
 */
/**
 * True bila `require_visa` berisi nilai bawaan database ("No" persis, huruf N besar), yaitu pengguna belum pernah
 * memilih. Pilihan pengguna di Pengaturan Agen tersimpan sebagai "no" atau "yes" (huruf kecil). Nilai kosong
 * bukan nilai bawaan ini: itu "belum diisi" dan ditangani pemanggil.
 */
export function isUnconfirmedVisaDefault(value: unknown): boolean {
  // Benar hanya bila `value` string yang setelah dipangkas persis "No" (N besar): nilai bawaan kolom di database production. Pilihan pengguna di Pengaturan Agen tersimpan huruf kecil ("no" atau "yes"), jadi perbandingan ini sengaja peka huruf besar kecil.
  return typeof value === 'string' && value.trim() === 'No'
}
