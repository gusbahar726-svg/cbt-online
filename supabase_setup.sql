-- =====================================================================
-- SETUP DATABASE SUPABASE UNTUK CBT EXAMBRO SDN 251 PINRANG (CLOUD)
-- Jalankan seluruh isi file ini di menu: SQL Editor -> New Query -> Run
-- =====================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Tabel Pengguna (Admin, Guru, Pengawas, Siswa)
CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  nama TEXT NOT NULL,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'siswa' CHECK (role IN ('admin', 'guru', 'pengawas', 'siswa')),
  kelas TEXT DEFAULT '-',
  active_session_token TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 2. Tabel Bank Soal
CREATE TABLE IF NOT EXISTS banks (
  id BIGSERIAL PRIMARY KEY,
  kode TEXT NOT NULL,
  judul TEXT NOT NULL,
  mapel TEXT NOT NULL,
  kelas TEXT DEFAULT 'Semua',
  guru_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 3. Tabel Soal
CREATE TABLE IF NOT EXISTS questions (
  id BIGSERIAL PRIMARY KEY,
  bank_id BIGINT REFERENCES banks(id) ON DELETE CASCADE,
  jenis TEXT NOT NULL CHECK (jenis IN ('PG', 'PGK', 'BS', 'ISIAN', 'ESSAY')),
  pertanyaan TEXT NOT NULL,
  gambar_url TEXT DEFAULT '',
  opsi JSONB DEFAULT '[]'::jsonb,
  kunci TEXT DEFAULT '',
  poin INTEGER DEFAULT 10
);

-- 4. Tabel Ujian / Jadwal
CREATE TABLE IF NOT EXISTS exams (
  id BIGSERIAL PRIMARY KEY,
  bank_id BIGINT REFERENCES banks(id) ON DELETE CASCADE,
  judul TEXT NOT NULL,
  kelas_target TEXT DEFAULT 'Semua Kelas',
  durasi_menit INTEGER DEFAULT 45,
  token TEXT NOT NULL,
  aktif BOOLEAN DEFAULT FALSE,
  acak_soal BOOLEAN DEFAULT TRUE,
  acak_opsi BOOLEAN DEFAULT TRUE,
  batas_pelanggaran INTEGER DEFAULT 3,
  wajib_exambro BOOLEAN DEFAULT FALSE,
  tampilkan_nilai BOOLEAN DEFAULT TRUE,
  waktu_mulai TIMESTAMPTZ DEFAULT NOW(),
  waktu_selesai TIMESTAMPTZ DEFAULT (NOW() + INTERVAL '30 days'),
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 5. Tabel Sesi Ujian Siswa
CREATE TABLE IF NOT EXISTS sessions (
  id BIGSERIAL PRIMARY KEY,
  exam_id BIGINT REFERENCES exams(id) ON DELETE CASCADE,
  user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
  status TEXT DEFAULT 'mengerjakan' CHECK (status IN ('mengerjakan', 'terkunci', 'selesai')),
  mulai_pada TIMESTAMPTZ DEFAULT NOW(),
  berakhir_pada TIMESTAMPTZ NOT NULL,
  selesai_pada TIMESTAMPTZ,
  jumlah_pelanggaran INTEGER DEFAULT 0,
  extra_menit INTEGER DEFAULT 0,
  answers JSONB DEFAULT '{}'::jsonb,
  nilai_akhir NUMERIC(5,2) DEFAULT 0,
  last_seen_at TIMESTAMPTZ DEFAULT NOW(),
  user_agent TEXT DEFAULT '',
  UNIQUE (exam_id, user_id)
);

-- 6. Tabel Log Pelanggaran
CREATE TABLE IF NOT EXISTS violations (
  id BIGSERIAL PRIMARY KEY,
  exam_id BIGINT REFERENCES exams(id) ON DELETE CASCADE,
  session_id BIGINT REFERENCES sessions(id) ON DELETE CASCADE,
  user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
  user_name TEXT,
  kelas TEXT,
  jenis TEXT,
  detail TEXT,
  timestamp TIMESTAMPTZ DEFAULT NOW()
);

-- Nonaktifkan RLS agar frontend GitHub Pages dapat membaca/menulis via anon key
-- (Catatan: Autentikasi dan validasi peran ditangani di aplikasi CBT)
ALTER TABLE users DISABLE ROW LEVEL SECURITY;
ALTER TABLE banks DISABLE ROW LEVEL SECURITY;
ALTER TABLE questions DISABLE ROW LEVEL SECURITY;
ALTER TABLE exams DISABLE ROW LEVEL SECURITY;
ALTER TABLE sessions DISABLE ROW LEVEL SECURITY;
ALTER TABLE violations DISABLE ROW LEVEL SECURITY;

-- Data Awal (Demo Siap Pakai)
INSERT INTO users (nama, username, password_hash, role, kelas)
VALUES
  ('Administrator Sekolah', 'admin', encode(digest('admin123', 'sha256'), 'hex'), 'admin', '-'),
  ('Ibu Rahmawati (Pengawas)', 'pengawas', encode(digest('pengawas123', 'sha256'), 'hex'), 'pengawas', 'Semua Kelas'),
  ('Budi Santoso', 'siswa1', encode(digest('123456', 'sha256'), 'hex'), 'siswa', '4'),
  ('Siti Aminah', 'siswa2', encode(digest('123456', 'sha256'), 'hex'), 'siswa', '4'),
  ('Ahmad Fauzi', 'siswa3', encode(digest('123456', 'sha256'), 'hex'), 'siswa', '5')
ON CONFLICT (username) DO NOTHING;

DO $$
DECLARE
  v_bank_id BIGINT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM banks WHERE kode = 'MTK-IPA-6') THEN
    INSERT INTO banks (kode, judul, mapel, kelas, guru_id)
    VALUES ('MTK-IPA-6', 'Penilaian Harian Matematika & IPA', 'Matematika & IPA', '4', 1)
    RETURNING id INTO v_bank_id;

    INSERT INTO questions (bank_id, jenis, pertanyaan, opsi, kunci, poin) VALUES
      (v_bank_id, 'PG', 'Hasil dari 125 + 75 x 2 adalah ...', '[{"key":"A","text":"400"},{"key":"B","text":"275"},{"key":"C","text":"250"},{"key":"D","text":"325"}]'::jsonb, 'B', 10),
      (v_bank_id, 'PG', 'Planet yang paling dekat dengan Matahari adalah ...', '[{"key":"A","text":"Venus"},{"key":"B","text":"Bumi"},{"key":"C","text":"Merkurius"},{"key":"D","text":"Mars"}]'::jsonb, 'C', 10),
      (v_bank_id, 'PGK', 'Pilih SEMUA bilangan prima di bawah ini!', '[{"key":"A","text":"2"},{"key":"B","text":"4"},{"key":"C","text":"7"},{"key":"D","text":"9"}]'::jsonb, 'A,C', 15),
      (v_bank_id, 'BS', 'Air mendidih pada suhu 100 derajat Celcius pada tekanan normal.', '[{"key":"B","text":"Benar"},{"key":"S","text":"Salah"}]'::jsonb, 'B', 10),
      (v_bank_id, 'ISIAN', 'Keliling persegi dengan panjang sisi 12 cm adalah ... cm', '[]'::jsonb, '48', 10),
      (v_bank_id, 'ESSAY', 'Jelaskan 2 cara menjaga kebersihan lingkungan sekolah!', '[]'::jsonb, 'Membuang sampah pada tempatnya, melakukan piket kelas, merawat tanaman', 20);

    INSERT INTO exams (bank_id, judul, kelas_target, durasi_menit, token, aktif, acak_soal, acak_opsi, batas_pelanggaran, wajib_exambro, tampilkan_nilai)
    VALUES (v_bank_id, 'Ulangan Harian Matematika & IPA', 'Semua Kelas', 45, 'CBT26A', TRUE, TRUE, TRUE, 3, FALSE, TRUE);
  END IF;
END $$;
