# Deploying Mu(syr)ic Server on Google Cloud Run + Cloudflare R2

Arsitektur ini memindahkan seluruh egress audio/cover/lirik ke **Cloudflare R2** (\$0 egress, bucket private `musyric-media`, lifecycle rule hapus otomatis objek `media/` setelah 14 hari sambil menyimpan `engine/` secara permanen). Compute berjalan di Cloud Run menggunakan `deploy/server.Dockerfile` yang sama, dan database memakai PostgreSQL eksternal gratis (Neon atau Supabase).

## Prasyarat (sekali saja)

1. **Bucket R2 `musyric-media` (sudah aktif di APAC, private):**
   - Rule 1: `abort-incomplete-multipart-7d` (prefix `""`, 7 hari)
   - Rule 2: `expire-media-relay-14d` (prefix `media/`, 14 hari)
   - Endpoint: `https://9bf226020d42fd6544b4d6f51807c160.r2.cloudflarestorage.com`
2. **Buat R2 API Token (di Cloudflare Dashboard > R2 > Manage R2 API Tokens):**
   - Permission: **Object Read & Write**
   - Scope: **Apply to specific buckets only -> `musyric-media`**
   - Simpan `Access Key ID` (`S3_ACCESS_KEY_ID`) dan `Secret Access Key` (`S3_SECRET_ACCESS_KEY`) hanya di secret manager / Cloud Run env (jangan pernah masuk repo git).
3. **Database PostgreSQL gratis (Neon atau Supabase):**
   - Buat database baru dan salin `DATABASE_URL`.
   - Jalankan migrasi sekali dari image server:
     ```sh
     docker run --rm -e DB_PROVIDER=postgresql -e DATABASE_URL="$DATABASE_URL" ghcr.io/ridhuandev/musyric-server:sha-<12> migrate
     ```
4. **Siapkan Cloud Run service:**
   - Image: `ghcr.io/ridhuandev/musyric-server:sha-<12>` (atau build dari `deploy/server.Dockerfile`).
   - Region free tier: `us-central1`, `us-east1`, atau `us-west1`.
   - Memory: `1Gi` (atau `2Gi` bila tersedia), CPU: `1`, Port: `8080`, `--max-instances=1`, `--timeout=900`.
   - Env vars: salin dari [env.example.yaml](./env.example.yaml) dan isi secret (`DATABASE_URL`, `JWT_SECRET`, `REGISTRATION_INVITE_CODE`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`).
   - **Catatan Starter Tier (tanpa billing):** CPU di-throttle saat tidak ada HTTP request aktif (`--no-cpu-boost`), jadi unduhan album latar bisa melambat bila aplikasi tidak sedang membuka halaman Unduhan.
5. **Hubungkan APK Android:**
   - Karena URL berubah ke `*.run.app` / `*.cloud.run`, arahkan `VITE_MUSYRIC_SERVER` pada secret build Android ke URL Cloud Run baru (atau pengguna cukup mengetik URL server baru di layar Login).
   - Koleksi lagu offline yang sudah tersimpan di HP **tetap aman** karena `syncLibrary` tidak lagi menghapus file lokal secara otomatis berdasarkan selisih daftar server.

## Mode Default Tetap Aman
Untuk VPS Docker Swarm / lokal, biarkan `MUSIC_OBJECT_STORAGE=local` (default), sehingga tidak ada perubahan perilaku.
