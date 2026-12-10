// Impor pembuat konfigurasi infrastruktur-sebagai-kode Railway: defineRailway (pembungkus), project (proyek), service (layanan).
import { defineRailway, project, service } from "railway/iac";
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "backend";
// Fungsi yang mendefinisikan isi proyek Railway.
export default defineRailway(() => {
  // Satu layanan bernama "backend".
  const backend = service("backend", {
    // Build memakai Dockerfile di folder ini (lingkungan build V3).
    build: { buildEnvironment: "V3", builder: "DOCKERFILE", dockerfilePath: "Dockerfile" },
    // Railway memanggil GET /health; layanan dianggap sehat bila membalas sukses.
    healthcheck: "/health",
    // Batas tunggu healthcheck 60 detik.
    healthcheckTimeout: 60,
    // Satu replika di region sfo.
    replicas: { "sfo": 1 },
  });

  // Proyek bernama applify-uat.
  return project("applify-uat", {
    // Variabel dan rahasia tidak dikelola dari berkas ini (diisi di dashboard Railway).
    variables: { managed: false },
    // Layanan yang dikelola berkas ini: backend.
    resources: [backend],
  });
});
