#!/usr/bin/env node
// UJI 1 USER — "lihat apa yang terjadi".
// Mensimulasikan edge function generate-application utk 1 user (Rizky, Frontend)
// vs 1 lowongan (Gojek). Memakai kunci dari project/worker/.env.
// Skrip bantu UAT, bukan bagian aplikasi di production. Memanggil OpenRouter sungguhan (butuh kunci dari worker/.env) untuk satu pengguna dan satu lowongan; hanya membaca tabel jobs.
import { createClient } from "@supabase/supabase-js";
// readFileSync: baca berkas teks (.env worker).
import { readFileSync } from "node:fs";
// join dan dirname: menyusun dan memotong path.
import { join, dirname } from "node:path";
// fileURLToPath: URL modul menjadi path berkas.
import { fileURLToPath } from "node:url";

// Folder skrip ini.
const __dirname = dirname(fileURLToPath(import.meta.url));
// Path ke worker/.env.
const WORKER_ENV_PATH = join(__dirname, "..", "worker", ".env");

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
// Muat env worker.
const env = loadEnv(WORKER_ENV_PATH);
// Alamat Supabase.
const SUPABASE_URL = env.SUPABASE_URL;
// Kunci service role (rahasia).
const SERVICE_ROLE = env.SUPABASE_SERVICE_ROLE_KEY;
// Kunci OpenRouter (rahasia).
const OPENROUTER_API_KEY = env.OPENROUTER_API_KEY;
// Model gratis yang dicoba berurutan.
const FREE_MODELS = [
  "google/gemma-4-31b-it:free",  // Model 1
  "openai/gpt-oss-20b:free",  // Model 2
  "google/gemma-4-26b-a4b-it:free",  // Model 3
  "cohere/north-mini-code:free",  // Model 4
  "inclusionai/ling-3.0-flash:free",  // Model 5
];

// Cetak judul bagian env.
console.log("=== ENV (dari worker/.env) ===");
// Cetak alamat Supabase.
console.log("SUPABASE_URL:", SUPABASE_URL);
// Cetak panjang dan 6 karakter awal kunci service role (bukan isi lengkap).
console.log("SERVICE_ROLE len:", (SERVICE_ROLE || "").length, "prefix:", (SERVICE_ROLE || "").slice(0, 6) + "...");
// Cetak panjang dan 6 karakter awal kunci OpenRouter (bukan isi lengkap).
console.log("OPENROUTER len:", (OPENROUTER_API_KEY || "").length, "prefix:", (OPENROUTER_API_KEY || "").slice(0, 6) + "...");
// Baris kosong.
console.log("");

// Data 1 user (Rizky) + 1 job (Gojek)
// Profil pengguna uji (data buatan).
const profile = { full_name: "Rizky Pratama", current_title: "Frontend Engineer", experience_years: 5, skills: ["React","TypeScript","TanStack","PWA","Testing"] };
// Satu pengalaman kerja uji.
const work = [{ role_title: "Senior Frontend Engineer", company_name: "PT Fintech Maju Indonesia", description: "React + TanStack + PWA untuk 2 juta MAU; LCP 3.4s->1.1s." }];
// Satu lowongan uji (Gojek).
const job = { title: "Senior Frontend Engineer", company: "Gojek", location: "Jakarta", description: "Membangun & memimpin frontend Gojek (React, TypeScript, performa tinggi). Fokus Core Web Vitals & arsitektur skalabel.", requirements: ["5+ tahun React/TypeScript","Skalabilitas frontend","Core Web Vitals","Kepemimpinan teknis"] };
// Nada surat lamaran.
const tone = "professional";

// checkSupabase: cek apakah database bisa dihubungi dan tabel jobs ada.
async function checkSupabase() {
  // Tanpa URL atau kunci yang wajar: lewati tes.
  if (!SUPABASE_URL || !SERVICE_ROLE || SERVICE_ROLE.length < 20) { console.log("A) SUPABASE: service role key kosong/placeholder -> lewati tes DB."); return; }
  // Klien admin tanpa sesi tersimpan.
  const admin = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false } });
  // Padanan SQL: SELECT id FROM jobs LIMIT 1.
  const { data, error } = await admin.from("jobs").select("id").limit(1);
  // Galat:
  if (error) {
    // Cetak pesan galat.
    console.log("A) SUPABASE jobs.select error:", error.message);
    // Pesan tentang tabel tidak ada: skema belum diterapkan.
    if (/does not exist|schema/i.test(error.message)) console.log("   -> Schema BELUM di-apply. Jalankan schema.sql + rpc.sql di Supabase SQL Editor dulu.");
    // Pesan tentang kunci atau izin: kunci bermasalah.
    else if (/JWT|apikey|auth|permission/i.test(error.message)) console.log("   -> Key/autentikasi bermasalah (service role key mungkin placeholder).");
    // Selesai.
    return;
  }
  // Cetak hasil sukses.
  console.log("A) SUPABASE OK - tabel `jobs` ada, baris minimal:", (data?.length ?? 0));
}

// callAI: panggil OpenRouter untuk satu pengguna dan satu lowongan.
async function callAI() {
  // Kunci kosong atau terlalu pendek: AI tidak bisa dipanggil.
  if (!OPENROUTER_API_KEY || OPENROUTER_API_KEY.length < 30) {
    // Cetak pesan.
    console.log("B) OPENROUTER: key kosong/placeholder -> AI tidak bisa dipanggil.");
    // Cetak petunjuk.
    console.log("   Set OPENROUTER_API_KEY asli di worker/.env (format 'sk-or-v1-...').");
    // Selesai.
    return;
  }
  // Skill digabung dengan koma.
  const skillList = profile.skills.join(", ");
  // Daftar pengalaman jadi teks poin.
  const workList = work.map((w) => `- ${w.role_title} @ ${w.company_name}: ${w.description ?? ""}`).join("\n");
  // Prompt sistem: peran, tugas analisis dan penulisan surat, balasan JSON.
  const sys = `You are an expert Indonesian career assistant for "Applify". Analyze the candidate-job match and write a tailored, ATS-friendly cover letter. Respond with ONLY a valid JSON object (no markdown, no code fences).`;
  // Prompt pengguna: lowongan, kandidat, dan bentuk JSON yang diminta.
  const userPrompt = `JOB\nTitle: ${job.title}\nCompany: ${job.company}\nLocation: ${job.location ?? "-"}\nDescription: ${job.description ?? ""}\nRequirements: ${JSON.stringify(job.requirements ?? [])}\n\nCANDIDATE\nName: ${profile.full_name}\nCurrent title: ${profile.current_title}\nExperience years: ${profile.experience_years}\nSkills: ${skillList}\nRecent experience:\n${workList}\n\nTONE: ${tone}\n\nReturn JSON exactly in this shape:\n{"coverLetter":"250-400 word cover letter","matchScore":0-100,"acceptancePotential":0-100,"tailoredSkills":["..."],"skillGaps":["..."],"aiNotes":"strategi 1-3 kalimat Bahasa Indonesia"}`;

  // Coba tiap model berurutan.
  for (const model of FREE_MODELS) {
    // Cetak model yang dipanggil.
    console.log("B) Memanggil OpenRouter:", model, "...");
    // Catat waktu mulai.
    const t0 = Date.now();
    // Penampung respons.
    let resp;
    // try: panggil API.
    try {
      // POST ke OpenRouter (API chat completions).
      resp = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",  // Metode POST
        headers: { Authorization: `Bearer ${OPENROUTER_API_KEY}`, "Content-Type": "application/json", "HTTP-Referer": "https://applify.id", "X-Title": "Applify UAT-1user" },  // Header: autentikasi Bearer (rahasia), JSON, asal, dan nama aplikasi
        body: JSON.stringify({ model, messages: [{ role: "system", content: sys }, { role: "user", content: userPrompt }], temperature: 0.6, max_tokens: 1600 }),  // Badan: model, pesan sistem dan pengguna, suhu 0.6, maksimum 1600 token
      });
    // Galat jaringan: cetak lalu coba model berikutnya.
    } catch (e) { console.log("   fetch error:", e.message); continue; }
    // Lama panggilan.
    const ms = Date.now() - t0;
    // Cetak status HTTP dan lama.
    console.log("   HTTP", resp.status, `(${ms}ms)`);
    // 429: kena batas laju; model berikutnya.
    if (resp.status === 429) { console.log("   -> 429 rate-limited, coba model berikutnya..."); continue; }
    // 404: nama model tidak ada; model berikutnya.
    if (resp.status === 404) { console.log("   -> 404 slug tidak ditemukan, coba berikutnya..."); continue; }
    // Status lain yang bukan 2xx: cetak badan galat (300 karakter) dan petunjuk untuk 401.
    if (!resp.ok) { const t = await resp.text().catch(()=> ""); console.log("   GAGAL:", String(t).slice(0,300)); if (resp.status===401){console.log("   -> 401: API key tidak valid.");return;} continue; }
    // Baca JSON.
    const j = await resp.json();
    // Teks jawaban model.
    const content = j.choices?.[0]?.message?.content ?? "";
    // Hasil urai JSON.
    let parsed = null;
    // Buang pagar kode markdown lalu urai; galat diabaikan.
    try { parsed = JSON.parse(content.replace(/```(?:json)?/gi, "").trim()); } catch { /* ignore */ }
    // Cetak judul hasil.
    console.log("\n=== HASIL AI UNTUK 1 USER (Rizky -> Gojek) ===");
    // Bila JSON valid:
    if (parsed) {
      console.log("modelUsed           :", j.model || model);  // Model yang menjawab
      console.log("matchScore          :", parsed.matchScore);  // Skor kecocokan
      console.log("acceptancePotential :", parsed.acceptancePotential);  // Potensi diterima
      console.log("tailoredSkills      :", JSON.stringify(parsed.tailoredSkills));  // Skill yang disesuaikan
      console.log("skillGaps           :", JSON.stringify(parsed.skillGaps));  // Kesenjangan skill
      console.log("aiNotes             :", parsed.aiNotes);  // Catatan AI
      // Cetak surat lamaran (1200 karakter pertama).
      console.log("\n--- coverLetter ---\n" + (parsed.coverLetter || "").slice(0, 1200));
    // Kalau tidak valid:
    } else {
      // Cetak model dan penanda.
      console.log("modelUsed:", j.model || model, "(AI tidak mengembalikan JSON valid. Raw):");
      // Cetak teks mentah (1500 karakter).
      console.log(content.slice(0, 1500));
    }
    return; // sukses / selesai setelah model pertama yang merespons
  }
  // Semua model gagal atau kena batas laju.
  console.log("B) Semua model free kena rate-limit/gagal. Coba lagi nanti atau pakai model berbayar.");
}

// Fungsi utama yang langsung dijalankan.
(async () => {
  // Cek Supabase; galat dicetak.
  try { await checkSupabase(); } catch (e) { console.log("A) error:", e.message); }
  // Baris kosong.
  console.log("");
  // Panggil AI; galat dicetak.
  try { await callAI(); } catch (e) { console.log("B) error:", e.message); }
})();

