/**
 * services/form-autofill.service.ts: pengisi formulir lama di sisi server: menjawab satu kolom formulir lamaran dari Pengaturan Otomasi pengguna, aturan kata kunci, atau AI.
 *
 * PERAN FILE
 * `FormAutofillService.fillField` menerima satu kolom formulir (tipe, label, pilihan) beserta konteks (lowongan, pengaturan, profil) dan mengembalikan nilai, tingkat keyakinan (`confidence`), sumber jawaban (`rule`, `ai`, `default`), serta apakah perlu ditinjau pengguna (`needsReview`).
 * Urutan kerjanya sengaja berjenjang dan jujur: (0) pertanyaan fakta pribadi (kewarganegaraan, izin kerja, sponsor visa, gender, usia, dst.) hanya boleh dijawab dari data yang pengguna simpan sendiri, TANPA memanggil AI dan tanpa tebakan; (1) aturan kata kunci pada label (nama, telepon, kota, gaji, dst.) dengan keyakinan tinggi;
 * (2) AI untuk pertanyaan lain; (3) jawaban bawaan kosong dengan `needsReview` true. Kolom yang datanya kosong dijawab kosong dengan keyakinan 0 supaya pengguna yang mengisi, bukan diisi karangan.
 * Berkas ini juga memuat `positiveSettingNumber`, pembaca angka pengaturan yang dipakai berkas lain.
 *
 * POSISI DI ALUR APPLIFY
 * - api/routes/ai.ts: POST /api/ai/fill-form memanggil `formAutofillService.fillField` per kolom dengan paralelisme terbatas.
 * - services/approval-answers.service.ts: `prepareApprovalAnswers` memakai jalur yang sama untuk menyiapkan kartu jawaban pada POST /api/approvals.
 * - services/settings-fact-precedence.ts memakai `positiveSettingNumber`.
 * - Memanggil: services/ai-pipeline.service.ts (`generateAnswer`), applicant-fallbacks.ts, country-question.ts, notice-period.ts, us-work-authorization.ts, option-match.ts, personal-fact-extras.ts.
 * - Jalur ekstensi browser memakai perencana lain (services/extension-planner.ts) yang berbagi beberapa aturan dengan berkas ini.
 *
 * ANALOGI LARAVEL
 * Mirip Service class yang memetakan field formulir ke atribut model `UserSetting` lewat aturan `if/else` (rule engine), dengan fallback ke layanan eksternal (AI) dan nilai bawaan, mengembalikan DTO berisi nilai dan status.
 *
 * DAFTAR ISI
 * - FormField, FormContext, FillResult: bentuk data.
 * - positiveSettingNumber, ASKS_VISA_NEED: pembantu.
 * - FormAutofillService.fillField: titik masuk berjenjang.
 * - matchByRules: aturan kata kunci.
 * - pickOption, visaAnswer, noticeAnswer: pemilih jawaban.
 * - fillPersonalFact, savedPersonalAnswer: fakta pribadi.
 * - parseAnswer, getDefaultAnswer: penyelesaian jawaban AI dan bawaan.
 * - formAutofillService: instans bersama.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa fakta pribadi tidak dijawab AI? Salah jawab visa, kewarganegaraan, atau usia merugikan pengguna dan bisa melanggar kebenaran data. Hanya nilai yang pengguna simpan sendiri yang dipakai; sisanya kosong dengan keyakinan 0 dan penanda `personalFact` agar kartu menanyakannya.
 * 2. Apa arti `confidence`? Angka 0 sampai 1: 0,99 untuk data yang jelas (nama, email), 0,85 sampai 0,95 untuk aturan lain, 0,75 untuk jawaban AI yang cocok dengan pilihan, 0 untuk "kosong, pengguna harus mengisi", 0,3 untuk bawaan.
 * 3. Kenapa pilihan dropdown tidak pernah diisi opsi pertama? Itu tebakan. `pickOption` hanya memilih opsi yang cocok ketat; tanpa kecocokan hasilnya kosong dan pengguna ditanya.
 * 4. Apa yang terjadi bila AI gagal? Galat ditelan (hanya pesan singkat dicatat), dan jalur turun ke jawaban bawaan yang perlu ditinjau.
 */
// `aiPipelineService` (ai-pipeline.service.ts): rantai model AI; di sini dipakai `generateAnswer` untuk pertanyaan yang tidak tertangani aturan.
import { aiPipelineService } from './ai-pipeline.service.js'  // layanan AI pusat (services/ai-pipeline.service.ts); dipakai `generateAnswer` untuk jawaban teks
// Dari applicant-fallbacks.ts: `isUnconfirmedVisaDefault` (apakah nilai "No" itu hanya bawaan kolom di database, bukan pilihan pengguna) dan `UNCONFIRMED_DEFAULT_CONFIDENCE` (keyakinan rendah untuk kasus itu).
import { UNCONFIRMED_DEFAULT_CONFIDENCE, isUnconfirmedVisaDefault } from './applicant-fallbacks.js'  // nilai bawaan "No" visa yang belum dikonfirmasi pengguna, dan batas keyakinannya
// `asksForResidenceCountryText` (country-question.ts): mengenali kolom lokasi yang sebenarnya meminta NEGARA domisili.
import { asksForResidenceCountryText } from './country-question.js'  // pengenal kolom lokasi yang sebenarnya meminta negara domisili
// Dari notice-period.ts: jawaban "Immediately", `noticePeriodAnswer` (jawaban masa pemberitahuan sesuai tipe kolom), `noticePeriodDays` (membaca hari dari pengaturan).
import { IMMEDIATE_NOTICE_ANSWER, noticePeriodAnswer, noticePeriodDays } from './notice-period.js'  // jawaban "Immediately", pembuat jawaban masa pemberitahuan, dan pembaca hari dari nilai pengaturan
// `citizenshipFormAnswer` (us-work-authorization.ts): jawaban kewarganegaraan atau izin kerja, hanya untuk lowongan di Amerika Serikat dan hanya dari nilai tersimpan.
import { citizenshipFormAnswer } from './us-work-authorization.js'  // jawaban kewarganegaraan atau izin kerja (hanya lowongan AS dan hanya bila pengguna mengisinya)
// `matchOptionStrict` (option-match.ts): mencocokkan teks dengan daftar pilihan secara ketat (persis, atau tepat satu pilihan yang berawalan teks itu pada batas kata); null bila tidak ada.
import { matchOptionStrict } from './option-match.js'  // cocokkan teks dengan daftar pilihan secara ketat
// `classifyPersonalFact` (personal-fact-extras.ts): menandai label sebagai fakta pribadi (dan kategorinya) atau null; tipe `PersonalFactVerdict` = hasilnya (kategori dan alasan).
import { classifyPersonalFact, type PersonalFactVerdict } from './personal-fact-extras.js'  // penanda fakta pribadi dan tipe hasilnya

/**
 * FormField: satu kolom formulir: `type` (text, textarea, select, radio, checkbox, file), `label` (teks pertanyaan), `options` (pilihan untuk select/radio), dan sifat lain (id, name, required, placeholder).
 */
export interface FormField {
  type: 'text' | 'textarea' | 'select' | 'radio' | 'checkbox' | 'file'  // jenis kolom formulir
  label: string  // teks pertanyaan
  id?: string  // atribut id elemen (opsional)
  name?: string  // atribut name elemen (opsional)
  options?: string[]  // pilihan jawaban (select, radio, checkbox)
  required?: boolean  // wajib diisi
  placeholder?: string  // teks petunjuk
}

/**
 * FormContext: konteks pengisian: judul lowongan, perusahaan, deskripsi, `userSettings` (baris Pengaturan Otomasi), `userProfile` (profil, skill, email, penghargaan, fakta klaim), dan `jobLocation` (hanya untuk pertanyaan kewarganegaraan).
 */
export interface FormContext {
  jobTitle: string  // judul lowongan
  company: string  // perusahaan
  jobDescription: string  // deskripsi lowongan
  userSettings: any  // baris Pengaturan Otomasi pengguna
  userProfile: any  // profil pengguna (email, skill, dst.)
  /**
   * Teks lokasi lowongan (`jobs.location`). Dipakai hanya untuk pertanyaan kewarganegaraan: `us_citizenship` dijawab
   * hanya untuk lowongan yang negaranya jelas Amerika Serikat. Kosong atau tidak jelas: pengguna ditanya.
   */
  jobLocation?: string | null  // lokasi lowongan (opsional)
}

/**
 * FillResult: hasil satu kolom: `value` (teks, daftar, atau boolean), `confidence` (0 sampai 1), `source` ('rule', 'ai', 'default'), `needsReview` (perlu ditinjau pengguna), dan `personalFact` (hanya untuk fakta pribadi tanpa data tersimpan).
 */
export interface FillResult {
  field: FormField  // kolom yang dijawab
  value: string | string[] | boolean  // nilai jawaban: teks, daftar, atau boolean
  confidence: number  // keyakinan 0 sampai 1
  source: 'rule' | 'ai' | 'default'  // asal jawaban: aturan, AI, atau bawaan
  needsReview: boolean  // perlu ditinjau pengguna
  /**
   * Ada hanya bila pertanyaannya fakta pribadi yang tidak punya data tersimpan pengguna: jawabannya kosong dan
   * pengguna yang harus menjawab ("Perlu dicek"). Model tidak dipanggil untuk pertanyaan ini.
   */
  personalFact?: { category: string; reason: string }  // penanda fakta pribadi yang tak punya data tersimpan
}

// positiveSettingNumber: mengubah nilai pengaturan menjadi angka positif atau null. null atau undefined = null; angka atau teks angka dipangkas; hasil sah hanya bila teks tidak kosong, terbatas (`Number.isFinite`), dan lebih besar dari 0. Nilai 0 atau negatif dianggap belum diisi karena UI lama menyimpan 0 untuk kolom yang dikosongkan.
/** Angka positif dari kolom numerik pengaturan. Kosong, null, NaN, 0, atau negatif = belum diisi (null). */
export function positiveSettingNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null  // null atau undefined: belum diisi
  const n = typeof value === 'number' ? value : Number(String(value).trim())  // ubah ke angka (teks dipangkas dulu)
  return String(value).trim() !== '' && Number.isFinite(n) && n > 0 ? n : null  // positif bila teks tidak kosong, angka terhingga, dan lebih dari 0; selain itu null
}

// Ekspor ulang: `noticePeriodDays` dan `IMMEDIATE_NOTICE_ANSWER` tetap bisa diimpor dari berkas ini walau aturannya sudah dipindah ke notice-period.ts.
// STATUS UAT-051: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/notice-period-zero.test.ts) | E2E BELUM
// STATUS UAT-053: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/notice-period-planner-uat053.test.ts) | E2E BELUM
// Aturan masa pemberitahuan (0 = Immediately, null = belum diisi) dipindah ke notice-period.ts supaya perencana ekstensi memakai aturan yang sama.
export { noticePeriodDays, IMMEDIATE_NOTICE_ANSWER }

// ASKS_VISA_NEED: regex pengenal pertanyaan "apakah KAMU MEMERLUKAN visa atau sponsor". Tiga bentuk: kata yang diawali "sponsor"; kata "need/require/memerlukan/butuh/perlu" dalam 40 karakter dari "visa" atau "work permit"; atau "visa" dalam 30 karakter dari "needed/required/diperlukan/dibutuhkan". `[^?]{0,40}` = paling banyak 40 karakter bukan tanda tanya.
/** Pertanyaan yang menanyakan apakah pelamar MEMERLUKAN visa atau sponsor (bukan apakah ia memegang visa). */
const ASKS_VISA_NEED =
  /\bsponsor|\b(?:need|needs|require|requires|required|memerlukan|butuh|perlu)\b[^?]{0,40}\b(?:visa|work permit)\b|\bvisa\b[^?]{0,30}\b(?:needed|required|diperlukan|dibutuhkan)\b/  // pola: kata "sponsor", atau kata kebutuhan (need, require, butuh...) dekat "visa" atau "work permit", atau "visa" dekat kata kebutuhan

/**
 * FormAutofillService: kelas pengisi formulir. Metode publik: `fillField`. Metode privat: `matchByRules`, `pickOption`, `visaAnswer`, `noticeAnswer`, `fillPersonalFact`, `savedPersonalAnswer`, `parseAnswer`, `getDefaultAnswer`.
 */
export class FormAutofillService {
  // fillField: menjawab satu kolom formulir.
  //
  // Parameter: `field` (FormField), `context` (FormContext). Nilai kembali: `Promise<FillResult>`; tidak melempar galat (galat AI ditelan).
  // Langkah kerja:
  // 0. Fakta pribadi (`classifyPersonalFact`): bila ya, dijawab `fillPersonalFact` tanpa AI.
  // 1. Aturan kata kunci (`matchByRules`): bila ada hasil, kembalikan sumber 'rule' dengan `needsReview` false. Keyakinan 0 dengan nilai kosong berarti "datanya belum ada".
  // 2. Bila `use_ai` pengaturan bukan false: panggil AI (`generateAnswer`) dengan nama, pengalaman, skill, ringkasan, dan (bila ada) penghargaan, fakta klaim, serta baris pendidikan. Hasilnya dicocokkan ke pilihan (`parseAnswer`); cocok = keyakinan 0,75 dan `needsReview` mengikuti pengaturan `pause_at_failed_question` (bawaan true); tidak cocok = kosong, keyakinan 0, wajib ditinjau.
  // 3. Bawaan: kosong (atau daftar/null menurut tipe), keyakinan 0 untuk select atau radio kosong dan 0,3 untuk lainnya, wajib ditinjau.
  // Efek samping: memanggil AI (berbayar) pada langkah 2.
  /**
   * Fill a single form field based on type and label
   */
  async fillField(field: FormField, context: FormContext): Promise<FillResult> {
    const { label, type, options } = field  // ambil jenis, label, dan pilihan kolom (destructuring)
    const labelLower = label.toLowerCase()  // label huruf kecil untuk pencocokan kata kunci
    const settings = context.userSettings  // baris Pengaturan Otomasi

    // 0. Fakta pribadi (kewarganegaraan, izin kerja, sponsor visa, kerabat pejabat, riwayat bekerja, sumber lowongan,
    // kesanggupan, riwayat hukum, demografi, usia, NIK ...): hanya data yang pengguna simpan sendiri untuk pertanyaan yang
    // sama yang boleh dipakai. Model tidak dipanggil, dan tidak ada jawaban cadangan.
    // Pertanyaan fakta pribadi diputus di awal: bila `classifyPersonalFact` mengenalinya, jalur ini langsung selesai tanpa aturan dan tanpa AI.
    const personal = classifyPersonalFact(label, options)  // klasifikasikan label: fakta pribadi atau bukan
    if (personal) return this.fillPersonalFact(field, personal, context)  // fakta pribadi: dijawab dari data tersimpan pengguna, tidak oleh AI

    // Hasil aturan `null` berarti tidak ada aturan yang cocok; hasil bukan null (termasuk nilai kosong) dikembalikan apa adanya sebagai jawaban sumber 'rule'.
    // 1. Try rule-based matching first (high confidence, no review needed)
    const ruleValue = this.matchByRules(labelLower, type, options, settings, context)  // coba aturan kata kunci dulu
    if (ruleValue !== null) {  // ada aturan yang cocok
      return {  // kembalikan hasil aturan dengan keyakinan dari aturan
        field,  // kolom yang dijawab
        value: ruleValue.value,  // nilai dari aturan
        confidence: ruleValue.confidence,  // keyakinan dari aturan
        source: 'rule',  // asal: aturan
        needsReview: false,  // aturan tidak perlu ditinjau
      }
    }

    // 2. For known question patterns, use AI
    // Pengguna boleh mematikan AI lewat pengaturan `use_ai`; hanya nilai false yang mematikannya (tidak ada nilai = aktif).
    if (settings.use_ai !== false) {  // pakai AI hanya bila pengguna tidak mematikannya
      try {  // galat AI ditangkap di `catch`
        const aiAnswer = await aiPipelineService.generateAnswer({  // minta jawaban ke `generateAnswer` (rantai model + penjaga)
          question: label,  // teks pertanyaan
          questionType: type,  // jenis isian
          options,  // pilihan jawaban
          jobDescription: context.jobDescription,  // deskripsi lowongan
          userProfile: {  // profil singkat untuk prompt:
            name: `${settings.first_name} ${settings.last_name}`,  // nama lengkap dari pengaturan
            experience: settings.years_of_experience,  // lama pengalaman dari pengaturan
            skills: context.userProfile?.skills || [],  // daftar skill dari profil
            summary: settings.linkedin_summary || '',  // ringkasan LinkedIn dari pengaturan
            // Spread bersyarat: `...(kondisi ? { k: v } : {})` menambahkan properti hanya bila kondisinya benar (spread dari objek kosong tidak menambah apa pun).
            // Daftar penghargaan hanya dibawa bila ada; generateAnswer memakainya untuk pertanyaan teks panjang saja.
            ...(Array.isArray(context.userProfile?.achievements) && context.userProfile.achievements.length > 0
              ? { achievements: context.userProfile.achievements }  // bawa baris penghargaan hanya bila ada
              : {}),  // selain itu tidak ada properti
            // REQ-071 G1: fakta penjaga klaim dan baris pendidikan ikut ke generateAnswer (tidak masuk JSON Candidate Info).
            ...(context.userProfile?.claimFacts ? { claimFacts: context.userProfile.claimFacts } : {}),
            ...(Array.isArray(context.userProfile?.educationLines) && context.userProfile.educationLines.length > 0  // bawa baris pendidikan hanya bila ada
              ? { educationLines: context.userProfile.educationLines }  // baris pendidikan
              : {}),  // selain itu tidak ada properti
          },  // akhir profil singkat
        })  // akhir pemanggilan `generateAnswer`

        // `parseAnswer` mengubah jawaban teks AI ke bentuk kolom (daftar untuk checkbox, pilihan yang cocok untuk select/radio, atau teks) dan menandai apakah cocok dengan pilihan.
        const parsed = this.parseAnswer(aiAnswer, type, options)  // ubah teks jawaban AI ke bentuk kolom (pilihan cocok, daftar, atau teks)
        return {  // kembalikan hasil AI
          field,  // kolom
          value: parsed.value,  // nilai hasil parse
          // Jawaban AI yang tidak punya pilihan padanan dikosongkan dengan keyakinan 0 dan wajib dicek (pengguna ditanya).
          confidence: parsed.matched ? 0.75 : 0,  // keyakinan 0,75 bila cocok pilihan; 0 bila tidak
          source: 'ai',  // asal: AI
          needsReview: parsed.matched ? (settings.pause_at_failed_question ?? true) : true,  // tinjau bila tidak cocok; bila cocok mengikuti pengaturan `pause_at_failed_question` (bawaan true)
        }
      // Galat AI ditelan: hanya pesan singkat (dipotong 120 karakter) yang dicatat di log server, bukan objek galat mentah, supaya data tidak bocor ke log. Eksekusi lanjut ke jawaban bawaan.
      } catch (error) {
        console.error('AI answer generation failed:', String((error as any)?.message ?? error).slice(0, 120))  // log galat singkat (maksimal 120 karakter)
      }  // lanjut ke jawaban bawaan
    }

    // Jawaban bawaan: tidak pernah menebak. Select atau radio kosong mendapat keyakinan 0 (pengguna ditanya).
    // 3. Fallback to default/generic answers
    const defaultValue = this.getDefaultAnswer(type)  // jawaban bawaan menurut jenis kolom
    return {  // kembalikan jawaban bawaan
      field,  // kolom
      value: defaultValue,  // nilai bawaan
      confidence: (type === 'select' || type === 'radio') && defaultValue === '' ? 0 : 0.3,  // keyakinan 0 untuk select atau radio kosong; selain itu 0,3
      source: 'default',  // asal: bawaan
      needsReview: true,  // selalu perlu ditinjau
    }
  }

  // matchByRules: mencocokkan label dengan aturan kata kunci.
  //
  // Parameter: `label` (huruf kecil), `type`, `options`, `settings`, `context`. Nilai kembali: `{ value, confidence }` atau null bila tidak ada aturan yang cocok.
  // Aturan dievaluasi BERURUTAN dan yang pertama cocok menang. `label.includes('x')` = label memuat teks x di posisi mana pun (kecocokan substring, tidak peka batas kata), sehingga urutan dan kelonggaran pola penting. Contohnya, 'state' cocok juga dengan kata yang memuatnya seperti "statement", dan 'address' cocok dengan "Confirm email address"
  // (aturan email di atas melewatkannya karena memuat 'confirm').
  // Data kosong tidak diisi karangan: nilai kosong dengan keyakinan 0 (kota, negara, tahun pengalaman, gaji).
  /**
   * Match field label against known patterns
   */
  private matchByRules(
    label: string,  // label huruf kecil
    type: string,  // jenis isian
    options: string[] | undefined,  // pilihan jawaban
    settings: any,  // baris Pengaturan Otomasi
    context: FormContext  // konteks lowongan dan profil
  ): { value: any; confidence: number } | null {  // hasil: nilai dan keyakinan, atau null bila tak ada aturan cocok
    // Personal info
    // Kelompok data pribadi: nama depan, belakang, lengkap, telepon, email dari pengaturan atau profil, dengan keyakinan 0,99. `||` mengganti nilai kosong dengan string kosong.
    if (label.includes('first name') || label.includes('given name')) {  // nama depan
      return { value: settings.first_name || '', confidence: 0.99 }  // nama depan dari pengaturan
    }
    if (label.includes('last name') || label.includes('family name') || label.includes('surname')) {  // nama belakang
      return { value: settings.last_name || '', confidence: 0.99 }  // nama belakang dari pengaturan
    }
    if (label.includes('full name') || label.includes('legal name')) {  // nama lengkap
      return { value: `${settings.first_name} ${settings.last_name}`.trim(), confidence: 0.99 }  // gabungan nama depan dan belakang
    }
    if (label.includes('phone') || label.includes('mobile') || label.includes('contact number')) {  // nomor telepon
      return { value: settings.phone_number || '', confidence: 0.99 }  // telepon dari pengaturan
    }
    if (label.includes('email') && !label.includes('confirm')) {  // email (bukan kolom konfirmasi)
      return { value: context.userProfile?.email || '', confidence: 0.99 }  // email dari profil
    }

    // Kelompok lokasi. Urutan: kolom lokasi yang meminta negara dijawab negara; kota; kota atau lokasi umum; provinsi/negara bagian; kode pos; negara; jalan atau alamat. Kota dan negara kosong diberi keyakinan 0 (tidak dikarang dari lokasi lowongan).
    // Location
    // STATUS UAT-052: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/form-autofill-country-location-uat052.test.ts) | E2E BELUM
    // Kolom lokasi yang pertanyaannya meminta negara ("Location (country you currently reside in)") dijawab negara, bukan kota.
    if (
      asksForResidenceCountryText({  // kolom lokasi yang meminta negara domisili?
        label,  // label
        asked: label,  // pertanyaan
        locationLabel: /\b(?:location|lokasi|domisili)\b/.test(label),  // label lokasi (location, lokasi, domisili)
      })
    ) {
      return { value: settings.country || '', confidence: settings.country ? 0.95 : 0 }  // jawab negara dari pengaturan; keyakinan 0 bila kosong
    }
    if (label.includes('city') && !label.includes('current')) {  // kota (bukan "current city")
      return { value: settings.current_city || '', confidence: settings.current_city ? 0.85 : 0 }  // kota dari pengaturan; keyakinan 0 bila kosong
    }
    if (label.includes('current city') || label.includes('location')) {  // kota saat ini atau lokasi umum
      // Dulu kota diambil dari kata terakhir judul lowongan bila data kosong; itu mengarang jawaban.
      return { value: settings.current_city || '', confidence: settings.current_city ? 0.85 : 0 }  // kota dari pengaturan; keyakinan 0 bila kosong
    }
    if (label.includes('state') || label.includes('province')) {  // provinsi atau negara bagian
      return { value: settings.state || '', confidence: 0.95 }  // dari pengaturan, keyakinan 0,95
    }
    if (label.includes('zip') || label.includes('postal')) {  // kode pos
      return { value: settings.zipcode || '', confidence: 0.95 }  // dari pengaturan
    }
    if (label.includes('country')) {  // negara
      return { value: settings.country || '', confidence: 0.95 }  // dari pengaturan
    }
    if (label.includes('street') || label.includes('address')) {  // jalan atau alamat
      return { value: settings.street || '', confidence: 0.9 }  // dari pengaturan, keyakinan 0,9
    }

    // Kelompok pengalaman: tahun pengalaman dari `years_of_experience`; kosong = '' dengan keyakinan 0 (bukan "0 tahun").
    // Experience. Kolom kosong bukan "0 tahun": jawaban 0 dengan keyakinan 0,95 menyesatkan (uji klik produksi
    // 20 November 2026), jadi tanpa data nilainya kosong dengan keyakinan 0, sama seperti kota.
    if (label.includes('experience') && (label.includes('year') || label.includes('how many'))) {
      const years = String(settings.years_of_experience ?? '').trim()  // tahun pengalaman (teks, dipangkas); kosong bila tak ada
      return { value: years, confidence: years ? 0.95 : 0 }  // keyakinan 0,95 hanya bila terisi; kosong berarti keyakinan 0
    }
    if (label.includes('current experience') || label.includes('total experience')) {  // pengalaman saat ini atau total
      const years = String(settings.years_of_experience ?? '').trim()  // tahun pengalaman dari pengaturan
      return { value: years, confidence: years ? 0.95 : 0 }  // keyakinan 0,95 bila terisi
    }

    // Kelompok gaji: label memuat salary, compensation, ctc, atau pay. Nilai diambil dari `current_ctc` bila label menyebut "current" atau "present", selain itu `desired_salary`, lewat `positiveSettingNumber` (0 atau kosong = tidak diisi).
    // Salary. Kolom kosong, 0, atau tidak terbaca bukan gaji: jawaban "0" menyesatkan (UI lama menyimpan 0 untuk kolom
    // yang dikosongkan), jadi nilainya kosong dengan keyakinan 0 dan pengguna yang mengisi, sama seperti kota.
    if (label.includes('salary') || label.includes('compensation') || label.includes('ctc') || label.includes('pay')) {  // label menyebut gaji, kompensasi, CTC, atau pay
      const amount = positiveSettingNumber(  // ambil angka positif dari pengaturan
        label.includes('current') || label.includes('present') ? settings.current_ctc : settings.desired_salary  // "current" atau "present": CTC saat ini; selain itu gaji yang diinginkan
      )
      return amount === null ? { value: '', confidence: 0 } : { value: String(amount), confidence: 0.9 }  // kosong: nilai kosong keyakinan 0; terisi: angka dengan keyakinan 0,9
    }

    // Masa pemberitahuan dan ketersediaan: diserahkan ke `noticeAnswer` (notice-period.ts); hanya nilai tersimpan yang dipakai.
    // Notice period. Hanya nilai tersimpan yang dipakai; 30 hari bukan jawaban bawaan yang boleh diada-adakan.
    if (label.includes('notice') || label.includes('availability')) {  // masa pemberitahuan atau ketersediaan
      return this.noticeAnswer(label, settings, { type, options })  // diserahkan ke `noticeAnswer` (hanya nilai tersimpan)
    }

    // Kelompok tautan, surat lamaran, ringkasan, tanda tangan, pemberi kerja terakhir, dan skala keyakinan 1 sampai 10: masing-masing dari satu kolom pengaturan dengan keyakinan 0,8 sampai 0,99. Tidak ada kecocokan di semua aturan: `null`, dan pemanggil turun ke AI.
    // LinkedIn / Website
    if (label.includes('linkedin')) {  // tautan LinkedIn
      return { value: settings.linkedin_url || '', confidence: 0.95 }  // dari pengaturan, keyakinan 0,95
    }
    if (label.includes('website') || label.includes('portfolio') || label.includes('github')) {  // website, portofolio, atau GitHub
      return { value: settings.website || '', confidence: 0.9 }  // dari pengaturan, keyakinan 0,9
    }

    // Cover letter
    if (label.includes('cover letter')) {  // surat lamaran
      return { value: settings.cover_letter || '', confidence: 0.85 }  // dari pengaturan
    }

    // Summary
    if (label.includes('summary') || label.includes('about yourself')) {  // ringkasan diri
      return { value: settings.linkedin_summary || '', confidence: 0.85 }  // ringkasan LinkedIn dari pengaturan
    }

    // Signature
    if (label.includes('signature')) {  // tanda tangan
      return { value: `${settings.first_name} ${settings.last_name}`.trim(), confidence: 0.99 }  // nama lengkap
    }

    // Recent employer
    if (label.includes('current employer') || label.includes('most recent')) {  // pemberi kerja terakhir
      return { value: settings.recent_employer || '', confidence: 0.9 }  // dari pengaturan
    }

    // Confidence level
    if (label.includes('scale') && label.includes('1-10')) {  // skala keyakinan 1-10
      return { value: settings.confidence_level || '7', confidence: 0.8 }  // dari pengaturan, bawaan '7'
    }

    return null  // tidak ada aturan yang cocok: null (lanjut ke AI)
  }

  // pickOption: memilih opsi untuk `value` tanpa menebak. Tanpa daftar pilihan (teks bebas) nilainya dipakai apa adanya (`matched: true`). Dengan daftar pilihan: `matchOptionStrict` mencari opsi yang persis sama atau tepat satu opsi yang berawalan nilai pada batas kata; tidak ada = `{ value: '', matched: false }`.
  /**
   * Pilih opsi untuk `value` tanpa menebak (option-match.ts). Tanpa daftar pilihan (teks bebas) nilainya dipakai apa
   * adanya. Dengan daftar pilihan: hanya opsi yang persis sama atau tepat satu opsi berawalan nilai pada batas kata;
   * selain itu kosong (`matched: false`) supaya pemanggil memberi keyakinan 0 dan pengguna ditanya. Tidak ada
   * cadangan "opsi pertama".
   */
  private pickOption(options: string[] | undefined, value: string): { value: string; matched: boolean } {
    if (!options || options.length === 0) return { value, matched: true }  // tanpa daftar pilihan (teks bebas): pakai nilai apa adanya
    const hit = matchOptionStrict(value, options)  // cocokkan ketat dengan daftar pilihan
    return hit === null ? { value: '', matched: false } : { value: hit, matched: true }  // tidak cocok: kosong dan tidak cocok; cocok: pilihan yang cocok
  }

  // visaAnswer: jawaban "butuh sponsor visa" dari kolom pengaturan `require_visa`. Kolom kosong = '' dengan keyakinan 0. Nilai terisi dicocokkan ke pilihan; tidak cocok = keyakinan 0; "No" yang hanya bawaan database (`isUnconfirmedVisaDefault`) mendapat keyakinan rendah `UNCONFIRMED_DEFAULT_CONFIDENCE`; selain itu 0,95.
  /**
   * Jawaban "butuh sponsor visa" dari `require_visa`. Kolom kosong bukan "No": jawaban yang diada-adakan dengan keyakinan
   * 0,95 menyesatkan (temuan 15 uji klik produksi 20 November 2026), jadi tanpa data nilainya kosong dengan keyakinan 0.
   * "No" persis adalah nilai bawaan kolom di database, bukan pilihan pengguna: dijawab, tetapi tidak dengan yakin.
   */
  private visaAnswer(options: string[] | undefined, settings: any): { value: string; confidence: number } {
    const visa = String(settings.require_visa ?? '').trim()  // nilai `require_visa` dari pengaturan (teks dipangkas)
    if (!visa) return { value: '', confidence: 0 }  // kolom kosong: jawaban kosong keyakinan 0
    const picked = this.pickOption(options, visa)  // cocokkan dengan pilihan
    return {
      value: picked.value,  // nilai terpilih
      confidence: !picked.matched ? 0 : isUnconfirmedVisaDefault(visa) ? UNCONFIRMED_DEFAULT_CONFIDENCE : 0.95,  // keyakinan 0 bila tak cocok pilihan; batas khusus bila "No" bawaan belum dikonfirmasi; selain itu 0,95
    }
  }

  // noticeAnswer: pembungkus tipis atas `noticePeriodAnswer` (notice-period.ts) supaya perencana ekstensi dan berkas ini memakai aturan yang sama. Nilai 0 tersimpan berarti "bisa mulai langsung" (dijawab "Immediately" atau "0" menurut tipe kolom).
  /**
   * Masa pemberitahuan dari `notice_period` (hari). Satuan yang menghasilkan 0 (mis. 14 hari dalam bulan) dibiarkan kosong untuk pengguna.
   * STATUS UAT-051: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/notice-period-zero.test.ts) | E2E BELUM
   * Nilai 0 yang tersimpan berarti bisa mulai langsung: teks bebas dijawab "Immediately", pertanyaan berangka atau bersatuan
   * (label menyebut hari, minggu, atau bulan, atau kolom bertipe angka) dijawab "0", dan select atau radio memilih opsi
   * yang padan dengan "Immediately" (tanpa padanan: kosong, pengguna ditanya). Null atau kosong tetap belum diisi.
   */
  private noticeAnswer(
    label: string,  // label huruf kecil
    settings: any,  // baris pengaturan
    field: { type?: string; options?: string[] } = {}  // definisi kolom (jenis dan pilihan)
  ): { value: string; confidence: number } {
    return noticePeriodAnswer(label, settings.notice_period, field)  // serahkan ke aturan masa pemberitahuan bersama
  }

  // fillPersonalFact: menjawab pertanyaan fakta pribadi. Memanggil `savedPersonalAnswer`; bila ada nilai tersimpan dengan keyakinan lebih dari 0, kembalikan sebagai sumber 'rule' tanpa tinjauan. Bila tidak, kembalikan jawaban bawaan kosong, keyakinan 0, `needsReview` true, dan `personalFact` (kategori dan alasan) agar kartu menanyakannya kepada pengguna.
  /**
   * Pertanyaan fakta pribadi. Hanya nilai yang pengguna simpan sendiri untuk pertanyaan yang sama yang dipakai
   * (Pengaturan Otomasi: sponsor visa, kewarganegaraan Amerika Serikat, masa pemberitahuan, gender, ras, disabilitas,
   * veteran). Tanpa data itu jawabannya kosong, keyakinan 0, dan wajib dicek: tidak ada panggilan model, tidak ada
   * "Decline", tidak ada opsi pertama, tidak ada tebakan dari lokasi.
   */
  private fillPersonalFact(field: FormField, personal: PersonalFactVerdict, context: FormContext): FillResult {
    const saved = this.savedPersonalAnswer(personal, field.label.toLowerCase(), field.options, context, field.type)  // cari nilai tersimpan untuk kategori fakta pribadi ini
    if (saved && saved.value !== '' && saved.confidence > 0) {  // ada nilai tak kosong dengan keyakinan positif
      return { field, value: saved.value, confidence: saved.confidence, source: 'rule', needsReview: false }  // pakai sebagai jawaban aturan, tak perlu tinjau
    }
    return {  // tidak ada data tersimpan: jawaban kosong
      field,  // kolom
      value: this.getDefaultAnswer(field.type),  // nilai bawaan menurut jenis kolom
      confidence: 0,  // keyakinan 0
      source: 'default',  // asal: bawaan
      needsReview: true,  // perlu ditinjau
      personalFact: { category: personal.category, reason: personal.reason },  // tandai fakta pribadi supaya pengguna ditanya
    }
  }

  // savedPersonalAnswer: mencari nilai tersimpan untuk sebuah kategori fakta pribadi. Nilai kembali: `{ value, confidence }` atau null bila tidak ada data tersimpan untuk pertanyaan itu.
  // Per kategori: `citizenship` dan `work_authorization` (kewarganegaraan hanya untuk lowongan di Amerika Serikat lewat `citizenshipFormAnswer`; pertanyaan "butuh visa" lewat `visaAnswer`; "country of citizenship" tidak punya data tersimpan);
  // `sponsorship` lewat `visaAnswer`; `internship_availability` hanya untuk "notice period"; `demographics` (gender, ras atau etnis, disabilitas, veteran) dari kolom pengaturan masing-masing dengan keyakinan 0,9 bila cocok dengan pilihan; kategori lain null.
  private savedPersonalAnswer(
    personal: PersonalFactVerdict,  // penanda fakta pribadi
    label: string,  // label huruf kecil
    options: string[] | undefined,  // pilihan jawaban
    context: FormContext,  // konteks pengisian
    type?: string  // jenis kolom
  ): { value: string; confidence: number } | null {
    const settings = context.userSettings ?? {}  // baris pengaturan (objek kosong bila tak ada)
    // `switch` memilih cabang menurut `personal.category`. Cabang `case` yang dijejerkan tanpa `break` di antaranya berbagi kode yang sama.
    switch (personal.category) {
      case 'citizenship':  // kewarganegaraan
      case 'work_authorization': {  // atau izin kerja
        // `us_citizenship` hanya untuk lowongan di Amerika Serikat dan hanya nilai persis (us-work-authorization.ts, aturan
        // bersama dengan planner ekstensi). "Country of citizenship" dan "Nationality" tidak punya data tersimpan: ditanyakan.
        // Regex `eligible to work` atau `authorized/authorised to work` (`[sz]` menerima ejaan Inggris dan Amerika): pertanyaan "apakah kamu berhak bekerja di sini".
        const asksEligible = /eligible to work|authori[sz]ed to work/.test(label)  // pertanyaan "eligible to work" atau "authorized to work" (`[sz]` menerima ejaan Inggris dan Amerika)
        if (asksEligible || (label.includes('citizenship') && !label.includes('country'))) {  // kolom eligible, atau "citizenship" yang bukan "country of citizenship"
          return citizenshipFormAnswer({  // jawab dari pengaturan `us_citizenship` (hanya lowongan AS dan nilai persis)
            usCitizenship: settings.us_citizenship,  // nilai kewarganegaraan tersimpan
            jobLocation: context.jobLocation,  // lokasi lowongan
            options,  // pilihan jawaban
            eligibleToWork: asksEligible,  // apakah pertanyaan "eligible to work"
          })
        }
        // "Do you need a visa to work ...?" sama dengan kolom `require_visa`; "Do you hold a valid visa?" tidak.
        return ASKS_VISA_NEED.test(label) ? this.visaAnswer(options, settings) : null
      }  // akhir kasus kewarganegaraan
      case 'sponsorship':  // sponsor visa
        return this.visaAnswer(options, settings)  // jawab dari kolom `require_visa`
      case 'internship_availability':  // ketersediaan magang
        // Hanya "notice period" yang punya kolom sendiri. Durasi magang, tanggal mulai, dan relokasi dijawab pengguna.
        return /notice period|masa pemberitahuan/.test(label) ? this.noticeAnswer(label, settings, { type, options }) : null
      // Operator ternary bersarang memilih kolom pengaturan menurut kata dalam label: gender atau sex ke `gender`; race, ethnicity, atau "suku" ke `ethnicity`; disab, handicap, atau difabel ke `disability_status`; veteran ke `veteran_status`; selain itu null.
      case 'demographics': {
        const saved = /\b(?:gender|sex)\b|jenis kelamin/.test(label)  // pilih kolom pengaturan menurut kata di label:
          ? settings.gender  // jenis kelamin
          : /\b(?:race|ethnicity|ethnic)\b|\bsuku\b/.test(label)  // ras atau etnis
            ? settings.ethnicity  // suku/etnis
            : /disab|handicap|difabel/.test(label)  // disabilitas
              ? settings.disability_status  // status disabilitas
              : /\bveteran\b/.test(label)  // veteran
                ? settings.veteran_status  // status veteran
                : null  // selain itu tak ada data
        const value = String(saved ?? '').trim()  // nilai (teks dipangkas)
        if (!value) return null  // kosong: tak ada data
        const picked = this.pickOption(options, value)  // cocokkan dengan pilihan
        return { value: picked.value, confidence: picked.matched ? 0.9 : 0 }  // keyakinan 0,9 bila cocok pilihan; 0 bila tidak
      }
      default:  // kategori lain
        return null  // tak ada data tersimpan
    }
  }

  // parseAnswer: mengubah jawaban teks AI sesuai tipe kolom. Checkbox: dipecah di koma menjadi daftar (item kosong dibuang), selalu cocok. Radio atau select: dicocokkan ke pilihan lewat `pickOption`. Tipe lain: teks yang dipangkas.
  private parseAnswer(answer: string, type: string, options: string[] | undefined): { value: any; matched: boolean } {
    if (type === 'checkbox') {  // checkbox
      return { value: answer.split(',').map((s) => s.trim()).filter(Boolean), matched: true }  // pecah per koma jadi daftar, buang kosong; selalu cocok
    }
    if (type === 'radio' || type === 'select') {  // radio atau select
      return this.pickOption(options, answer.trim())  // pilih opsi yang cocok dengan daftar pilihan
    }
    return { value: answer.trim(), matched: true }  // teks biasa: dipangkas, dianggap cocok
  }

  // getDefaultAnswer: bawaan menurut tipe: checkbox = daftar kosong, file = null, lainnya = string kosong.
  /** Jawaban bawaan terakhir. Radio/select tidak pernah diisi dengan opsi pertama: kosong, pengguna ditanya. */
  private getDefaultAnswer(type: string): any {
    switch (type) {  // jenis kolom
      case 'checkbox':  // checkbox
        return []  // daftar kosong
      case 'file':  // file
        return null  // null (tak ada berkas)
      default:  // lainnya
        return ''  // teks kosong (tidak pernah menebak pilihan pertama)
    }
  }
}

// Instans bersama (singleton) yang dipakai rute dan layanan lain.
export const formAutofillService = new FormAutofillService()
