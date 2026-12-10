#!/usr/bin/env node
// ============================================================================
// Applify — Test API Form Filling untuk 10 Dummy Users
// Skrip bantu UAT, bukan bagian aplikasi di production. Memanggil OpenRouter sungguhan lalu MENULIS baris ai_applications (draf) dan approval_requests (pending) untuk 10 pengguna dummy. Penulisan dilakukan langsung ke tabel lewat klien admin (melewati API backend dan RLS), jadi hanya meniru hasil alur nyata.
import { createClient } from "@supabase/supabase-js";
// appendFileSync: menambah teks ke berkas (dipakai menulis log).
import { readFileSync, appendFileSync } from "node:fs";
// join dan dirname: menyusun dan memotong path.
import { join, dirname } from "node:path";
// fileURLToPath: URL modul menjadi path berkas.
import { fileURLToPath } from "node:url";

// Folder tempat skrip ini berada.
const __dirname = dirname(fileURLToPath(import.meta.url));
// Berkas log di folder ini.
const STAGE = join(__dirname, "test_10users_apply.log");
// Simpan console.log asli.
const __origLog = console.log.bind(console);
// Ganti console.log: cetak seperti biasa dan juga tambahkan ke berkas log (galat penulisan log diabaikan).
console.log = (...a) => { __origLog(...a); try { appendFileSync(STAGE, a.map(String).join(" ") + "\n"); } catch {} };

// loadEnv: baca berkas .env sederhana menjadi objek.
function loadEnv(p) {
  // Objek hasil.
  const o = {};
  // Pecah isi berkas per baris.
  for (const ln of readFileSync(p, "utf8").split(/\r?\n/)) {
    // Cocokkan baris NAMA=NILAI.
    const m = ln.match(/^([A-Z_]+)=(.*)$/);
    // Simpan nilai tanpa spasi dan tanpa tanda kutip di ujung.
    if (m) o[m[1]] = m[2].trim().replace(/^"(.*)"$/, "$1");
  }
  // Kembalikan objek env.
  return o;
}

// Muat env milik worker.
const env = loadEnv(join(__dirname, "..", "worker", ".env"));
// Alamat Supabase.
const SUPABASE_URL = env.SUPABASE_URL;
// Kunci service role (rahasia, dari berkas env).
const SERVICE_ROLE = env.SUPABASE_SERVICE_ROLE_KEY;
// Kunci OpenRouter (rahasia, dari berkas env).
const OPENROUTER_API_KEY = env.OPENROUTER_API_KEY;
// Tiga model gratis yang dicoba berurutan.
const FREE_MODELS = ["openai/gpt-oss-20b:free", "google/gemma-4-26b-a4b-it:free", "google/gemma-4-31b-it:free"];

// Klien admin Supabase.
const admin = createClient(SUPABASE_URL, SERVICE_ROLE, {
  auth: { persistSession: false, autoRefreshToken: false },  // Tanpa sesi tersimpan dan tanpa penyegaran token
});

// getUserData: data satu pengguna.
async function getUserData(emailPrefix) {
  // Ambil pengguna Auth lewat admin API.
  const { data: authUsers } = await admin.auth.admin.listUsers({
    page: 1, perPage: 1000, email: `${emailPrefix}@example.com`,  // Halaman, jumlah, dan filter email (dugaan: filter email tidak dikenali, jadi disaring lagi di bawah)
  });
  // Saring pengguna dengan email persis.
  const authUser = authUsers?.users?.find((u) => u.email === `${emailPrefix}@example.com`);
  // Tidak ada: null.
  if (!authUser) return null;

  // Id pengguna.
  const userId = authUser.id;
  // Ambil profil dan skill secara paralel.
  const [profileRes, skillsRes] = await Promise.all([
    admin.from("profiles").select("*").eq("id", userId).single(),  // Padanan SQL: SELECT * FROM profiles WHERE id = :id (satu baris)
    admin.from("user_skills").select("name").eq("user_id", userId),  // SELECT name FROM user_skills WHERE user_id = :id
  ]);

  // Kembalikan data gabungan.
  return {
    userId,  // Id pengguna
    profile: profileRes.data,  // Profil
    skills: (skillsRes.data || []).map((s) => s.name),  // Nama skill
  };
}

// fetchJobsFromDB: ambil lowongan aktif.
async function fetchJobsFromDB() {
  // Padanan SQL: SELECT * FROM jobs WHERE status = 'active' LIMIT 20.
  const { data, error } = await admin.from("jobs").select("*").eq("status", "active").limit(20);
  // Galat: lempar.
  if (error) throw new Error("jobs select: " + error.message);
  // Kembalikan daftar (kosong bila null).
  return data || [];
}

// findJobForProfile: pilih lowongan yang judulnya memuat jabatan profil.
function findJobForProfile(jobs, profileTitle) {
  // Jabatan dalam huruf kecil.
  const titleLower = profileTitle?.toLowerCase() || "";
  // Pakai lowongan yang judulnya memuat jabatan; kalau tidak ada, lowongan pertama.
  return jobs.find((j) => j.title.toLowerCase().includes(titleLower)) || jobs[0];
}

// generateAI: minta model menulis lamaran dalam JSON.
async function generateAI(userData, job) {
  // Prompt sistem: peran model dan keharusan membalas hanya JSON.
  const sys = `You are an expert Indonesian career assistant. Generate a job application. Respond with ONLY valid JSON.`;
  // Prompt pengguna: data lowongan, data kandidat, dan bentuk JSON yang diminta.
  const userPrompt = `JOB\nTitle: ${job.title}\nCompany: ${job.company}\nDescription: ${job.description || "-"}\nRequirements: ${JSON.stringify(job.requirements || [])}\n\nCANDIDATE\nName: ${userData.profile?.full_name || "-"}\nCurrent title: ${userData.profile?.current_title || "-"}\nSkills: ${userData.skills.join(", ") || "-"}\n\nReturn JSON: {"coverLetter":"250-400 word cover letter in Indonesian","matchScore":0-100,"tailoredSkills":["..."],"skillGaps":["..."],"aiNotes":"1-3 kalimat"}`;

  // Coba tiap model berurutan.
  for (const modelName of FREE_MODELS) {
    // Dua percobaan per model.
    for (let attempt = 1; attempt <= 2; attempt++) {
      // Cetak model dan nomor percobaan.
      console.log(`  Trying ${modelName} (attempt ${attempt}/2)...`);

      // Penampung respons HTTP.
      let resp;
      // try: panggil API.
      try {
        // POST ke OpenRouter (API chat completions).
        resp = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",  // Metode POST
          // Header permintaan.
          headers: {
            Authorization: `Bearer ${OPENROUTER_API_KEY}`,  // Autentikasi Bearer dengan kunci OpenRouter (rahasia)
            "Content-Type": "application/json",  // Badan berupa JSON
            "HTTP-Referer": "https://applify.id",  // Asal aplikasi
            "X-Title": "Applify UAT-10users-api",  // Nama aplikasi untuk statistik
          },
          // Badan permintaan.
          body: JSON.stringify({
            model: modelName,  // Model yang sedang dicoba
            messages: [{ role: "system", content: sys }, { role: "user", content: userPrompt }],  // Pesan sistem dan pesan pengguna
            temperature: 0.6,  // Suhu 0.6
            max_tokens: 800,  // Batas panjang jawaban 800 token
          }),
        });
      // catch: galat jaringan.
      } catch (e) {
        // Cetak galat.
        console.log(`    fetch error: ${e.message}`);
        // Ulangi (percobaan berikutnya).
        continue;
      }

      // 429: kena batas laju, ulangi.
      if (resp.status === 429) { console.log("    rate-limited"); continue; }
      // 404: model tidak ada, pindah ke model berikutnya.
      if (resp.status === 404) { console.log("    model not found"); break; }
      // Status lain yang bukan 2xx:
      if (!resp.ok) {
        // Baca badan galat.
        const t = await resp.text().catch(() => "");
        // Cetak 100 karakter pertama.
        console.log(`    HTTP ${resp.status}: ${String(t).slice(0, 100)}`);
        // Ulangi.
        continue;
      }

      // Baca badan JSON.
      const j = await resp.json();
      // Teks jawaban model.
      const content = j.choices?.[0]?.message?.content ?? "";
      // try: urai JSON.
      try {
        // Buang pagar kode markdown lalu urai sebagai JSON.
        const parsed = JSON.parse(content.replace(/```(?:json)?/gi, "").trim());
        // Dianggap valid bila ada matchScore.
        if (parsed.matchScore !== undefined) {
          // Cetak.
          console.log(`    got valid JSON from ${modelName}`);
          // Kembalikan model dan isi JSON.
          return { modelUsed: modelName, ...parsed };
        }
      // JSON gagal diurai:
      } catch {
        // Cetak percobaan gagal.
        console.log(`    JSON parse failed (${attempt}/2)`);
      }
    }
  }

  // Semua model gagal: pakai nilai bawaan.
  console.log("    Using defaults (all models failed)");
  // Kembalikan hasil bawaan.
  return {
    modelUsed: "default",  // Penanda model bawaan
    matchScore: 0,  // Skor 0
    acceptancePotential: 0,  // Potensi 0
    coverLetter: `[Auto-generated placeholder for ${job.title} @ ${job.company}]`,  // Surat lamaran pengganti
    tailoredSkills: userData.skills.slice(0, 3),  // Tiga skill pertama pengguna
    skillGaps: [],  // Tanpa kesenjangan skill
    aiNotes: "AI generation gagal setelah retry semua model.",  // Catatan kegagalan AI
  };
}

// submitApplication: tulis dua baris untuk satu pengguna.
async function submitApplication(userId, job, aiResult) {
  // Padanan SQL: INSERT INTO ai_applications (...) VALUES (...) RETURNING id.
  const { data: app, error: e1 } = await admin.from("ai_applications").insert({
    user_id: userId,  // Pemilik
    job_id: job.id,  // Lowongan
    optimized_cv: { summary: aiResult.aiNotes ?? "", highlighted_skills: aiResult.tailoredSkills ?? [] },  // CV teroptimasi
    cover_letter: aiResult.coverLetter ?? "",  // Surat lamaran
    tailored_skills: aiResult.tailoredSkills ?? [],  // Skill yang disesuaikan
    ai_notes: aiResult.aiNotes ?? "",  // Catatan AI
    status: "draft",  // Status draf
  }).select("id").single();  // Ambil id baris baru

  // Gagal: lempar galat.
  if (e1) throw new Error("insert ai_applications: " + e1.message);

  // Kedaluwarsa satu jam dari sekarang.
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  // Padanan SQL: INSERT INTO approval_requests (...) VALUES (...) RETURNING id.
  const { data: appr, error: e2 } = await admin.from("approval_requests").insert({
    user_id: userId,  // Pemilik
    job_id: job.id,  // Lowongan
    job_title: job.title,  // Judul lowongan
    company: job.company,  // Perusahaan
    platform: "web",  // Platform web
    cover_letter: aiResult.coverLetter ?? "",  // Surat lamaran
    answers: [{ question: "tailoredSkills", answer: JSON.stringify(aiResult.tailoredSkills ?? []), confidence: 0.8, needs_review: false }],  // Satu kartu jawaban berisi skill
    status: "pending",  // Status pending (menunggu persetujuan)
    expires_at: expiresAt,  // Waktu kedaluwarsa
  }).select("id").single();  // Ambil id baris baru

  // Gagal: lempar galat.
  if (e2) throw new Error("insert approval_requests: " + e2.message);

    // Kembalikan id kedua baris.
    return { appId: app.id, approvalId: appr.id };
}

// run: uji 10 pengguna.
async function run() {
  // Cetak judul.
  console.log("=== TEST API FORM FILLING: 10 USERS ===\n");
  // Cetak info.
  console.log("Fetching jobs from database...");
  // Ambil lowongan aktif.
  const jobs = await fetchJobsFromDB();
  // Cetak jumlah lowongan.
  console.log(`Found ${jobs.length} active jobs in DB\n`);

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
      console.log("  ❌ User not found");
      // Lanjut ke pengguna berikutnya.
      continue;
    }

    // Cetak jabatan.
    console.log(`  Profile: ${userData.profile?.current_title || "N/A"}`);
    // Cetak skill.
    console.log(`  Skills: ${userData.skills.join(", ")}`);

    // Pilih lowongan.
    const job = findJobForProfile(jobs, userData.profile?.current_title);
    // Tidak ada lowongan:
    if (!job) {
      // Cetak pesan.
      console.log("  ⚠️ No job found");
      // Lanjut.
      continue;
    }

    // Cetak lowongan terpilih.
    console.log(`  Job: ${job.title} @ ${job.company} (id: ${job.id})`);
    // Cetak info.
    console.log("  Generating AI cover letter...");
    // Minta AI menulis lamaran.
    const aiResult = await generateAI(userData, job);
    // Hasil berisi galat:
    if (aiResult.error) {
      // Cetak galat.
      console.log(`  ❌ AI error: ${aiResult.error}`);
      // Lanjut.
      continue;
    }

    // Cetak skor dan model.
    console.log(`  matchScore: ${aiResult.matchScore} | model: ${aiResult.modelUsed}`);
    // Cetak info.
    console.log("  Submitting application (API)...");
    // try: tulis ke database.
    try {
      // Tulis ai_applications dan approval_requests.
      const ids = await submitApplication(userData.userId, job, aiResult);
      // Cetak id aplikasi (draf).
      console.log(`  ✅ ai_applications: ${ids.appId} (draft)`);
      // Cetak id persetujuan (pending).
      console.log(`  ✅ approval_requests: ${ids.approvalId} (pending)`);
      // Catat sukses.
      results.push({ user: prefix, status: "success" });
    // catch: galat saat menulis.
    } catch (e) {
      // Cetak galat.
      console.log(`  ❌ Submit error: ${e.message}`);
      // Catat gagal.
      results.push({ user: prefix, status: "error", error: e.message });
    }
  }

  // Cetak ringkasan.
  console.log("\n\n=== SUMMARY ===");
  // Hitung yang sukses.
  const successCount = results.filter((r) => r.status === "success").length;
  // Cetak total pengguna.
  console.log(`Total users tested: ${results.length}`);
  // Cetak jumlah sukses.
  console.log(`Success: ${successCount}`);
  // Cetak jumlah gagal.
  console.log(`Failed: ${results.length - successCount}`);

  // Semua sukses:
  if (successCount === results.length) {
    // Cetak pesan sukses.
    console.log("\n🎉 SEMUA USER BERHASIL SUBMIT APLIKASI (via API)");
  }
}

// Jalankan run(); galat tak tertangani dicetak dan keluar dengan kode 1.
run().catch((e) => { console.error(e); process.exit(1); });


