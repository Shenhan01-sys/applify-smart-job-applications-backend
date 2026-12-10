/**
 * Test vectors for the recipient address of an email_apply job: addresses that must pass and attempts
 * (header injection, recipient lists, display names, unicode line breaks, over-long and non-string values)
 * that must be refused. This file is copied byte for byte to worker/tests/helpers/emailVectors.ts, so the
 * backend queue guard and the worker run exactly the same cases.
 */
// Berkas bantu tes (bukan tes): daftar alamat surel penerima untuk lamaran lewat surel, dipakai tes antrean backend dan tes pengirim surel worker.
// Kenapa penting: alamat dari lowongan berasal dari luar; baris baru yang lolos bisa menambah penerima tersembunyi (header injection) sehingga CV pelamar terkirim ke orang lain.
// Konsep: test vector = pasangan masukan dan keputusan yang diharapkan. Perbandingan Laravel (Applify tidak memakai PHP): mirip dataProvider di PHPUnit atau dataset di Pest.

// A 254-character address: 64-character local part, 189-character domain (63 + 63 + 57-character labels + "com").
// Alamat sah terpanjang, dirakit dari pengulangan huruf supaya panjangnya pasti.
export const ADDR_254 = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(57)}.com`

// Fixture: alamat yang WAJIB diterima. Tanpa daftar ini, penjaga yang menolak semuanya akan tampak aman.
export const ACCEPTED = [
  'hrd@contoh.test',  // alamat HR paling biasa
  'hr@x.test',  // domain dan nama sangat pendek tetap sah
  'HRD@Contoh.Test',  // huruf besar tidak membuat alamat ditolak
  'first.last+jobs@sub.contoh.co.id',  // titik dan tanda + di nama, domain bertingkat co.id
  'a_b-c%d@mail-server.example.com',  // tanda _ - % di nama dan tanda hubung di domain
  'hr@xn--bcher-kva.example',  // domain beraksara non-Latin yang sudah ditulis dalam bentuk punycode (xn--)
  `${'a'.repeat(64)}@x.test`,  // nama 64 karakter: tepat di batas atas
  ADDR_254,  // alamat 254 karakter: tepat di batas atas panjang total
]

// Satu vektor = [label untuk pesan galat, nilai yang dicoba]. Nilainya `unknown` karena penyerang bisa mengirim tipe apa pun.
export type Vector = [string, unknown]

// Unicode and control characters that end a header line or are treated as a line break by some parser.
export const BREAKS: Array<[string, string]> = [
  ['CR LF', '\r\n'], ['LF', '\n'], ['CR', '\r'], ['NEL U+0085', '\u0085'], ['LS U+2028', '\u2028'],  // akhir baris Windows, Unix, Mac lama, dan tiga pemisah baris Unicode
  ['PS U+2029', '\u2029'], ['VT', '\u000b'], ['FF', '\u000c'], ['FS U+001C', '\u001c'], ['RS U+001E', '\u001e'],  // pemisah paragraf, tab vertikal, ganti halaman, dan dua pemisah berkas
  ['NUL', '\u0000'], ['DEL', '\u007f'], ['tab', '\t'], ['zero-width space', '\u200b'], ['BOM', '\ufeff'],  // karakter kosong, hapus, tab, dan karakter tak terlihat
]

// Fixture: tiap karakter pemutus dicoba di lima posisi. flatMap = seperti map lalu meratakan hasilnya (collect()->flatMap di Laravel; Applify tidak memakai PHP).
export const BREAK_VECTORS: Vector[] = [
  ...BREAKS.flatMap(([n, c]): Vector[] => [
    [`${n} lalu Bcc`, `hr@x.test${c}Bcc: attacker@evil.test`],  // serangan utama: baris baru lalu menambah penerima tersembunyi milik penyerang
    [`${n} di akhir`, `hr@x.test${c}`],  // karakter pemutus di ujung pun harus ditolak, bukan dipangkas diam-diam
    [`${n} di awal`, `${c}hr@x.test`],  // begitu juga di depan alamat
    [`${n} di local part`, `h${c}r@x.test`],  // di tengah nama sebelum tanda @
    [`${n} di domain`, `hr@x${c}.test`],  // di tengah nama domain
  ]),
  ['Bcc lewat CRLF ganda', 'hr@x.test\r\nBcc: a@evil.test\r\n\r\nisi palsu'],  // dua akhir baris mengakhiri header, sisanya menjadi isi surel palsu
  ['Bcc dengan huruf kecil', 'hr@x.test\r\nbcc: a@evil.test'],  // nama header tidak peka huruf besar-kecil, jadi huruf kecil sama berbahayanya
  ['Subject disusupkan', 'hr@x.test\r\nSubject: palsu'],  // penyerang mencoba mengganti judul surel
  ['CRLF sebagai teks escape', 'hr@x.test\\r\\nBcc: a@evil.test'],  // garis miring dan huruf r/n apa adanya, kalau kelak diterjemahkan menjadi baris baru
  ['CRLF dikodekan persen', 'hr@x.test%0d%0aBcc:a@evil.test'],  // bentuk %0d%0a, kalau kelak didekode oleh lapisan lain
]

// Fixture: daftar penerima, nama tampilan, dan bentuk alamat rusak. Semuanya harus ditolak.
export const LIST_AND_SYNTAX_VECTORS: Vector[] = [
  ['daftar dengan koma', 'a@x.test,b@y.test'],  // satu lamaran hanya boleh ke satu penerima
  ['daftar dengan koma dan spasi', 'a@x.test, b@y.test'],  // daftar penerima bergaya ketikan manusia
  ['daftar dengan titik koma', 'a@x.test;b@y.test'],  // pemisah daftar ala Outlook
  ['dua alamat dipisah spasi', 'a@x.test b@y.test'],  // dua penerima tanpa tanda pemisah
  ['koma di awal', ',hr@x.test'],  // sisa daftar yang terpotong
  ['nama tampilan dan kurung sudut', 'Recruiter <hr@x.test>'],  // nama tampilan bisa menyamarkan alamat sebenarnya
  ['nama tampilan berkutip', '"Recruiter" <hr@x.test>'],  // bentuk sama dengan nama diberi tanda kutip
  ['kurung sudut saja', '<hr@x.test>'],  // hanya alamat polos yang diterima
  ['kurung sudut tidak seimbang kanan', 'hr@x.test>'],  // bentuk rusak, tidak boleh ditebak maksudnya
  ['kurung sudut tidak seimbang kiri', '<hr@x.test'],  // sama, kurungnya tinggal yang kiri
  ['komentar RFC', 'hr@x.test (HRD)'],  // standar surel mengizinkan komentar dalam kurung, Applify tidak
  ['local part berkutip', '"a b"@x.test'],  // bentuk berkutip jarang dipakai dan bisa mengecoh pemeriksa
  ['local part berkutip berisi koma', '"a,b"@x.test'],  // koma di dalam kutip bisa dibaca sebagai dua penerima oleh pustaka lain
  ['domain literal IP', 'hr@[127.0.0.1]'],  // mengirim langsung ke alamat IP, bukan ke domain perusahaan
  ['IP biasa', 'hr@1.2.3.4'],  // angka IP tanpa kurung siku juga bukan domain
  ['tanpa titik di domain', 'hr@localhost'],  // nama mesin lokal bukan alamat perekrut
  ['TLD satu huruf', 'hr@x.t'],  // akhiran domain minimal dua huruf
  ['dua tanda @', 'hr@x@y.test'],  // tidak jelas bagian mana yang domain
  ['@@', 'hr@@x.test'],  // salah ketik tanda ganda
  ['tanpa local part', '@x.test'],  // tidak ada nama penerima
  ['tanpa domain', 'hr@'],  // tidak ada tujuan
  ['tanpa @', 'hr'],  // bukan alamat surel sama sekali
  ['skema mailto', 'mailto:hr@x.test'],  // tautan disalin mentah dari halaman web
  ['port', 'hr@x.test:25'],  // nomor port bukan bagian alamat surel
  ['kutip penutup', 'hr@x.test"'],  // sisa tanda kutip hasil salin tempel
  ['kutip tunggal di domain', "hr@x.test'"],  // tanda kutip tidak sah di nama domain
  ['titik di awal local part', '.hr@x.test'],  // nama tidak boleh dimulai titik
  ['titik di akhir local part', 'hr.@x.test'],  // nama tidak boleh diakhiri titik
  ['titik ganda di local part', 'h..r@x.test'],  // dua titik berurutan tidak sah
  ['titik ganda di domain', 'hr@x..test'],  // domain dengan bagian kosong
  ['titik di akhir domain', 'hr@x.test.'],  // titik sisa akhir kalimat
  ['label diawali tanda hubung', 'hr@-x.test'],  // aturan nama domain: tidak diawali tanda hubung
  ['label diakhiri tanda hubung', 'hr@x-.test'],  // dan tidak diakhiri tanda hubung
  ['spasi di depan', ' hr@x.test'],  // nilai harus sudah bersih; penjaga tidak memangkas sendiri
  ['spasi di belakang', 'hr@x.test '],  // sama, spasi di ujung belakang
  ['kosong', ''],  // lowongan tanpa alamat
  ['hanya spasi', '   '],  // terlihat kosong tetapi bukan string kosong
  ['@ lebar penuh U+FF20', 'hr\uff20x.test'],  // tanda @ tiruan dari aksara Asia yang mirip aslinya
  ['titik lebar penuh U+FF0E', 'hr@x\uff0etest'],  // titik tiruan yang bisa dinormalkan pustaka lain menjadi titik asli
  ['huruf non-ASCII di local part', 'hré@x.test'],  // huruf beraksen di nama
  ['huruf non-ASCII di domain', 'hr@exämple.com'],  // huruf mirip bisa dipakai membuat domain tiruan
  ['domain IDN tanpa punycode', 'hr@例え.jp'],  // domain beraksara asing harus sudah dalam bentuk punycode
]

// Fixture: batas panjang dilampaui, termasuk masukan raksasa.
export const LENGTH_VECTORS: Vector[] = [
  ['local part 65 karakter', `${'a'.repeat(65)}@x.test`],  // satu karakter melewati batas nama (64)
  ['label domain 64 karakter', `hr@${'b'.repeat(64)}.test`],  // satu karakter melewati batas tiap bagian domain (63)
  ['255 karakter (selain panjang, bentuknya sah)', `${ADDR_254}e`],  // hanya panjangnya yang salah, jadi batas total benar-benar teruji
  ['258 karakter (selain panjang, bentuknya sah)', `${ADDR_254.slice(0, -4)}xxxx.com`],  // beberapa karakter lewat, bagian akhirnya diganti
  ['sangat panjang', `${'a'.repeat(300)}@x.test`],  // masukan raksasa tidak boleh lolos atau membuat pemeriksa lambat
  ['sangat panjang di domain', `hr@${'b.'.repeat(200)}test`],  // ratusan bagian domain, menguji pola agar tidak macet
]

// Fixture: nilai yang bukan string, karena data JSON dari luar tidak terjamin tipenya.
export const TYPE_VECTORS: Vector[] = [
  ['bukan string: undefined', undefined],  // kolom tidak dikirim
  ['bukan string: null', null],  // kolom kosong dari database
  ['bukan string: angka', 42],  // tipe angka dari JSON
  ['bukan string: boolean', true],  // tipe benar atau salah
  ['bukan string: objek', { email: 'hr@x.test' }],  // alamat dibungkus objek tidak boleh dibongkar diam-diam
  ['bukan string: larik satu alamat', ['hr@x.test']],  // larik bisa berubah jadi string bila dipaksa, itu yang dicegah
  ['bukan string: larik dua alamat', ['a@x.test', 'b@y.test']],  // cara lain menyelipkan dua penerima
]

// Gabungan semua vektor tolak; tes backend dan worker mengulang daftar ini, jadi menambah vektor di sini harus disalin ke kedua repo.
export const REJECTED: Vector[] = [...BREAK_VECTORS, ...LIST_AND_SYNTAX_VECTORS, ...LENGTH_VECTORS, ...TYPE_VECTORS]
