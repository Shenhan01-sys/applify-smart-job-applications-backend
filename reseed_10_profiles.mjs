#!/usr/bin/env node
// ============================================================================
// Applify — Reseed 10 Dummy User Profiles
// ============================================================================
// Hanya meng-upsert tabel `profiles` untuk user001-010
// (data skills/work/edu/settings/subscriptions sudah ada).
// ============================================================================

// Skrip bantu UAT, bukan bagian aplikasi di production. MENULIS (upsert) tabel profiles dan user_automation_settings milik 10 pengguna dummy user001 sampai user010; dijalankan lewat run_reseed.ps1.
// Impor pembuat klien Supabase.
import { createClient } from "@supabase/supabase-js";
// randomUUID diimpor tetapi tidak dipakai di file ini.
import { randomUUID } from "node:crypto";

// Alamat proyek Supabase dari env.
const SUPABASE_URL = process.env.SUPABASE_URL;
// Kunci service role dari env.
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
// Kata sandi uji tetap (konstanta ini tidak dipakai di bawah).
const PASSWORD = "DummyPass123!";

// Tanpa URL atau kunci:
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  // Cetak petunjuk.
  console.error("Set SUPABASE_URL & SUPABASE_SERVICE_ROLE_KEY dulu.");
  // Keluar dengan kode 1.
  process.exit(1);
}

// Klien admin tanpa sesi tersimpan.
const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },  // Tanpa sesi tersimpan dan tanpa penyegaran token
});

// Sepuluh nama untuk sepuluh pengguna.
const NAMES = ["Siti","Budi","Agus","Dewi","Rizky","Putri","Andi","Rina","Yoga","Maya"];
// Sepuluh kota untuk sepuluh pengguna.
const CITIES = ["Jakarta","Bandung","Surabaya","Yogyakarta","Semarang","Bekasi","Tangerang","Depok","Medan","Makassar"];

// Copy PROFESSIONS from seed_100_users.mjs (subset 10)
const PROFESSIONS = [
  { title: "Frontend Engineer", industry: "Teknologi", degree: "Ilmu Komputer", skills: ["React","TypeScript","CSS","JavaScript","Tailwind"], keywords: ["frontend","react","typescript","web"] },  // Frontend Engineer
  { title: "Backend Engineer", industry: "Teknologi", degree: "Ilmu Komputer", skills: ["Node.js","Go","PostgreSQL","Redis","Docker"], keywords: ["backend","golang","nodejs","api"] },  // Backend Engineer
  { title: "Full-Stack Developer", industry: "Teknologi", degree: "Teknik Informatika", skills: ["JavaScript","React","Node.js","MongoDB","Docker"], keywords: ["full-stack","web developer","javascript"] },  // Full-Stack Developer
  { title: "Data Scientist", industry: "Data & AI", degree: "Statistika", skills: ["Python","Machine Learning","SQL","Pandas","Statistics"], keywords: ["data scientist","machine learning","python"] },  // Data Scientist
  { title: "Data Analyst", industry: "Data & AI", degree: "Manajemen Informatika", skills: ["SQL","Excel","Tableau","Python","Power BI"], keywords: ["data analyst","sql","business intelligence"] },  // Data Analyst
  { title: "DevOps Engineer", industry: "Teknologi", degree: "Teknik Informatika", skills: ["Docker","Kubernetes","AWS","CI/CD","Terraform"], keywords: ["devops","kubernetes","aws"] },  // DevOps Engineer
  { title: "Cybersecurity Analyst", industry: "Keamanan Siber", degree: "Informatika", skills: ["OSINT","Ethical Hacking","Network Security","SIEM","Python"], keywords: ["cybersecurity","ethical hacking","siem"] },  // Cybersecurity Analyst
  { title: "Cloud Architect", industry: "Teknologi", degree: "Teknik Informatika", skills: ["AWS","Azure","GCP","Microservices","Terraform"], keywords: ["cloud","aws","azure","gcp"] },  // Cloud Architect
  { title: "Mobile Developer", industry: "Teknologi", degree: "Informatika", skills: ["Flutter","React Native","Swift","Kotlin","REST API"], keywords: ["mobile","flutter","react native"] },  // Mobile Developer
  { title: "QA Engineer", industry: "Teknologi", degree: "Informatika", skills: ["Automation Testing","Jest","CI/CD","Selenium","Playwright"], keywords: ["qa","testing","automation"] },  // QA Engineer
];

// pick: ambil satu elemen acak (tidak dipakai di bawah).
function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

// reseed: upsert profil dan pengaturan untuk 10 pengguna.
async function reseed() {
  // Cetak info.
  console.log("Meng-upsert profiles untuk 10 dummy user...\n");
  // Penghitung berhasil dan gagal.
  let ok = 0, fail = 0;

  // Untuk pengguna ke-1 sampai ke-10:
  for (let i = 0; i < 10; i++) {
    // Email urut: user001@example.com dan seterusnya.
    const email = `user${String(i + 1).padStart(3, '0')}@example.com`;
    // Nama menurut urutan.
    const name = NAMES[i];
    // Kota menurut urutan.
    const city = CITIES[i];
    // Profesi menurut urutan.
    const prof = PROFESSIONS[i];

    // Cari auth user
    const { data: authUsers } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000, email });
    // Saring pengguna dengan email persis.
    const authUser = authUsers?.users?.find(u => u.email === email);
    // Tidak ditemukan:
    if (!authUser) {
      // Cetak peringatan.
      console.warn(`skip ${email}: Auth user tidak ditemukan`);
      // Hitung gagal.
      fail++;
      // Lanjut ke pengguna berikutnya.
      continue;
    }

    // Id pengguna.
    const userId = authUser.id;
    // Skill dari profesi.
    const skills = prof.skills;

    // Upsert profiles — use ONLY columns that exist in LIVE DB
    // (live DB differs from canonical schema.sql: has skills/preferred_platforms/resume_url, but NOT headline/summary)
    // Padanan SQL: INSERT INTO profiles (...) VALUES (...) ON CONFLICT (id) DO UPDATE ... (upsert).
    const { error: profileError } = await admin.from("profiles").upsert({
      id: userId,  // Id sama dengan id pengguna Auth
      full_name: name,  // Nama
      current_title: prof.title,  // Jabatan
      experience_years: 2 + Math.floor(Math.random() * 8),  // Tahun pengalaman acak 2 sampai 9
      location: city,  // Kota
      phone: `0812-${Math.floor(1000 + Math.random() * 9000)}-${Math.floor(1000 + Math.random() * 9000)}`,  // Nomor telepon dummy
      linkedin_url: `https://linkedin.com/in/${name.toLowerCase().replace(/ /g, "-")}`,  // URL LinkedIn dummy
      portfolio_url: `https://${name.toLowerCase().replace(/ /g, "")}.github.io`,  // URL portofolio dummy
      resume_url: `https://example.com/resume/${email.split('@')[0]}.pdf`,  // URL CV dummy
      skills: skills,  // Skill
      preferred_platforms: ["LinkedIn", "JobStreet", "Kalibrr"],  // Platform pilihan
      avatar_url: null,  // Tanpa foto
    }, { onConflict: "id" });  // Konflik diselesaikan pada kolom id

    // Gagal upsert:
    if (profileError) {
      // Cetak galat.
      console.warn(`  profiles ${email}: ${profileError.message}`);
      // Hitung gagal.
      fail++;
    // Berhasil:
    } else {
      // Cetak OK.
      console.log(`  profiles ${email}: OK (${prof.title})`);
      // Hitung berhasil.
      ok++;
    }

    // Upsert user_automation_settings (pastikan ada)
    // Cek dulu apakah row sudah ada
    const { data: existingSettings } = await admin.from("user_automation_settings").select("*").eq("user_id", userId).maybeSingle();
    // Padanan SQL: SELECT * FROM user_automation_settings WHERE user_id = :id LIMIT 1.
    if (existingSettings) {
      // Baris sudah ada:
      const { error: settingsError } = await admin.from("user_automation_settings").update({
        // Padanan SQL: UPDATE user_automation_settings SET ... WHERE user_id = :id.
        first_name: name.split(" ")[0],
        last_name: name.split(" ").slice(1).join(" ") || name,  // Nama depan
        current_city: city,  // Nama belakang
        country: "Indonesia",  // Kota saat ini
        search_location: "Indonesia",  // Negara
        search_keywords: prof.keywords || [prof.title.toLowerCase()],  // Lokasi pencarian
        desired_salary: 5000000 + Math.floor(Math.random() * 13) * 1000000,  // Kata kunci pencarian
        notice_period: 30,  // Gaji yang diinginkan acak
        pause_before_submit: true,  // Masa pemberitahuan 30 hari
        ai_provider: "openrouter",  // Jeda sebelum kirim aktif (persetujuan manual)
        ai_model: "openai/gpt-oss-20b:free",  // Penyedia AI
      }).eq("user_id", userId);  // Model AI gratis
      // Galat update:
      if (settingsError) {
        // Cetak peringatan.
        console.warn(`  settings ${email}: ${settingsError.message}`);
      }
    // Baris belum ada:
    } else {
      // Padanan SQL: INSERT INTO user_automation_settings (...) VALUES (...).
      const { error: settingsError } = await admin.from("user_automation_settings").insert({
        user_id: userId,  // Pemilik
        first_name: name.split(" ")[0],  // Nama depan
        last_name: name.split(" ").slice(1).join(" ") || name,  // Nama belakang
        current_city: city,  // Kota saat ini
        country: "Indonesia",  // Negara
        search_location: "Indonesia",  // Lokasi pencarian
        search_keywords: prof.keywords || [prof.title.toLowerCase()],  // Kata kunci pencarian
        desired_salary: 5000000 + Math.floor(Math.random() * 13) * 1000000,  // Gaji yang diinginkan acak
        notice_period: 30,  // Masa pemberitahuan 30 hari
        pause_before_submit: true,  // Jeda sebelum kirim aktif (persetujuan manual)
        ai_provider: "openrouter",  // Penyedia AI
        ai_model: "openai/gpt-oss-20b:free",  // Model AI gratis
      });
      // Galat insert:
      if (settingsError) {
        // Cetak peringatan.
        console.warn(`  settings ${email}: ${settingsError.message}`);
      }
    }
  }

  // Cetak ringkasan berhasil dan gagal.
  console.log(`\nSelesai. OK: ${ok}, FAIL: ${fail}`);
}

// Jalankan reseed(); galat dicetak dan keluar dengan kode 1.
reseed().catch(e => { console.error(e); process.exit(1); });
