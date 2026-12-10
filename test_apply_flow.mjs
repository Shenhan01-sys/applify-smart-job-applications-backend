#!/usr/bin/env node
// Phase 3 Langkah 1 — Uji alur end-to-end TANPA browser (hemat RAM).
//   public.jobs -> baca profil -> AI draf -> simpan ai_applications(draft) + approval_requests(pending/HITL)
// Skrip bantu UAT, bukan bagian aplikasi di production. Meniru alur tanpa browser: ambil lowongan, ambil atau buat pengguna uji, minta AI (OpenRouter) menulis draf, lalu MENULIS baris ai_applications (draf) dan approval_requests (pending).
import { createClient } from "@supabase/supabase-js";
// readFileSync dan appendFileSync: baca .env dan tambah baris ke log.
import { readFileSync, appendFileSync } from "node:fs";
// join dan dirname: menyusun dan memotong path.
import { join, dirname } from "node:path";
// fileURLToPath: URL modul menjadi path berkas.
import { fileURLToPath } from "node:url";

// Folder skrip ini.
const __dirname = dirname(fileURLToPath(import.meta.url));
// Berkas log phase3_stage.log di folder ini.
const STAGE = join(__dirname, "phase3_stage.log");
// Tulis semua console.log juga ke file (supaya terlihat walau proses di-timeout)
const __origLog = console.log.bind(console);
// Ganti console.log: cetak seperti biasa dan tambahkan ke berkas log (galat penulisan log diabaikan).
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
// Daftar model gratis yang dicoba berurutan.
const FREE_MODELS = ["openai/gpt-oss-20b:free","google/gemma-4-31b-it:free","google/gemma-4-26b-a4b-it:free","cohere/north-mini-code:free","inclusionai/ling-3.0-flash:free"];

// Tanpa URL atau kunci yang wajar:
if (!SUPABASE_URL || !SERVICE_ROLE || SERVICE_ROLE.length < 20) {
  // Cetak galat dan keluar dengan kode 1.
  console.error("SUPABASE service role key kosong/placeholder di worker/.env"); process.exit(1);
}
// Klien admin Supabase tanpa sesi tersimpan.
const admin = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false } });

// Fallback profil bila tabel profiles kosong (user belum di-seed)
const FALLBACK_PROFILE = {
  // Id profil cadangan (tidak dipakai sebagai id pengguna sungguhan).
  id: "00000000-0000-4000-8000-000000000001",
  // Nama, jabatan, dan lama pengalaman profil cadangan.
  full_name: "Rizky Pratama", current_title: "Frontend Engineer", experience_years: 5,
  // Skill profil cadangan.
  skills: ["React","TypeScript","TanStack","PWA","Testing"],
};
const FALLBACK_WORK = [{ role_title: "Senior Frontend Engineer", company_name: "PT Fintech Maju Indonesia", description: "React + TanStack + PWA untuk 2 juta MAU; LCP 3.4s->1.1s." }];

// fetchJob: ambil satu lowongan aktif.
async function fetchJob() {
  // Padanan SQL: SELECT * FROM jobs WHERE status = 'active' LIMIT 5.
  const { data, error } = await admin.from("jobs").select("*").eq("status","active").limit(5);
  // Galat: lempar.
  if (error) throw new Error("jobs.select: " + error.message);
  // Tidak ada lowongan: lempar dengan petunjuk menjalankan seed.
  if (!data || data.length === 0) throw new Error("Tidak ada job aktif di public.jobs. Jalankan seed_100_users.mjs atau insert job manual.");
  // Kembalikan lowongan pertama.
  return data[0];
}

// fetchProfile: ambil profil pertama beserta skill dan pengalaman (fungsi ini tidak dipanggil di bawah).
async function fetchProfile() {
  // Coba profil asli + skill + work_experiences
  // Padanan SQL: SELECT * FROM profiles LIMIT 1.
  const { data: prof } = await admin.from("profiles").select("*").limit(1);
  // Ada profil:
  if (prof && prof.length > 0) {
    // Profil pertama.
    const p = prof[0];
    // Ambil skill dan pengalaman secara paralel.
    const [{ data: skills }, { data: work }] = await Promise.all([
      admin.from("user_skills").select("name").eq("user_id", p.id).limit(10),  // SELECT name FROM user_skills WHERE user_id = :id LIMIT 10
      admin.from("work_experiences").select("role_title,company_name,description").eq("user_id", p.id).limit(3),  // SELECT role_title, company_name, description FROM work_experiences WHERE user_id = :id LIMIT 3
    ]);
    // Kembalikan data profil.
    return {
      id: p.id,  // Id
      full_name: p.full_name, current_title: p.current_title, experience_years: p.experience_years,  // Nama, jabatan, dan lama pengalaman
      skills: (skills || []).map((s) => s.name),  // Nama skill
      work: work || [],  // Pengalaman
      isReal: true,  // Penanda data nyata
    };
  }
  // Tidak ada profil: kembalikan profil cadangan.
  return { ...FALLBACK_PROFILE, work: FALLBACK_WORK, isReal: false };
}

// ensureUser: pastikan ada pengguna uji.
async function ensureUser() {
  // Padanan SQL: SELECT * FROM profiles LIMIT 1.
  const { data: prof } = await admin.from("profiles").select("*").limit(1);
  // Ada profil:
  if (prof && prof.length > 0) {
    // Profil pertama.
    const p = prof[0];
    // Ambil skill dan pengalaman secara paralel.
    const [{ data: skills }, { data: work }] = await Promise.all([
      admin.from("user_skills").select("name").eq("user_id", p.id).limit(10),  // SELECT name FROM user_skills WHERE user_id = :id LIMIT 10
      admin.from("work_experiences").select("role_title,company_name,description").eq("user_id", p.id).limit(3),  // SELECT role_title, company_name, description FROM work_experiences WHERE user_id = :id LIMIT 3
    ]);
    // Kembalikan data gabungan.
    return { id: p.id, full_name: p.full_name, current_title: p.current_title, experience_years: p.experience_years, skills: (skills||[]).map(s=>s.name), work: work||[], isReal: true, source: "existing profile" };
  }
  // Buat test user (FK ai_applications.user_id -> auth.users butuh user asli)
  // Email unik per-run agar createUser selalu sukses (tanpa listUsers yang lambat).
  // Email unik per putaran (memakai cap waktu) supaya pembuatan pengguna selalu berhasil.
  const email = `test_apply_flow_${Date.now()}@example.com`;
  // Buat pengguna Auth uji lewat admin API (email terkonfirmasi).
  const { data: created } = await admin.auth.admin.createUser({ email, password: "TestPass123!", email_confirm: true, user_metadata: { full_name: "Rizky Pratama" } });
  // Gagal: lempar.
  if (!created?.user) throw new Error("Gagal membuat test user");
  // Id pengguna baru.
  const userId = created.user.id;
  // Upsert profil pengguna uji.
  await admin.from("profiles").upsert({ id: userId, full_name: "Rizky Pratama", current_title: "Frontend Engineer", experience_years: 5, location: "Jakarta" });
  // Hapus skill lama pengguna (DELETE FROM user_skills WHERE user_id = :id).
  await admin.from("user_skills").delete().eq("user_id", userId);
  // Untuk tiap skill uji:
  for (const s of ["React","TypeScript","TanStack","PWA","Testing"]) {
    // INSERT INTO user_skills (...) VALUES (...) dengan kategori technical dan tingkat 4.
    await admin.from("user_skills").insert({ user_id: userId, name: s, category: "technical", proficiency_level: 4 });
  }
  // Kembalikan data pengguna uji.
  return { id: userId, full_name: "Rizky Pratama", current_title: "Frontend Engineer", experience_years: 5, skills: ["React","TypeScript","TanStack","PWA","Testing"], work: FALLBACK_WORK, isReal: true, source: "new test user" };
}

// buildPrompt: susun prompt sistem dan pengguna.
function buildPrompt(profile, job) {
  // Skill digabung dengan koma.
  const skillList = (profile.skills || []).join(", ");
  // Pengalaman jadi teks poin.
  const workList = (profile.work || []).map((w) => `- ${w.role_title} @ ${w.company_name}: ${w.description ?? ""}`).join("\n");
  // Prompt sistem: peran model, tugas analisis dan penulisan surat, balasan JSON.
  const sys = `You are an expert Indonesian career assistant for "Applify". Analyze the candidate-job match and write a tailored, ATS-friendly cover letter. Respond with ONLY a valid JSON object (no markdown, no code fences).`;
  // Prompt pengguna: lowongan, kandidat, dan bentuk JSON yang diminta.
  const userPrompt = `JOB\nTitle: ${job.title}\nCompany: ${job.company}\nLocation: ${job.location ?? "-"}\nDescription: ${job.description ?? ""}\nRequirements: ${JSON.stringify(job.requirements ?? [])}\n\nCANDIDATE\nName: ${profile.full_name}\nCurrent title: ${profile.current_title}\nExperience years: ${profile.experience_years}\nSkills: ${skillList}\nRecent experience:\n${workList}\n\nTONE: professional\n\nReturn JSON exactly in this shape:\n{"coverLetter":"250-400 word cover letter","matchScore":0-100,"acceptancePotential":0-100,"tailoredSkills":["..."],"skillGaps":["..."],"aiNotes":"strategi 1-3 kalimat Bahasa Indonesia"}`;
  // Kembalikan kedua prompt.
  return { sys, userPrompt };
}

// callAI: coba model satu per satu sampai ada jawaban.
async function callAI(profile, job) {
  // Ambil prompt.
  const { sys, userPrompt } = buildPrompt(profile, job);
  // Untuk tiap model:
  for (const model of FREE_MODELS) {
    // Cetak model tanpa baris baru.
    process.stdout.write("  AI " + model + " ... ");
    // Catat waktu mulai.
    const t0 = Date.now();
    // Penampung respons.
    let resp;
    // try: panggil API.
    try {
      // AbortController untuk membatalkan permintaan yang terlalu lama.
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), 15000); // hindari hang
      // POST ke OpenRouter (API chat completions).
      resp = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",  // Metode POST
        headers: { Authorization: `Bearer ${OPENROUTER_API_KEY}`, "Content-Type": "application/json", "HTTP-Referer": "https://applify.id", "X-Title": "Applify Phase3" },  // Header: autentikasi Bearer (rahasia), JSON, asal, dan nama aplikasi
        body: JSON.stringify({ model, messages: [{ role: "system", content: sys }, { role: "user", content: userPrompt }], temperature: 0.6, max_tokens: 1600 }),  // Badan: model, pesan sistem dan pengguna, suhu, dan batas token
        signal: ctrl.signal,  // Sinyal pembatalan
      });
      // Batalkan timer karena jawaban sudah datang.
      clearTimeout(to);
    // Galat atau pembatalan: cetak dan coba model berikutnya.
    } catch (e) { console.error("   fetch abort:", e.name, e.message); continue; }
    // Lama panggilan.
    const ms = Date.now() - t0;
    // Cetak status HTTP dan lama.
    console.log("HTTP " + resp.status + " (" + ms + "ms)");
    // 429 atau 404: model berikutnya.
    if (resp.status === 429 || resp.status === 404) continue;
    // Status lain yang bukan 2xx: cetak badan galat; untuk 401 hentikan dan kembalikan null.
    if (!resp.ok) { const t = await resp.text().catch(()=> ""); console.log("   GAGAL:", String(t).slice(0,200)); if (resp.status===401) return null; continue; }
    // Baca JSON.
    const j = await resp.json();
    // Teks jawaban model.
    const content = j.choices?.[0]?.message?.content ?? "";
    // Hasil urai JSON.
    let parsed = null;
    // Buang pagar kode markdown lalu urai; galat diabaikan.
    try { parsed = JSON.parse(content.replace(/```(?:json)?/gi, "").trim()); } catch { /* ignore */ }
    // Kembalikan hasil urai, teks mentah, model, dan lama.
    return { parsed, raw: content, modelUsed: j.model || model, ms };
  }
  // Semua model gagal: null.
  return null;
}

// persist: tulis dua baris ke database.
async function persist(userId, job, parsed, modelUsed, ms) {
  // 1) Simpan draf AI
  // Padanan SQL: INSERT INTO ai_applications (...) VALUES (...) RETURNING id.
  const { data: app, error: e1 } = await admin.from("ai_applications").insert({
    user_id: userId,  // Pemilik
    job_id: job.id,  // Lowongan
    optimized_cv: { summary: parsed.aiNotes ?? "", highlighted_skills: parsed.tailoredSkills ?? [] },  // CV teroptimasi
    cover_letter: parsed.coverLetter ?? "",  // Surat lamaran
    tailored_skills: parsed.tailoredSkills ?? [],  // Skill yang disesuaikan
    ai_notes: parsed.aiNotes ?? "",  // Catatan AI
    status: "draft",  // Status draf
  }).select("id").single();  // Ambil id baris baru
  // Gagal: lempar.
  if (e1) throw new Error("insert ai_applications: " + e1.message);

  // 2) Buat antrian HITL (approval_requests) - berlaku 1 jam
  // Kedaluwarsa satu jam dari sekarang.
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  // Padanan SQL: INSERT INTO approval_requests (...) VALUES (...) RETURNING id.
  const { data: appr, error: e2 } = await admin.from("approval_requests").insert({
    user_id: userId,  // Pemilik
    job_id: job.id,  // Lowongan
    job_title: job.title,  // Judul lowongan
    company: job.company,  // Perusahaan
    platform: job.platform_source ?? "web",  // Platform sumber lowongan, atau web
    cover_letter: parsed.coverLetter ?? "",  // Surat lamaran
    answers: [{ question: "tailoredSkills", answer: JSON.stringify(parsed.tailoredSkills ?? []), confidence: 0.8, needs_review: false }],  // Satu kartu jawaban berisi skill
    status: "pending",  // Status pending (menunggu persetujuan)
    expires_at: expiresAt,  // Waktu kedaluwarsa
  }).select("id").single();  // Ambil id baris baru
  // Gagal: lempar.
  if (e2) throw new Error("insert approval_requests: " + e2.message);

  // Kembalikan id kedua baris.
  return { appId: app.id, approvalId: appr.id };
}

// Fungsi utama yang langsung dijalankan.
(async () => {
  // Cetak judul.
  console.log("=== Phase 3 Langkah 1: alur end-to-end (TANPA browser) ===\n");
  // Langkah 1: ambil pengguna.
  console.log("1) Ambil user...");
  // Ambil atau buat pengguna uji.
  const u = await ensureUser();
  // Cetak pengguna.
  console.log("   user:", u.full_name, "| id:", u.id, "| source:", u.source, "| skills:", JSON.stringify(u.skills));

  // Langkah 2: ambil lowongan.
  console.log("\n2) Ambil job dari public.jobs...");
  // Ambil lowongan aktif.
  const job = await fetchJob();
  // Cetak lowongan.
  console.log("   job:", job.title, "@", job.company, "| id:", job.id, "| platform:", job.platform_source);

  // Langkah 3: AI menulis draf.
  console.log("\n3) AI buat draf (OpenRouter)...");
  // Tanpa kunci OpenRouter yang wajar: lewati AI dan selesai.
  if (!OPENROUTER_API_KEY || OPENROUTER_API_KEY.length < 30) { console.log("   OPENROUTER key kosong -> skip AI. Set di worker/.env."); return; }
  // Panggil AI.
  const ai = await callAI(u, job);
  // Semua model gagal: selesai.
  if (!ai) { console.log("   Semua model free gagal/rate-limit. Coba lagi nanti."); return; }
  // Cetak model dan lama.
  console.log("   modelUsed:", ai.modelUsed, "| waktu:", ai.ms + "ms");
  // JSON tidak valid: cetak teks mentah lalu selesai.
  if (!ai.parsed) { console.log("   AI tidak mengembalikan JSON valid. Raw:\n" + ai.raw.slice(0, 800)); return; }
  // Cetak skor.
  console.log("   matchScore:", ai.parsed.matchScore, "| acceptancePotential:", ai.parsed.acceptancePotential);
  // Cetak skill yang disesuaikan.
  console.log("   tailoredSkills:", JSON.stringify(ai.parsed.tailoredSkills));
  // Cetak kesenjangan skill.
  console.log("   skillGaps:", JSON.stringify(ai.parsed.skillGaps));
  // Cetak catatan AI.
  console.log("   aiNotes:", ai.parsed.aiNotes);

  // Langkah 4: simpan ke database.
  console.log("\n4) Simpan ke DB (ai_applications + approval_requests)...");
  // try: tulis ke database.
  try {
    // Tulis ai_applications dan approval_requests.
    const ids = await persist(u.id, job, ai.parsed, ai.modelUsed, ai.ms);
    // Cetak id aplikasi (draf).
    console.log("   ✓ ai_applications id :", ids.appId, "(status: draft)");
    // Cetak id persetujuan (pending, menunggu manusia).
    console.log("   ✓ approval_requests id:", ids.approvalId, "(status: pending -> HITL)");
  // Gagal menyimpan: cetak galat lalu selesai.
  } catch (e) { console.log("   ✗ persist gagal:", e.message); return; }

  // Cetak ringkasan alur.
  console.log("\n=== RINGKASAN ALUR (tanpa browser) ===");
  // Cetak rantai alur.
  console.log("public.jobs -> baca profil -> AI draf -> ai_applications(draft) + approval_requests(pending)");
  // Cetak status: draf dan antrean tinjauan manusia; belum mengirim lamaran.
  console.log("Status: DRAFT + antrian review manusia (HITL). BELUM auto-apply (perlu worker+agent-browser, langkah 2-3).");
  // Cetak potongan surat lamaran.
  console.log("\n--- coverLetter (potongan) ---\n" + (ai.parsed.coverLetter || "").slice(0, 900));
// Galat fatal: cetak dan keluar dengan kode 1.
})().catch((e) => { console.error("FATAL:", e.message); process.exit(1); });


