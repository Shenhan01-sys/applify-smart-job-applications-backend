// FILE TES: tests/answer-match.test.ts. Menguji pencocokan jawaban tersimpan dengan pertanyaan formulir: services/answer-match.ts (findFlexibleSavedAnswer, isZeroSalaryAnswer, savedAnswerMayFillPersonalField)
// dan pemakaiannya oleh ExtensionPlanner (services/extension-planner.ts, planForm) yang menyusun rencana isi formulir untuk ekstensi. Jenis: tes unit dan integrasi tanpa jaringan; DB palsu dari extension-test-db.ts, model AI diganti tiruan.
// Cara menjalankan: `npx tsx --test tests/answer-match.test.ts`. Konsep: bank jawaban = tabel user_form_answers (pertanyaan dan jawaban yang pernah diisi pengguna); pencocokan fleksibel harus mengenali sinonim tetapi tidak menukar pertanyaan berlawanan.
// Padanan Laravel: feature test pada service class dengan factory UserFormAnswer dan LLM di-mock.
// Pustaka uji bawaan Node; tiap test() = satu skenario (Perbandingan Laravel, Applify tidak memakai PHP: mirip satu method test di PHPUnit).
import test from 'node:test'  // test: pendaftar kasus uji (impor default dari node:test)
import assert from 'node:assert/strict'  // assert strict
import { findFlexibleSavedAnswer, isZeroSalaryAnswer, savedAnswerMayFillPersonalField } from '../services/answer-match.js'  // fungsi pencocok jawaban tersimpan yang diuji
import { ExtensionPlanner } from '../services/extension-planner.js'  // perencana isi formulir untuk ekstensi
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // pembuat DB palsu dan id pengguna uji

// Kasus: findFlexibleSavedAnswer cocok sinonim dan kata inti, tanpa menukar pertanyaan berlawanan (expected vs current, university vs high school).
// Menjamin: jawaban lama pelamar dikenali walau pertanyaannya ditulis lain, tetapi tidak dipakai untuk pertanyaan yang maknanya berbeda.
// Kenapa penting: salah cocok berarti perekrut menerima gaji, sekolah, atau tanggal yang keliru atas nama pelamar.
// Input: bank berisi umur, tempat lahir, gaji sekarang, dan nama SMA, lalu pertanyaan bersinonim dan pertanyaan berlawanan.
// Harapan: sinonim mendapat jawaban; gaji harapan, universitas, dan tanggal berakhir tidak mendapat apa pun.
test('findFlexibleSavedAnswer: cocok sinonim dan kata inti tanpa menukar pertanyaan berlawanan', () => {
  // Fixture: jawaban tersimpan seperti baris di tabel jawaban pengguna.
  const bank = [  // bank jawaban uji
    { key: 'umur', label: 'Umur', answer: '21' }, // jawaban umur, dicari lewat sinonim "usia"
    { key: 'birth place', label: 'Birth Place', answer: 'Yogyakarta' }, // labelnya Inggris, pertanyaannya nanti Indonesia
    { key: 'current salary', label: 'Current monthly salary', answer: '5000000' }, // gaji sekarang, umpan untuk pertanyaan gaji harapan
    { key: 'high school name', label: 'High school name', answer: 'De Britto College' }, // SMA, umpan untuk pertanyaan universitas
  ]
  // Pertanyaan umur dengan kata lain tetap terisi, pelamar tidak ditanya dua kali.
  assert.equal(findFlexibleSavedAnswer('Berapa usia Anda saat ini?', bank)?.answer, '21')  // 'usia' cocok 'umur'
  // Pertanyaan berbahasa Indonesia bisa memakai jawaban yang labelnya berbahasa Inggris.
  assert.equal(findFlexibleSavedAnswer('Tempat lahir', bank)?.answer, 'Yogyakarta')  // 'tempat lahir' cocok 'birth place'
  // Makna berlawanan tidak boleh cocok
  // Gaji sekarang tidak pernah dikirim sebagai gaji yang diharapkan.
  assert.equal(findFlexibleSavedAnswer('Expected monthly salary', bank), undefined)  // expected salary tidak boleh memakai jawaban current salary
  // Nama SMA tidak dikirim sebagai nama universitas.
  assert.equal(findFlexibleSavedAnswer('University name', bank), undefined)  // university tidak boleh memakai jawaban high school
  // Tanggal mulai kerja tidak dipakai sebagai tanggal berakhir.
  assert.equal(findFlexibleSavedAnswer('Tanggal berakhir', [{ key: 'tanggal mulai', label: 'Tanggal mulai', answer: '2024' }]), undefined)  // tanggal berakhir tidak boleh memakai tanggal mulai
})

// Kasus: ExtensionPlanner mencocokkan jawaban tersimpan secara fleksibel, dan token saved_answer_N untuk fakta pribadi dari AI tidak dibuang.
// Menjamin: perencana memakai jawaban tersimpan, baik lewat pencocokan sendiri maupun lewat token yang dipilih AI.
// Kenapa penting: kalau token jawaban pribadi dari AI dibuang, kolom yang jawabannya sudah ada kembali ditanyakan ke pelamar.
// Input: formulir dua kolom (usia dan status warga negara) dengan dua jawaban tersimpan.
// Harapan: keduanya terisi, dengan sumber yang tercatat benar, tanpa pertanyaan tertunda.
test('ExtensionPlanner: jawaban tersimpan dicocokkan fleksibel & AI token saved_answer_N untuk fakta pribadi tidak dibuang', async () => {
  // Mock: database di memori sebagai pengganti Supabase, berisi lowongan, profil, dan jawaban tersimpan.
  const store = makeExtensionTestDb({  // DB palsu: lowongan, profil, dua jawaban tersimpan
    jobs: [{ id: 'job-1', title: 'Software Engineer', company: 'Acme', description: '', location: 'Jakarta' }], // lowongan yang dilamar
    profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', location: 'Jakarta, Indonesia' }], // profil pelamar uji
    user_form_answers: [
      { user_id: USER_ID, question_key: 'umur', question_label: 'Umur', answer: '21' }, // pasangan pertanyaan dan jawaban yang pernah disimpan
      { user_id: USER_ID, question_key: 'kewarganegaraan saya', question_label: 'Kewarganegaraan saya', answer: 'Indonesia' }, // jawaban yang hanya bisa ditemukan lewat token AI
    ],
  })
  let sawSavedInPrompt = false  // penanda apakah prompt memuat jawaban tersimpan
  // Mock: model AI diganti fungsi tetap, jadi tes tidak butuh internet atau kuota dan hasilnya selalu sama.
  // AI tidak diberi nilai jawaban, ia hanya menunjuk nomor token; server yang menukarnya dengan jawaban asli.
  const planner = new ExtensionPlanner(async (req) => {  // model tiruan
    sawSavedInPrompt = req.user.includes('saved_answer_') && req.system.includes('saved_answer_N')  // prompt memuat daftar saved_answer dan aturannya
    return {
      model: 'mock:test', // penanda bahwa jawaban datang dari model tiruan
      text: JSON.stringify({  // AI memilih jawaban tersimpan nomor 2
        actions: [{ controlId: 'c_wn', value: '{{saved_answer_2}}' }], // bentuk jawaban AI: kolom mana diisi token apa
      }),
    }
  })

  const res = await planner.planForm({  // rencanakan dua kolom
    db: store.db,
    userId: USER_ID,  // pengguna uji
    jobId: 'job-1', // menentukan lowongan yang konteksnya dipakai
    pageUrl: 'https://jobs.example.com/apply', // alamat halaman formulir
    rawControls: [ // kolom-kolom seperti yang dikirim ekstensi
      { controlId: 'c_age', kind: 'text', label: 'Berapa usia Anda?', placeholder: 'tahun', required: true },  // kolom umur: cocok 'umur' tersimpan
      { controlId: 'c_wn', kind: 'text', label: 'Status warga negara pemohon', required: true },  // kolom warga negara: dijawab AI lewat token
    ],
  })

  // AI memang diberi tahu ada jawaban tersimpan dan cara memakainya.
  assert.equal(sawSavedInPrompt, true)  // prompt memang memuat saved_answer
  // Pelamar menerima dua kolom terisi, dan bisa melihat mana yang dari jawabannya sendiri dan mana yang dipilih AI.
  assert.deepEqual(  // aksi akhir
    res.actions.map((a) => ({ id: a.controlId, value: a.value, source: a.source })), // yang dibandingkan hanya kolom, nilai, dan asal jawabannya
    [
      { id: 'c_age', value: '21', source: 'saved' },  // umur terisi dari jawaban tersimpan
      { id: 'c_wn', value: 'Indonesia', source: 'ai' },  // warga negara terisi dari token AI
    ]
  )
  // Tidak ada yang perlu ditanyakan lagi ke pelamar.
  assert.deepEqual(res.pendingQuestions, [])  // tidak ada pertanyaan tertunda
})

// Kasus: label tidak tertimpa noise Loading dan mengutamakan konteks (helperText) daripada placeholder.
// Menjamin: teks sisa halaman dibuang dari nama pertanyaan, dan keterangan kolom dipakai bila labelnya kosong.
// Kenapa penting: pelamar harus membaca pertanyaan yang bisa dipahami, bukan "Loading" atau satu kata satuan.
// Input: satu label tercemar pesan dropdown dan satu kolom tanpa label yang punya keterangan.
// Harapan: dua pertanyaan tertunda bernama bersih.
test('ExtensionPlanner: label tidak tertimpa noise Loading dan mengutamakan konteks daripada placeholder', async () => {
  const store = makeExtensionTestDb({  // DB palsu
    jobs: [{ id: 'job-1', title: 'Software Engineer', company: 'Acme', description: '', location: 'Jakarta' }],
    profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', location: 'Jakarta, Indonesia' }],
  })
  // Mock: model yang tidak menjawab apa pun, supaya yang diuji hanya penamaan pertanyaan.
  const planner = new ExtensionPlanner(async () => ({ model: 'mock:test', text: '{"actions":[]}' }))  // model tidak mengisi apa pun
  const res = await planner.planForm({  // rencanakan dua kolom
    db: store.db,
    userId: USER_ID,
    jobId: 'job-1',
    pageUrl: 'https://jobs.example.com/apply',
    rawControls: [
      {
        controlId: 'c_loc', // kolom lokasi dari portal
        kind: 'text',
        label: 'Current location ✱No location found. Try entering a different locationLoading',  // label berisi sisa teks dropdown (Loading)
        required: true, // wajib, sehingga kalau kosong harus ditanyakan
      },
      {
        controlId: 'c_age', // kolom usia tanpa label
        kind: 'text',
        label: '',  // label kosong, konteks ada
        helperText: 'Berapa umur Anda?', // satu-satunya petunjuk yang bermakna
        placeholder: 'tahun', // teks contoh yang tidak boleh jadi judul
        required: true,
      },
    ],
  })
  // Yang tampil ke pelamar adalah nama kolom yang bersih dan kalimat tanya yang utuh.
  assert.deepEqual(  // pertanyaan tertunda
    res.pendingQuestions.map((q) => q.label),
    ['Current location ✱', 'Berapa umur Anda?']  // noise dibuang, konteks dipakai
  )
})

// Kasus: placeholder seperti 'tahun' tidak dipakai sebagai label pertanyaan bila label dan konteks kosong.
// Menjamin: teks contoh di dalam kolom tidak pernah dianggap sebagai pertanyaan.
// Kenapa penting: pertanyaan berjudul "tahun" membuat pelamar menebak, lalu jawaban tebakan tersimpan untuk dipakai ulang.
// Input: kolom wajib tanpa label, tanpa nama, hanya berisi placeholder.
// Harapan: dinamai cadangan bernomor.
test('ExtensionPlanner: placeholder "tahun" tidak dipakai sebagai label pertanyaan bila label dan konteks kosong', async () => {
  const store = makeExtensionTestDb({  // DB palsu
    jobs: [{ id: 'job-1', title: 'Software Engineer', company: 'Acme', description: '', location: 'Jakarta' }],
    profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', location: 'Jakarta, Indonesia' }],
  })
  // Mock: model yang tidak menjawab apa pun.
  const planner = new ExtensionPlanner(async () => ({ model: 'mock:test', text: '{"actions":[]}' }))  // model tidak mengisi apa pun
  const res = await planner.planForm({  // rencanakan satu kolom tanpa label
    db: store.db,
    userId: USER_ID,
    jobId: 'job-1',
    pageUrl: 'https://jobs.example.com/apply',
    rawControls: [
      {
        controlId: 'c_no_label',
        kind: 'text',
        label: '', // sengaja kosong
        placeholder: 'tahun', // satu-satunya teks yang tersedia
        name: '', // nama teknis juga kosong
        required: true, // wajib diisi
      },
    ],
  })
  // Kolom tanpa nama tetap ditanyakan, tidak hilang diam-diam.
  assert.equal(res.pendingQuestions.length, 1)  // satu pertanyaan tertunda
  // Placeholder tidak naik pangkat menjadi pertanyaan.
  assert.notEqual(res.pendingQuestions[0].label, 'tahun')  // label bukan placeholder
  // Pelamar melihat penanda jujur bahwa kolomnya memang tanpa label, bernomor agar bisa dibedakan.
  assert.equal(res.pendingQuestions[0].label, 'Kolom wajib tanpa label 1')  // label cadangan bernomor
})

// Kasus: sinonim Discipline dan Major, School dan University tanpa membocorkan SMA; lokasi kerja dari negara tinggal.
// Menjamin: istilah formulir asing disamakan dengan istilah profil, dengan batas yang aman.
// Kenapa penting: portal memakai Discipline atau School, dan mengisi nama SMA di sana merusak kesan lamaran.
// Input: bank berisi jurusan, universitas, SMA, dan negara tinggal.
// Harapan: Major dan University terpakai, SMA dan hasil kelulusan tidak dikarang.
test('findFlexibleSavedAnswer: sinonim Discipline/Major, School/University tanpa membocorkan SMA, serta lokasi kerja', () => {
  // Fixture: jawaban pendidikan dan negara.
  const bank = [  // bank uji
    { key: 'major of study', label: 'Major of Study', answer: 'Information Systems' }, // istilah Applify untuk Discipline
    { key: 'university', label: 'University', answer: 'Universitas Kristen Duta Wacana' }, // istilah Applify untuk School
    { key: 'high school name', label: 'High school name', answer: 'SMA Kolese De Britto' }, // jenjang SMA, tidak boleh terbawa
    { key: 'country of residence', label: 'Country of residence', answer: 'Indonesia' }, // dasar jawaban negara tempat kerja
  ]
  // Jurusan terisi walau portal menyebutnya Discipline.
  assert.equal(findFlexibleSavedAnswer('Discipline*', bank)?.answer, 'Information Systems')  // Discipline cocok Major of Study
  // Sekolah diartikan sebagai universitas pelamar.
  assert.equal(findFlexibleSavedAnswer('School', bank)?.answer, 'Universitas Kristen Duta Wacana')  // School cocok University
  // Kalau yang tersimpan hanya SMA, lebih baik kosong daripada salah jenjang.
  assert.equal(  // School tidak boleh memakai nama SMA saja
    findFlexibleSavedAnswer('School', [{ key: 'high school name', label: 'High school name', answer: 'SMA Kolese De Britto' }]), // bank yang hanya berisi SMA
    undefined
  )
  // Pertanyaan tentang nilai akhir kuliah tidak dijawab dengan nama kampus atau jurusan.
  assert.equal(  // hasil kosong
    findFlexibleSavedAnswer(
      "What was your bachelor's university degree result, or expected result if you have not yet graduated?", // pertanyaan panjang bergaya portal Canonical
      bank
    ),
    undefined
  )
  // Negara tempat bekerja sekarang diambil dari negara tinggal.
  assert.equal(findFlexibleSavedAnswer('In which country do you currently work?', bank)?.answer, 'Indonesia')  // pertanyaan negara tempat kerja cocok negara tinggal
})

// Kasus: pertanyaan negara tempat kerja terisi deterministik dari lokasi profil, dan degree masuk konteks (token degree).
// Menjamin: negara kerja, sekolah, dan gelar diisi dari profil dengan pasti, dan gelar ditawarkan ke AI sebagai token.
// Kenapa penting: fakta yang sudah ada di profil tidak boleh bergantung pada tebakan model.
// Input: pelamar berlokasi Yogyakarta berpendidikan S1, formulir Greenhouse empat kolom.
// Harapan: keempatnya terisi sesuai profil.
test('ExtensionPlanner: "In which country do you currently work?" terisi deterministik dari lokasi profil dan degree masuk konteks', async () => {
  // Mock: database dengan satu riwayat pendidikan.
  const store = makeExtensionTestDb({  // DB palsu dengan pendidikan
    jobs: [{ id: 'job-c', title: 'Software Engineer', company: 'Canonical', description: '', location: 'Remote' }],
    profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', location: 'Yogyakarta dan Sekitarnya' }],
    education: [{ user_id: USER_ID, institution: 'Universitas Kristen Duta Wacana', degree: 'S1 Sistem Informasi', start_year: 2022, end_year: 2026, is_current: true }], // riwayat kuliah yang masih berjalan
  })
  // Mock: model yang merekam prompt dan hanya memilih token gelar untuk kolom teks.
  let userPrompt = ''  // prompt yang dilihat model
  const planner = new ExtensionPlanner(async (req) => {  // model tiruan
    userPrompt = req.user  // simpan prompt
    return { model: 'mock:test', text: JSON.stringify({ actions: [{ controlId: 'c_deg_text', value: '{{degree}}' }] }) }  // AI memilih token degree
  })
  const res = await planner.planForm({  // rencanakan empat kolom
    db: store.db,
    userId: USER_ID,
    jobId: 'job-c',
    pageUrl: 'https://job-boards.greenhouse.io/canonical/jobs/1',
    rawControls: [ // kolom formulir Greenhouse
      { controlId: 'c_work_country', kind: 'select', label: 'In which country do you currently work?*', options: ['United States', 'Indonesia'], required: true },  // pilihan negara kerja
      { controlId: 'c_school', kind: 'select', label: 'School*', options: ['Other', 'Universitas Kristen Duta Wacana'], required: true },  // pilihan sekolah
      { controlId: 'c_deg_select', kind: 'select', label: 'Degree', options: ["Associate's Degree", 'Bachelors', "Bachelor's Degree", "Master's Degree"], required: false },  // pilihan gelar
      { controlId: 'c_deg_text', kind: 'text', label: 'Degree / Discipline', required: true },  // kolom gelar bebas
    ],
  })
  // Walau lokasi ditulis sebagai nama daerah, pelamar tercatat bekerja di Indonesia.
  assert.equal(res.actions.find((a) => a.controlId === 'c_work_country')?.value, 'Indonesia')  // negara dari lokasi profil
  // Universitasnya dipilih, bukan "Other".
  assert.equal(res.actions.find((a) => a.controlId === 'c_school')?.value, 'Universitas Kristen Duta Wacana')  // sekolah dari pendidikan
  // Gelar S1 dipetakan ke pilihan Bachelor yang paling tepat, bukan Associate atau Master.
  assert.equal(res.actions.find((a) => a.controlId === 'c_deg_select')?.value, "Bachelor's Degree")  // gelar dipetakan ke opsi terdekat
  // Kolom teks menerima tulisan gelar persis seperti di profil.
  assert.equal(res.actions.find((a) => a.controlId === 'c_deg_text')?.value, 'S1 Sistem Informasi')  // gelar teks dari data pendidikan
  // AI diberi cara menyebut gelar tanpa menulis ulang datanya sendiri.
  assert.ok(userPrompt.includes('{{degree}}'))  // prompt memuat token degree
})

// Kasus: profil Canonical (B.Sc., Information Systems, IPK 3.79 per 4, skill, Nationality, Gender, Race): tiap kolom terisi atau menjadi pertanyaan.
// Menjamin: formulir panjang diisi dari profil tanpa mengarang fakta yang tidak ada.
// Kenapa penting: tahun lulus atau ras yang ditebak adalah pernyataan palsu atas nama pelamar.
// Input: profil dengan pendidikan masih berjalan, skill, dan empat jawaban tersimpan; sepuluh kolom formulir.
// Harapan: yang berdasar fakta terisi, yang tidak pasti menjadi pertanyaan.
test('ExtensionPlanner: profil Canonical (B.Sc., Information Systems, IPK 3.79/4, start 2023, skills, Nationality/Gender/Race)', async () => {
  // Mock: database berisi profil lengkap seorang mahasiswa.
  const store = makeExtensionTestDb({  // DB palsu lengkap
    jobs: [{ id: 'job-canon', title: 'Graduate Software Engineer', company: 'Canonical', description: '', location: 'Remote' }],
    profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', current_title: 'Web 3 Developer', location: 'Yogyakarta dan Sekitarnya' }], // judul saat ini sengaja tidak terkait lowongan
    user_skills: [
      { user_id: USER_ID, name: 'Python' }, // skill pelamar, dasar pilihan bahasa pemrograman
      { user_id: USER_ID, name: 'Go' },
      { user_id: USER_ID, name: 'PostgreSQL' }, // dasar pilihan bidang basis data
    ],
    education: [
      {
        user_id: USER_ID,
        institution: 'Universitas Kristen Duta Wacana',
        degree: 'B.Sc.',
        field_of_study: 'Information Systems', // jurusan terpisah dari gelar
        start_year: 2023,
        end_year: null, // belum lulus: tahun selesai kosong
        is_current: true,
        gpa: 3.79,
        max_gpa: 4, // dasar penulisan IPK berskala
      },
    ],
    user_form_answers: [
      { user_id: USER_ID, question_key: 'nationality', question_label: 'Nationality*', answer: 'Indonesian' }, // kebangsaan yang pernah dijawab pelamar
      { user_id: USER_ID, question_key: 'gender', question_label: 'Gender', answer: 'Male' }, // jawaban jenis kelamin
      { user_id: USER_ID, question_key: 'race or ethnicity', question_label: 'Race or ethnicity', answer: 'ASEAN' }, // sengaja tidak ada di daftar pilihan formulir
      { user_id: USER_ID, question_key: 'are you hispanic latino', question_label: 'Are you Hispanic/Latino?', answer: 'No' }, // jawaban soal Hispanic
    ],
  })
  // Mock: model yang tidak menjawab, jadi semua isian berasal dari aturan pasti.
  const planner = new ExtensionPlanner(async () => ({ model: 'mock:test', text: '{"actions":[]}' }))  // model tidak mengisi apa pun
  const res = await planner.planForm({  // rencanakan sepuluh kolom
    db: store.db,
    userId: USER_ID,
    jobId: 'job-canon',
    pageUrl: 'https://job-boards.greenhouse.io/canonical/jobs/8379825',
    rawControls: [
      { controlId: 'c_phone_cc', kind: 'select', label: 'Country', options: ['United States +1', 'Afghanistan +93', 'Albania +355'], required: false }, // kode telepon, pilihan pertama bukan negara pelamar
      { controlId: 'c_deg', kind: 'select', label: 'Degree', options: ['Associates', 'Bachelors', "Bachelor's Degree", 'Masters'], required: false }, // gelar dengan beberapa pilihan mirip
      { controlId: 'c_grad27', kind: 'select', label: 'Please confirm that your first university degree (bachelor or undergrad) completed, or is expected to complete, in 2026 or 2027.*', options: ['Yes', 'No'], required: true }, // pertanyaan yang butuh tahun lulus
      { controlId: 'c_gpa', kind: 'textarea', label: "What was your bachelor's university degree result, or expected result if you have not yet graduated?", required: true }, // pertanyaan IPK berbentuk teks bebas
      { controlId: 'c_langs', kind: 'radio', inputType: 'checkbox', label: 'Which programming languages do you feel most confident using (Choose up to three)? *', options: ['C', 'Golang', 'Python'], required: true }, // centang bahasa pemrograman
      { controlId: 'c_areas', kind: 'radio', inputType: 'checkbox', label: 'Which areas of engineering are most interesting to you? (Choose up to three) *', options: ['Kernel', 'Databases', 'Graphics'], required: true }, // centang bidang minat
      { controlId: 'c_nat', kind: 'select', searchable: true, label: 'Please indicate your nationality:', options: [], required: false }, // dropdown pencarian tanpa daftar awal
      { controlId: 'c_gen', kind: 'select', label: 'Which gender do you identify as?*', options: ['Female', 'Male', 'Prefer not to say'], required: true }, // fakta pribadi: jenis kelamin
      { controlId: 'c_race', kind: 'select', label: 'Please indicate your race or ethnicity:*', options: ['Asian', 'Black or African', 'White / European'], required: true }, // fakta pribadi: ras
      { controlId: 'c_hisp', kind: 'select', label: 'Are you Hispanic/Latino?', options: ['Yes', 'No', 'Decline To Self Identify'], required: false }, // fakta pribadi: Hispanic
    ],
  })
  const byId = Object.fromEntries(res.actions.map((a) => [a.controlId, a.value]))  // peta controlId ke nilai
  // Kode telepon negara mengikuti tempat tinggal, bukan pilihan pertama di daftar.
  assert.equal(byId.c_phone_cc, 'Indonesia')  // kode telepon negara dari lokasi
  // Gelar B.Sc. dipetakan ke pilihan Bachelor.
  assert.equal(byId.c_deg, "Bachelor's Degree")  // gelar Bachelors
  // Gelar masih berjalan dan end_year kosong: tahun lulus tidak ditebak (bukan mulai + 4), kolom menjadi pertanyaan.
  // Applify tidak menyatakan pelamar akan lulus 2026 atau 2027 tanpa data.
  assert.equal(byId.c_grad27, undefined)  // kolom tidak diisi
  // Pertanyaan kelulusan itu diserahkan ke pelamar; daftar pertanyaan dicetak bila tes gagal.
  assert.ok(res.pendingQuestions.some((q) => /first university degree/i.test(q.label)), JSON.stringify(res.pendingQuestions))  // menjadi pertanyaan
  // IPK ditulis beserta skalanya agar tidak dibaca dari skala lain.
  assert.equal(byId.c_gpa, '3.79/4.00')  // IPK dengan skala
  // Yang dicentang hanya bahasa yang memang ada di daftar skill pelamar.
  assert.equal(byId.c_langs, 'Python')  // bahasa pemrograman dari skill
  // Minat bidang diturunkan dari skill basis data yang tercatat.
  assert.equal(byId.c_areas, 'Databases')  // bidang dari skill basis data
  // Kebangsaan memakai jawaban pelamar sendiri.
  assert.equal(byId.c_nat, 'Indonesian')  // kebangsaan dari jawaban tersimpan
  // Jenis kelamin hanya dari jawaban pelamar, tidak ditebak dari nama.
  assert.equal(byId.c_gen, 'Male')  // gender dari jawaban tersimpan
  // Ras adalah fakta pribadi: jawaban tersimpan "ASEAN" tidak lagi dipetakan diam-diam ke "Asian" (pemetaan satu pengguna).
  // Tidak ada pilihan yang cocok persis, jadi kolom menjadi pertanyaan untuk pengguna.
  // Ras tidak dipetakan diam-diam ke kategori lain.
  assert.equal(byId.c_race, undefined)  // tidak ada pilihan cocok persis
  // Pelamar yang memutuskan jawaban soal ras.
  assert.ok(res.pendingQuestions.some((q) => /race or ethnicity/i.test(q.label)))  // menjadi pertanyaan
  // Jawaban soal Hispanic memakai pilihan pelamar.
  assert.equal(byId.c_hisp, 'No')  // Hispanic dari jawaban tersimpan
})

// Kasus: jawaban ras tersimpan yang cocok dengan pilihan dipakai apa adanya; yang tidak cocok ditanyakan.
// Menjamin: jawaban ras hanya dipakai bila persis ada di daftar pilihan.
// Kenapa penting: data sensitif tidak boleh diterjemahkan sendiri oleh aplikasi.
// Input: jawaban tersimpan "Asian" dan "ASEAN" pada daftar pilihan yang sama.
// Harapan: yang pertama terisi, yang kedua ditanyakan.
test('ExtensionPlanner: jawaban ras tersimpan yang cocok dengan pilihan dipakai apa adanya; yang tidak cocok ditanyakan', async () => {
  // Mock: tiap panggilan membuat database baru dengan satu jawaban ras dan model yang diam.
  const run = async (answer: string) => {  // fungsi bantu: rencanakan satu kolom ras dengan jawaban tersimpan tertentu
    const store = makeExtensionTestDb({
      jobs: [{ id: 'job-r', title: 'Engineer', company: 'Acme', description: '', location: 'Remote' }], // lowongan uji
      profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', location: 'Yogyakarta' }],
      user_form_answers: [{ user_id: USER_ID, question_key: 'race or ethnicity', question_label: 'Race or ethnicity', answer }], // satu jawaban ras yang berbeda tiap panggilan
    })
    const planner = new ExtensionPlanner(async () => ({ model: 'mock:test', text: '{"actions":[]}' }))
    return planner.planForm({
      db: store.db,
      userId: USER_ID,
      jobId: 'job-r',
      pageUrl: 'https://job-boards.greenhouse.io/acme/jobs/1',
      rawControls: [
        { controlId: 'c_race', kind: 'select', label: 'Race or ethnicity', options: ['Asian', 'Black or African', 'White / European'], required: true }, // pilihan tidak memuat "ASEAN"
      ],
    })
  }
  const asian = await run('Asian')  // jawaban Asian cocok
  // Jawaban yang cocok dipakai apa adanya.
  assert.equal(asian.actions.find((a) => a.controlId === 'c_race')?.value, 'Asian')  // terisi Asian
  const asean = await run('ASEAN')  // jawaban ASEAN tidak cocok
  // Jawaban yang tidak cocok tidak dipaksakan ke "Asian".
  assert.equal(asean.actions.find((a) => a.controlId === 'c_race'), undefined)  // tidak terisi
  // Pelamar mendapat satu pertanyaan untuk memilih sendiri.
  assert.equal(asean.pendingQuestions.length, 1)  // menjadi satu pertanyaan
})

// OTO-16 (1 Desember 2026): form Workable Fundingsocieties menanyakan ulang notice period dan gaji sekarang walau jawaban
// tersimpan sudah ada ("When can you start working (notice period)?" = Immediately, "Current monthly salary in IDR?" = 0).
// Kasus: notice period dan gaji sekarang nol memakai jawaban tersimpan; gaji harapan beda mata uang tetap ditanyakan.
// Menjamin: jawaban masa pemberitahuan dan gaji nol dipakai ulang, tanpa menyeberangkan gaji antar mata uang.
// Kenapa penting: pelamar tidak ditanya berulang, dan angka gaji dalam mata uang lain bisa berbeda ribuan kali lipat.
// Input: jawaban gaji dalam SGD, THB, dan IDR serta masa pemberitahuan.
// Harapan: notice period dan gaji sekarang terpakai, gaji harapan tidak.
test('OTO-16: notice period dan gaji sekarang nol memakai jawaban tersimpan, gaji harapan beda mata uang tetap ditanyakan', () => {
  // Fixture: jawaban dengan mata uang berbeda-beda.
  const bank = [  // bank uji
    { key: 'salary expectations', label: 'Salary Expectations', answer: 'SGD 6,000 per month' }, // harapan gaji dalam dolar Singapura
    { key: 'when can you start working notice period', label: 'When can you start working (notice period)?', answer: 'Immediately' }, // masa pemberitahuan
    { key: 'what is your expected monthly gross base salary in thb', label: 'What is your expected monthly gross base salary in THB?', answer: '15000' }, // harapan gaji dalam baht
    { key: 'current monthly salary in idr take home pay', label: 'Current monthly salary in IDR? (Take Home Pay)', answer: '0' }, // gaji sekarang nol dalam rupiah
    { key: 'expected salary idr per month', label: 'Expected salary : (IDR … per month)', answer: '6000000' }, // harapan gaji dalam rupiah
  ]
  // "Immediately" dipakai ulang walau pertanyaannya ditulis lain.
  assert.equal(findFlexibleSavedAnswer('How long is your Notice Period?', bank)?.answer, 'Immediately')  // notice period cocok
  // Gaji sekarang nol berlaku untuk mata uang apa pun.
  assert.equal(findFlexibleSavedAnswer('What is your Current Salary?', bank)?.answer, '0')  // gaji sekarang nol cocok
  // Aplikasi tidak memilih sendiri antara angka SGD, THB, atau IDR.
  assert.equal(findFlexibleSavedAnswer('What is your Expected Gross Salary?', bank), undefined)  // gaji harapan mata uang beda: tidak cocok
  // Jawaban nol itu diizinkan masuk ke kolom gaji yang bersifat pribadi.
  assert.equal(savedAnswerMayFillPersonalField({ label: 'What is your Current Salary?' }, bank[3]), true)  // gaji sekarang boleh mengisi kolom pribadi
  // Angka harapan dalam mata uang tertentu tidak boleh mengisinya.
  assert.equal(savedAnswerMayFillPersonalField({ label: 'What is your Expected Gross Salary?' }, bank[4]), false)  // gaji harapan tidak boleh
})

// Kasus: gaji bukan nol dengan mata uang berbeda tetap ditahan; hanya bentuk angka nol yang dianggap nol.
// Menjamin: hanya angka nol yang boleh melintasi mata uang.
// Kenapa penting: lima juta rupiah yang terisi sebagai dolar adalah permintaan gaji yang mustahil.
// Input: jawaban 5000000 rupiah dan berbagai tulisan nol serta bukan nol.
// Harapan: yang bukan nol ditahan, semua bentuk nol dikenali.
test('OTO-16: gaji bukan nol dengan mata uang berbeda tetap ditahan, dan hanya angka nol yang dianggap nol', () => {
  // Fixture: satu jawaban gaji bukan nol.
  const bank = [{ key: 'current monthly salary in idr', label: 'Current monthly salary in IDR?', answer: '5000000' }]  // bank dengan gaji 5 juta
  // Angka rupiah tidak dipakai untuk pertanyaan tanpa kepastian mata uang.
  assert.equal(findFlexibleSavedAnswer('What is your Current Salary?', bank), undefined)  // tidak dipakai
  // Nol rupiah sama artinya dengan nol dolar Singapura, jadi aman.
  assert.equal(savedAnswerMayFillPersonalField({ label: 'Current salary in SGD' }, { key: 'x', label: 'Current salary in IDR', answer: '0' }), true)  // jawaban nol lintas mata uang boleh
  // Berbagai cara menulis nol, termasuk berawalan Rp dan berspasi, dianggap sama.
  for (const zero of ['0', 'IDR 0', 'Rp 0', 'Rp. 0', '0.00', ' 0 ']) assert.equal(isZeroSalaryAnswer(zero), true, zero)  // semua bentuk nol dikenali
  // Kata "tidak ada", rentang, kosong, dan angka lain tidak boleh dianggap nol.
  for (const other of ['none', 'tidak ada', '10', '0 - 5 juta', '', null]) assert.equal(isZeroSalaryAnswer(other), false, String(other))  // selain nol bukan nol
})

// OTO-07 (1 Desember 2026): negara profil dikirim ke ekstensi untuk memutus seri pilihan lokasi di dropdown pencarian.
// Kasus: rencana membawa countryHints dari negara profil, dan tidak ada bila profil tanpa negara.
// Menjamin: rencana isi membawa petunjuk negara pelamar bila diketahui.
// Kenapa penting: dropdown lokasi bisa punya nama kota sama di negara berbeda; tanpa petunjuk, ekstensi bisa memilih yang salah.
// Input: profil Kuala Lumpur, Jakarta, dan tanpa lokasi.
// Harapan: petunjuk sesuai negara, atau tidak ada sama sekali.
test('OTO-07: rencana membawa countryHints dari negara profil, dan tidak ada bila profil tanpa negara', async () => {
  // Mock: tiap panggilan membuat database baru dengan lokasi profil yang diuji.
  const plan = async (location: string | null) => {  // fungsi bantu: rencanakan dengan lokasi profil tertentu
    const store = makeExtensionTestDb({
      jobs: [{ id: 'job-c', title: 'Engineer', company: 'Acme', description: '', location: 'Remote' }], // lowongan uji
      profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', location }], // hanya lokasi yang berubah antar panggilan
    })
    const planner = new ExtensionPlanner(async () => ({ model: 'mock:test', text: '{"actions":[]}' }))
    return planner.planForm({
      db: store.db,
      userId: USER_ID,
      jobId: 'job-c',
      pageUrl: 'https://job-boards.greenhouse.io/acme/jobs/1',
      rawControls: [{ controlId: 'c_loc', kind: 'text', label: 'Location (City)', required: false }], // kolom lokasi dengan pencarian kota
    })
  }
  // Pelamar di Malaysia diarahkan ke pilihan Malaysia.
  assert.deepEqual((await plan('Kuala Lumpur, Malaysia')).countryHints, ['malaysia'])  // Malaysia
  // Pelamar di Indonesia ke pilihan Indonesia.
  assert.deepEqual((await plan('Jakarta, Indonesia')).countryHints, ['indonesia'])  // Indonesia
  // Tanpa lokasi, aplikasi tidak mengarang petunjuk negara.
  assert.equal('countryHints' in (await plan(null)), false)  // tanpa lokasi: kunci countryHints tidak ada
})
