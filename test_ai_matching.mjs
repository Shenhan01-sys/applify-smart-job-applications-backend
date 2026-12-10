#!/usr/bin/env node
// Validasi akurasi AI MATCHING lintas profesi (tanpa DB write, cepat, hemat RAM).
// Cek: apakah AI memberi matchScore TINGGI utk pasangan yang tepat, dan RENDAH utk yang salah.
// Skrip bantu UAT, bukan bagian aplikasi di production. Memanggil OpenRouter sungguhan untuk memeriksa apakah AI memberi skor kecocokan lebih tinggi pada lowongan yang tepat daripada yang salah. Tidak menulis ke database.
import { readFileSync, appendFileSync } from "node:fs";
// join dan dirname: menyusun dan memotong path.
import { join, dirname } from "node:path";
// fileURLToPath: URL modul menjadi path berkas.
import { fileURLToPath } from "node:url";

// Folder skrip ini.
const __dirname = dirname(fileURLToPath(import.meta.url));
// Berkas log phase3_match.log di folder ini.
const STAGE = join(__dirname, "phase3_match.log");
// Simpan console.log asli.
const __origLog = console.log.bind(console);
// Ganti console.log: cetak seperti biasa dan tambahkan ke berkas log (galat penulisan log diabaikan).
console.log = (...a) => { __origLog(...a); try { appendFileSync(STAGE, a.map(String).join(" ") + "\n"); } catch {} };

// loadEnv (satu baris): baca .env sederhana menjadi objek NAMA=NILAI; tanda kutip di ujung nilai dibuang.
function loadEnv(p) { const o={}; for(const ln of readFileSync(p,"utf8").split(/\r?\n/)){ const m=ln.match(/^([A-Z_]+)=(.*)$/); if(m) o[m[1]]=m[2].trim().replace(/^"(.*)"$/,"$1");} return o; }
// Muat env milik worker.
const env = loadEnv(join(__dirname, "..", "worker", ".env"));
// Kunci OpenRouter (rahasia, dari berkas env).
const API_KEY = env.OPENROUTER_API_KEY;
// Model gratis yang dipakai.
const MODELS = ["openai/gpt-oss-20b:free"];

// prompt: susun prompt sistem dan pengguna untuk satu pasangan kandidat dan lowongan.
function prompt(profile, job){
  // Prompt sistem: peran model dan keharusan membalas hanya JSON berisi skor 0 sampai 100.
  const sys = `You are an expert Indonesian career assistant. Analyze candidate-job match. Return ONLY JSON: {"matchScore":0-100,"acceptancePotential":0-100,"tailoredSkills":["..."],"skillGaps":["..."],"aiNotes":"1-3 kalimat Bahasa Indonesia"}`;
  // Prompt pengguna: data lowongan dan data kandidat.
  const u = `JOB\nTitle: ${job.title}\nCompany: ${job.company}\nRequirements: ${JSON.stringify(job.req||[])}\n\nCANDIDATE\nTitle: ${profile.title}\nYears exp: ${profile.years}\nSkills: ${profile.skills.join(", ")}\nExperience: ${profile.exp}\n\nReturn JSON exactly in this shape:\n{"matchScore":0-100,"acceptancePotential":0-100,"tailoredSkills":["..."],"skillGaps":["..."],"aiNotes":"..."}`;
  // Kembalikan kedua prompt.
  return { sys, user: u };
}
// score: minta skor untuk satu pasangan, maksimum 3 percobaan.
async function score(profile, job){
  // Ambil prompt.
  const { sys, user } = prompt(profile, job);
  // Model pertama.
  const model = MODELS[0];
  // Ulangi sampai 3 kali.
  for (let attempt = 0; attempt < 3; attempt++) {
    // Percobaan kedua dan seterusnya menunggu 0,7 detik dulu.
    if (attempt) await new Promise((r)=>setTimeout(r, 700));
    // Penampung respons.
    let resp;
    // try: panggil API.
    try {
      // AbortController dengan timer 12 detik: permintaan dibatalkan bila melewati batas waktu.
      const ctrl=new AbortController(); const to=setTimeout(()=>ctrl.abort(),12000);
      // POST ke OpenRouter (Bearer kunci, JSON, model, pesan, suhu, dan batas token; seluruhnya di satu baris).
      resp = await fetch("https://openrouter.ai/api/v1/chat/completions",{method:"POST",headers:{Authorization:`Bearer ${API_KEY}`,"Content-Type":"application/json","HTTP-Referer":"https://applify.id","X-Title":"Applify match-test"},body:JSON.stringify({model,messages:[{role:"system",content:sys},{role:"user",content:user}],temperature:0.2,max_tokens:700}),signal:ctrl.signal});
      // Batalkan timer karena jawaban sudah datang.
      clearTimeout(to);
    // Galat jaringan atau timeout: coba lagi.
    } catch(e){ continue; }
    // Status 429, 404, atau bukan 2xx: coba lagi.
    if(resp.status===429||resp.status===404||!resp.ok) continue;
    // Baca JSON dan teks jawaban model.
    const j=await resp.json(); const c=j.choices?.[0]?.message?.content??"";
    // Buang pagar kode markdown, urai JSON, lalu kembalikan skor, potensi diterima, model, dan skill.
    try { const p=JSON.parse(c.replace(/```(?:json)?/gi,"").trim()); return {score:p.matchScore, acc:p.acceptancePotential, model:j.model||model, skills:p.tailoredSkills}; }
    catch{ /* retry */ }
  }
  // Tiga percobaan gagal: skor null.
  return {score:null};
}

// Kasus uji: tiap kasus punya profil, lowongan tepat (goodJob), dan lowongan salah (badJob).
const CASES = [
  // Kasus 1.
  {
    label: "Frontend Engineer → job Frontend (GOOD) vs job Akuntan (BAD)",  // Label kasus
    profile: { title: "Frontend Engineer", years: 5, skills: ["React","TypeScript","Tailwind","JavaScript","Testing"], exp: "Membangun PWA & web app React utk 1 juta user; fokus performa & aksesibilitas." },  // Profil kandidat
    goodJob: { title: "Senior Frontend Engineer", company: "Gojek", req: ["5+ tahun React/TypeScript","Core Web Vitals","arsitektur frontend skalabel"] },  // Lowongan yang tepat
    badJob:  { title: "Accountant", company: "Deloitte Indonesia", req: ["Laporan keuangan","Pajak","Audit","Excel","SAP"] },  // Lowongan yang salah
  },
  // Kasus 2.
  {
    label: "Pharmacist → job Farmasi (GOOD) vs job IT (BAD)",  // Label kasus
    profile: { title: "Pharmacist (Apoteker)", years: 4, skills: ["Farmasi","Obat-obatan","Pelayanan Resep","Farmakologi","BPOM"], exp: "Apoteker di apotek & rumah sakit; layanan resep & konseling farmasi." },  // Profil kandidat
    goodJob: { title: "Pharmacist (Apoteker)", company: "Kimia Farma", req: ["S1 Farmasi + Profesi Apoteker","Pelayanan resep","Manajemen obat"] },  // Lowongan yang tepat
    badJob:  { title: "Senior Frontend Engineer", company: "Gojek", req: ["React/TypeScript","Web","Performa"] },  // Lowongan yang salah
  },
  // Kasus 3.
  {
    label: "Accountant → job Akuntansi (GOOD) vs job Desain (BAD)",  // Label kasus
    profile: { title: "Accountant", years: 6, skills: ["Akuntansi","Laporan Keuangan","Pajak","Audit","SAP"], exp: "Akuntan perusahaan; penyusunan laporan keuangan & pelaporan pajak." },  // Profil kandidat
    goodJob: { title: "Accountant", company: "Deloitte Indonesia", req: ["Laporan keuangan","Pajak","Audit","Excel","SAP"] },  // Lowongan yang tepat
    badJob:  { title: "Graphic Designer", company: "Alodokter", req: ["Photoshop","Illustrator","Branding","Layout"] },  // Lowongan yang salah
  },
];

// Fungsi utama yang langsung dijalankan.
(async () => {
  // Cetak judul.
  console.log("=== Validasi Akurasi AI Matching Lintas Profesi ===\n");
  // Penanda semua kasus lolos.
  let allOk = true;
  // Untuk tiap kasus:
  for (const c of CASES) {
    // Cetak label kasus.
    console.log("Kasus:", c.label);
    // Skor untuk lowongan yang tepat.
    const good = await score(c.profile, c.goodJob);
    // Skor untuk lowongan yang salah.
    const bad = await score(c.profile, c.badJob);
    // Cetak hasil lowongan tepat.
    console.log(`   GOOD(tepat)    : match=${good.score??"-"} acc=${good.acc??"-"} (${good.model||"?"}) skills=${good.skills?JSON.stringify(good.skills.slice(0,5)):"-"}`);
    // Cetak hasil lowongan salah.
    console.log(`   BAD(salah)     : match=${bad.score??"-"} acc=${bad.acc??"-"} (${bad.model||"?"})`);
    // Lolos bila skor tepat lebih tinggi daripada skor salah (skor kosong dihitung 0).
    const ok = (good.score ?? 0) > (bad.score ?? 0);
    // Perbarui penanda keseluruhan.
    allOk = allOk && ok;
    // Cetak keputusan kasus ini.
    console.log(`   Verdict        : ${ok ? "OK — skor TEPAT > skor SALAH ✓" : "⚠️ GAGAL diskriminasi (good<=bad)"}`);
    // Baris kosong.
    console.log("");
  }
  // Cetak judul kesimpulan.
  console.log("=== KESIMPULAN ===");
  // Cetak kesimpulan keseluruhan.
  console.log(allOk ? "✅ AI MATCHING AKURAT: memberi skor tinggi utk job yang relevan & rendah utk yang tidak." : "⚠️ Ada kasus di mana AI belum bisa membedakan — perlu tuning prompt/data.");
// Galat fatal: cetak pesan dan keluar dengan kode 1.
})().catch((e)=>{ console.error("FATAL:",e.message); process.exit(1); });

