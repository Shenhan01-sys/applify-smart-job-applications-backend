#!/usr/bin/env node
// ============================================================================
// Applify — Test AI Matching untuk 10 Dummy Users
// ============================================================================
// Skrip bantu UAT, bukan bagian aplikasi yang berjalan di production. Memanggil OpenRouter sungguhan (butuh kunci dari worker/.env) untuk membandingkan skor kecocokan lowongan relevan dan tidak relevan bagi 10 pengguna dummy. CATATAN: fungsi run() di bawah tidak pernah dipanggil; yang berjalan hanya retryFailedUsers().
import { createClient } from "@supabase/supabase-js";
// readFileSync: baca berkas teks (dipakai membaca .env worker).
import { readFileSync } from "node:fs";
// join dan dirname: menyusun dan memotong path berkas.
import { join, dirname } from "node:path";
// fileURLToPath: mengubah URL modul (import.meta.url) menjadi path berkas.
import { fileURLToPath } from "node:url";

// Folder tempat skrip ini berada (ES module tidak punya __dirname bawaan).
const __dirname = dirname(fileURLToPath(import.meta.url));
// Path ke worker/.env (satu tingkat di atas folder backend).
const WORKER_ENV_PATH = join(__dirname, "..", "worker", ".env");

// loadEnv: baca berkas .env sederhana menjadi objek.
function loadEnv(p) {
  // Objek hasil.
  const o = {};
  // Pecah isi berkas per baris (mendukung akhir baris Windows dan Unix).
  for (const ln of readFileSync(p, "utf8").split(/\r?\n/)) {
    // Cocokkan baris NAMA=NILAI (nama huruf besar dan garis bawah).
    const m = ln.match(/^([A-Z_]+)=(.*)$/);
    // Simpan nilai tanpa spasi dan tanpa tanda kutip di ujung.
    if (m) o[m[1]] = m[2].trim().replace(/^"(.*)"$/, "$1");
  }
  // Kembalikan objek env.
  return o;
}

// Muat env milik worker.
const env = loadEnv(WORKER_ENV_PATH);
// Alamat Supabase.
const SUPABASE_URL = env.SUPABASE_URL;
// Kunci service role (rahasia, dari berkas env).
const SERVICE_ROLE = env.SUPABASE_SERVICE_ROLE_KEY;
// Kunci OpenRouter untuk panggilan AI (rahasia, dari berkas env).
const OPENROUTER_API_KEY = env.OPENROUTER_API_KEY;
// Model gratis yang dipakai.
const FREE_MODEL = "openai/gpt-oss-20b:free";

// Klien admin Supabase tanpa sesi tersimpan.
const admin = createClient(SUPABASE_URL, SERVICE_ROLE, {
  auth: { persistSession: false, autoRefreshToken: false },
});

// Daftar lowongan uji (disusun di skrip, bukan dari database).
const JOB_POOL = [
  { id: "j1", title: "Frontend Engineer", company: "Tokopedia", requirements: ["React","TypeScript","Tailwind"], keywords: ["frontend","react"] },  // Frontend Engineer di Tokopedia
  { id: "j2", title: "Backend Engineer", company: "Gojek", requirements: ["Go","Node.js","PostgreSQL","Redis"], keywords: ["backend","golang","api"] },  // Backend Engineer di Gojek
  { id: "j3", title: "Full-Stack Developer", company: "Traveloka", requirements: ["JavaScript","React","Node.js","MongoDB"], keywords: ["full-stack","web"] },  // Full-Stack Developer di Traveloka
  { id: "j4", title: "Data Scientist", company: "Bukalapak", requirements: ["Python","Machine Learning","SQL"], keywords: ["data scientist","python"] },  // Data Scientist di Bukalapak
  { id: "j5", title: "Data Analyst", company: "Shopee", requirements: ["SQL","Excel","Tableau"], keywords: ["data analyst","sql"] },  // Data Analyst di Shopee
  { id: "j6", title: "DevOps Engineer", company: "Grab", requirements: ["Docker","Kubernetes","AWS","CI/CD"], keywords: ["devops","kubernetes"] },  // DevOps Engineer di Grab
  { id: "j7", title: "Cybersecurity Analyst", company: "Bank BCA", requirements: ["OSINT","Ethical Hacking","SIEM"], keywords: ["cybersecurity","siem"] },  // Cybersecurity Analyst di Bank BCA
  { id: "j8", title: "Cloud Architect", company: "Telkom Indonesia", requirements: ["AWS","Azure","GCP","Microservices"], keywords: ["cloud","aws"] },  // Cloud Architect di Telkom Indonesia
  { id: "j9", title: "Mobile Developer", company: "Gojek", requirements: ["Flutter","React Native","Kotlin"], keywords: ["mobile","flutter"] },  // Mobile Developer di Gojek
  { id: "j10", title: "QA Engineer", company: "Tokopedia", requirements: ["Selenium","Playwright","Jest"], keywords: ["qa","testing"] },  // QA Engineer di Tokopedia
];

// Pemetaan pengguna ke satu lowongan relevan dan satu lowongan tidak relevan untuk uji.
const USER_JOB_MAPPING = {
  user001: { relevant: "j1", irrelevant: "j7" },  // user001: relevan j1, tidak relevan j7
  user002: { relevant: "j2", irrelevant: "j5" },  // user002: relevan j2, tidak relevan j5
  user003: { relevant: "j3", irrelevant: "j4" },  // user003: relevan j3, tidak relevan j4
  user004: { relevant: "j4", irrelevant: "j9" },  // user004: relevan j4, tidak relevan j9
  user005: { relevant: "j5", irrelevant: "j2" },  // user005: relevan j5, tidak relevan j2
  user006: { relevant: "j6", irrelevant: "j1" },  // user006: relevan j6, tidak relevan j1
  user007: { relevant: "j7", irrelevant: "j3" },  // user007: relevan j7, tidak relevan j3
  user008: { relevant: "j8", irrelevant: "j5" },  // user008: relevan j8, tidak relevan j5
  user009: { relevant: "j9", irrelevant: "j6" },  // user009: relevan j9, tidak relevan j6
  user010: { relevant: "j10", irrelevant: "j4" },  // user010: relevan j10, tidak relevan j4
};
// getUserData: kumpulkan data satu pengguna dari Supabase.
async function getUserData(emailPrefix) {
  // Ambil pengguna Auth lewat admin API (dugaan: parameter email tidak dikenali listUsers, sehingga hasil disaring lagi di bawah).
  const { data: authUsers } = await admin.auth.admin.listUsers({
    page: 1,
    perPage: 1000,
    email: `${emailPrefix}@example.com`,
  });
  // Saring pengguna dengan email persis.
  const authUser = authUsers?.users?.find((u) => u.email === `${emailPrefix}@example.com`);
  // Tidak ada: kembalikan null.
  if (!authUser) return null;

  // Id pengguna.
  const userId = authUser.id;

  // Ambil empat tabel sekaligus secara paralel (Promise.all menunggu semuanya).
  const [profileRes, workRes, eduRes, skillsRes] = await Promise.all([
    admin.from("profiles").select("*").eq("id", userId).single(),  // Padanan SQL: SELECT * FROM profiles WHERE id = :id (satu baris)
    admin.from("work_experiences").select("*").eq("user_id", userId),  // SELECT * FROM work_experiences WHERE user_id = :id
    admin.from("education").select("*").eq("user_id", userId),  // SELECT * FROM education WHERE user_id = :id
    admin.from("user_skills").select("*").eq("user_id", userId),  // SELECT * FROM user_skills WHERE user_id = :id
  ]);

  // Kembalikan data gabungan.
  return {
    email: `${emailPrefix}@example.com`,  // Email
    profile: profileRes.data,  // Profil
    work: workRes.data || [],  // Pengalaman kerja
    education: eduRes.data || [],  // Pendidikan
    skills: (skillsRes.data || []).map((s) => s.name),  // Nama skill saja
  };
}
// callAI: minta model menilai kecocokan satu pengguna dengan satu lowongan.
async function callAI(userData, job) {
  // Prompt sistem: peran model dan keharusan membalas hanya JSON.
  const sys = `You are an expert Indonesian career assistant. Analyze candidate-job match. Respond with ONLY valid JSON.`;
  // Prompt pengguna: data lowongan dan kandidat, lalu bentuk JSON yang diminta (matchScore, acceptancePotential, tailoredSkills, skillGaps, aiNotes).
  const userPrompt = `JOB\nTitle: ${job.title}\nCompany: ${job.company}\nDescription: ${job.description}\nRequirements: ${JSON.stringify(job.requirements)}\n\nCANDIDATE\nName: ${userData.profile?.full_name || "-"}\nCurrent title: ${userData.profile?.current_title || "-"}\nExperience years: ${userData.profile?.experience_years || 0}\nSkills: ${userData.skills.join(", ") || "-"}\n\nReturn JSON: {"matchScore":0-100,"acceptancePotential":0-100,"tailoredSkills":["..."],"skillGaps":["..."],"aiNotes":"1-3 kalimat Bahasa Indonesia"}`;

  // Catat waktu mulai.
  const t0 = Date.now();
  // POST ke OpenRouter (API chat completions yang kompatibel dengan OpenAI).
  const resp = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",  // Metode POST
    // Header permintaan.
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,  // Autentikasi Bearer dengan kunci OpenRouter (rahasia)
      "Content-Type": "application/json",  // Badan berupa JSON
      "HTTP-Referer": "https://applify.id",  // Asal aplikasi (diminta OpenRouter)
      "X-Title": "Applify UAT-10users",  // Nama aplikasi untuk statistik OpenRouter
    },
    // Badan permintaan.
    body: JSON.stringify({
      model: FREE_MODEL,  // Model gratis
      // Daftar pesan percakapan.
      messages: [
        { role: "system", content: sys },  // Pesan sistem (aturan)
        { role: "user", content: userPrompt },  // Pesan pengguna (isi tugas)
      ],
      temperature: 0.6,  // Suhu 0.6: jawaban cukup bervariasi (suhu lebih rendah = lebih konsisten)
      max_tokens: 800,  // Batas panjang jawaban 800 token
    }),
  });

  // Lama panggilan dalam milidetik.
  const ms = Date.now() - t0;
  // Status 429: kena batas laju.
  if (resp.status === 429) return { error: "rate-limited" };
  // Status 404: model tidak ditemukan.
  if (resp.status === 404) return { error: "model not found" };
  // Status lain yang bukan 2xx:
  if (!resp.ok) {
    // Baca badan galat (abaikan bila gagal).
    const t = await resp.text().catch(() => "");
    // Kembalikan 200 karakter pertama.
    return { error: `HTTP ${resp.status}: ${String(t).slice(0, 200)}` };
  }

  // Baca badan JSON.
  const j = await resp.json();
  // Ambil teks jawaban model (kosong bila tidak ada).
  const content = j.choices?.[0]?.message?.content ?? "";
  // try: urai jawaban sebagai JSON.
  try {
    // Buang pagar kode markdown (tiga tanda kutip terbalik) lalu urai sebagai JSON.
    const parsed = JSON.parse(content.replace(/```(?:json)?/gi, "").trim());
    // Berhasil: kembalikan model yang menjawab, latensi, dan isi JSON.
    return { modelUsed: j.model || FREE_MODEL, latencyMs: ms, ...parsed };
  // JSON rusak:
  } catch {
    // Kembalikan 500 karakter pertama teks mentah.
    return { modelUsed: j.model || FREE_MODEL, latencyMs: ms, raw: content.slice(0, 500) };
  }
}
// run: uji 10 pengguna (tidak pernah dipanggil di berkas ini).
async function run() {
  // Cetak judul.
  console.log("=== TEST AI MATCHING: 10 USERS ===\n");
  // Penampung hasil.
  const results = [];

  // Untuk pengguna ke-1 sampai ke-10:
  for (let i = 1; i <= 10; i++) {
    // Awalan email, misalnya user001.
    const prefix = `user${String(i).padStart(3, "0")}`;
    // Cetak judul pengguna.
    console.log(`\n--- ${prefix}@example.com ---`);

    // Ambil data pengguna.
    const userData = await getUserData(prefix);
    // Tidak ditemukan:
    if (!userData) {
      // Cetak pesan.
      console.log("  ? User not found");
      // Lanjut ke pengguna berikutnya.
      continue;
    }

    // Cetak jabatan.
    console.log(`  Profile: ${userData.profile?.current_title || "N/A"}`);
    // Cetak skill.
    console.log(`  Skills: ${userData.skills.join(", ")}`);

    // Ambil pemetaan lowongan.
    const mapping = USER_JOB_MAPPING[prefix];
    // Tanpa pemetaan:
    if (!mapping) {
      // Cetak pesan.
      console.log("  ?? No job mapping");
      // Lanjut.
      continue;
    }

    // Lowongan relevan.
    const relevantJob = JOB_POOL.find((j) => j.id === mapping.relevant);
    // Lowongan tidak relevan.
    const irrelevantJob = JOB_POOL.find((j) => j.id === mapping.irrelevant);

    // Cetak lowongan relevan.
    console.log(`  Testing RELEVANT job: ${relevantJob.title} @ ${relevantJob.company}`);
    // Minta skor untuk lowongan relevan.
    const relevantResult = await callAI(userData, relevantJob);
    // Cetak skor dan latensi.
    console.log(`    matchScore: ${relevantResult.matchScore ?? "ERROR"} (${relevantResult.latencyMs}ms)`);

    // Cetak lowongan tidak relevan.
    console.log(`  Testing IRRELEVANT job: ${irrelevantJob.title} @ ${irrelevantJob.company}`);
    // Minta skor untuk lowongan tidak relevan.
    const irrelevantResult = await callAI(userData, irrelevantJob);
    // Cetak skor dan latensi.
    console.log(`    matchScore: ${irrelevantResult.matchScore ?? "ERROR"} (${irrelevantResult.latencyMs}ms)`);

    // Simpan baris hasil.
    results.push({
      user: prefix,  // Pengguna
      profile: userData.profile?.current_title,  // Jabatan
      relevantJob: `${relevantJob.title} @ ${relevantJob.company}`,  // Lowongan relevan
      relevantScore: relevantResult.matchScore,  // Skor lowongan relevan
      irrelevantJob: `${irrelevantJob.title} @ ${irrelevantJob.company}`,  // Lowongan tidak relevan
      irrelevantScore: irrelevantResult.matchScore,  // Skor lowongan tidak relevan
    });
  }

  // Summary table
  console.log("\n\n=== SUMMARY TABLE ===");
  // Cetak judul kolom.
  console.log("User            | Profile           | Relevant Job                    | Rel Score | Irrelevant Job                 | Irrel Score");
  // Garis pemisah.
  console.log("----------------|-------------------|---------------------------------|-----------|--------------------------------|------------");
  // Untuk tiap hasil:
  for (const r of results) {
    // pad: potong dan isi spasi agar kolom rata.
    const pad = (s, n) => String(s ?? "-").slice(0, n).padEnd(n);
    // Cetak satu baris tabel.
    console.log(`${pad(r.user, 15)} | ${pad(r.profile, 17)} | ${pad(r.relevantJob, 30)} | ${pad(r.relevantScore, 9)} | ${pad(r.irrelevantJob, 29)} | ${r.irrelevantScore}`);
  }

  // Validation
  console.log("\n=== VALIDATION ===");
  // Jumlah yang lolos.
  let passCount = 0;
  // Untuk tiap hasil:
  for (const r of results) {
    // Kedua skor berupa angka:
    if (typeof r.relevantScore === "number" && typeof r.irrelevantScore === "number") {
      // Lolos bila skor relevan lebih tinggi dari skor tidak relevan.
      if (r.relevantScore > r.irrelevantScore) {
        // Cetak lolos.
        console.log(`  ? ${r.user}: relevant (${r.relevantScore}) > irrelevant (${r.irrelevantScore})`);
        // Tambah hitungan.
        passCount++;
      // Kalau tidak:
      } else {
        // Cetak gagal.
        console.log(`  ? ${r.user}: relevant (${r.relevantScore}) <= irrelevant (${r.irrelevantScore})`);
      }
    // Skor tidak lengkap:
    } else {
      // Cetak pesan.
      console.log(`  ?? ${r.user}: missing scores`);
    }
  }
  // Cetak jumlah lolos dari total.
  console.log(`\nPassed: ${passCount}/${results.length}`);
}
// Satu-satunya pemanggilan yang berjalan: ulangi pengguna yang gagal dengan model lain.
retryFailedUsers().catch((e) => {
  // Galat: cetak.
  console.error(e);
  // Keluar dengan kode 1.
  process.exit(1);
});
// retryFailedUsers: ulangi uji user008 dan user010 dengan model alternatif.
async function retryFailedUsers() {
  // Cetak judul.
  console.log("=== RETRY FAILED USERS WITH ALTERNATIVE MODELS ===\n");
  
  // Model alternatif (gratis) yang dicoba bergantian.
  const alternativeModels = [
    "google/gemma-4-31b-it:free",  // Model 1
    "google/gemma-4-26b-a4b-it:free",  // Model 2
    "cohere/north-mini-code:free",  // Model 3
    "inclusionai/ling-3.0-flash:free",  // Model 4
  ];

  // User 008: Cloud Architect
  console.log("--- Retrying user008 (Cloud Architect) ---");
  // Ambil data user008.
  const user008 = await getUserData("user008");
  // Lowongan cloud (j8).
  const cloudJob = JOB_POOL.find(j => j.id === "j8");
  // Lowongan data analyst (j5), tidak dipakai setelahnya.
  const dataAnalystJob = JOB_POOL.find(j => j.id === "j5");
  
  // Coba tiap model berurutan.
  for (const model of alternativeModels) {
    // Cetak model yang dicoba.
    console.log(`\nTrying model: ${model}`);
    // Panggil AI dengan model itu.
    const result = await callAIWithModel(user008, cloudJob, model);
    // Skor ada:
    if (result.matchScore !== undefined) {
      // Cetak skor.
      console.log(`  ? Cloud Architect @ Telkom: ${result.matchScore} (${result.latencyMs}ms)`);
      // Berhenti mencoba model lain.
      break;
    // Kalau tidak:
    } else {
      // Cetak galat.
      console.log(`  ? Error: ${result.error}`);
    }
  }
  
  // User 010: QA Engineer
  console.log("\n--- Retrying user010 (QA Engineer) ---");
  // Ambil data user010.
  const user010 = await getUserData("user010");
  // Lowongan QA (j10).
  const qaJob = JOB_POOL.find(j => j.id === "j10");
  
  // Coba tiap model berurutan.
  for (const model of alternativeModels) {
    // Cetak model yang dicoba.
    console.log(`\nTrying model: ${model}`);
    // Panggil AI dengan model itu.
    const result = await callAIWithModel(user010, qaJob, model);
    // Skor ada:
    if (result.matchScore !== undefined) {
      // Cetak skor.
      console.log(`  ? QA Engineer @ Tokopedia: ${result.matchScore} (${result.latencyMs}ms)`);
      // Berhenti mencoba model lain.
      break;
    // Kalau tidak:
    } else {
      // Cetak galat.
      console.log(`  ? Error: ${result.error}`);
    }
  }
}
// callAIWithModel: seperti callAI, tetapi model dipilih pemanggil dan prompt tanpa deskripsi lowongan.
async function callAIWithModel(userData, job, model) {
  // Prompt sistem sama seperti di callAI.
  const sys = `You are an expert Indonesian career assistant. Analyze candidate-job match. Respond with ONLY valid JSON.`;
  // Prompt pengguna: data lowongan dan kandidat, minta JSON yang sama.
  const userPrompt = `JOB\nTitle: ${job.title}\nCompany: ${job.company}\nRequirements: ${JSON.stringify(job.requirements)}\n\nCANDIDATE\nName: ${userData.profile?.full_name || "-"}\nCurrent title: ${userData.profile?.current_title || "-"}\nSkills: ${userData.skills.join(", ") || "-"}\n\nReturn JSON: {"matchScore":0-100,"acceptancePotential":0-100,"tailoredSkills":["..."],"skillGaps":["..."],"aiNotes":"1-3 kalimat Bahasa Indonesia"}`;

  // Catat waktu mulai.
  const t0 = Date.now();
  // POST ke OpenRouter.
  const resp = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",  // Metode POST
    // Header permintaan.
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,  // Autentikasi Bearer dengan kunci OpenRouter (rahasia)
      "Content-Type": "application/json",  // Badan berupa JSON
      "HTTP-Referer": "https://applify.id",  // Asal aplikasi
      "X-Title": "Applify UAT-retry",  // Nama aplikasi untuk statistik OpenRouter
    },
    // Badan permintaan.
    body: JSON.stringify({
      model: model,  // Model dipilih oleh pemanggil
      // Daftar pesan percakapan.
      messages: [
        { role: "system", content: sys },  // Pesan sistem (aturan)
        { role: "user", content: userPrompt },  // Pesan pengguna (isi tugas)
      ],
      temperature: 0.6,  // Suhu 0.6
      max_tokens: 800,  // Batas panjang jawaban 800 token
    }),
  });

  // Lama panggilan dalam milidetik.
  const ms = Date.now() - t0;
  // Status 429: kena batas laju.
  if (resp.status === 429) return { error: "rate-limited" };
  // Status 404: model tidak ditemukan.
  if (resp.status === 404) return { error: "model not found" };
  // Status lain yang bukan 2xx:
  if (!resp.ok) {
    // Baca badan galat (abaikan bila gagal).
    const t = await resp.text().catch(() => "");
    // Kembalikan 200 karakter pertama.
    return { error: `HTTP ${resp.status}: ${String(t).slice(0, 200)}` };
  }

  // Baca badan JSON.
  const j = await resp.json();
  // Ambil teks jawaban model.
  const content = j.choices?.[0]?.message?.content ?? "";
  // try: urai jawaban sebagai JSON.
  try {
    // Buang pagar kode markdown lalu urai sebagai JSON.
    const parsed = JSON.parse(content.replace(/```(?:json)?/gi, "").trim());
    // Berhasil: kembalikan model, latensi, dan isi JSON.
    return { modelUsed: j.model || model, latencyMs: ms, ...parsed };
  // JSON rusak:
  } catch {
    // Kembalikan 500 karakter pertama teks mentah.
    return { modelUsed: j.model || model, latencyMs: ms, raw: content.slice(0, 500) };
  }
}
