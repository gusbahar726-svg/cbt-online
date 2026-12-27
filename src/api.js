import * as XLSX from 'xlsx';
import mammoth from 'mammoth';
import { supabase } from './supabaseClient.js';
import {
  sha256Hex,
  randomId,
  generateExamToken,
  seededShuffle,
  calculateSessionScore,
  evaluateAnswer,
  suggestEssayScore,
  parseTextQuestions,
  generateSebConfigXml,
  isClassMatch,
  isExambroUserAgent,
} from './utils/cloudHelpers.js';

const TOKEN_KEY = 'cbt_cloud_auth_token';
const USER_KEY = 'cbt_cloud_auth_user';
const OFFLINE_QUEUE_PREFIX = 'cbt_cloud_offline_queue_';

export function getAuthToken() {
  return localStorage.getItem(TOKEN_KEY) || '';
}

export function setAuth(token, user) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
  if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
  else localStorage.removeItem(USER_KEY);
}

export function getStoredUser() {
  try {
    const raw = localStorage.getItem(USER_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function saveOfflineQueue(examId, item) {
  const key = `${OFFLINE_QUEUE_PREFIX}${examId}`;
  try {
    const current = JSON.parse(localStorage.getItem(key) || '{}');
    current[item.questionId] = { ...item, updatedAt: new Date().toISOString() };
    localStorage.setItem(key, JSON.stringify(current));
  } catch { /* ignore */ }
}

export function getOfflineQueue(examId) {
  const key = `${OFFLINE_QUEUE_PREFIX}${examId}`;
  try {
    return Object.values(JSON.parse(localStorage.getItem(key) || '{}'));
  } catch {
    return [];
  }
}

export function clearOfflineQueue(examId) {
  localStorage.removeItem(`${OFFLINE_QUEUE_PREFIX}${examId}`);
}

function parseBody(body) {
  if (!body) return {};
  if (typeof body === 'string') {
    try { return JSON.parse(body); } catch { return {}; }
  }
  return body;
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Convert DB snake_case <-> UI camelCase helpers
const mapQuestion = (q) => ({
  id: q.id,
  bankId: q.bank_id,
  jenis: q.jenis,
  pertanyaan: q.pertanyaan,
  gambarUrl: q.gambar_url || '',
  opsi: Array.isArray(q.opsi) ? q.opsi : [],
  kunci: q.kunci || '',
  poin: Number(q.poin) || 10,
});

const mapExam = (e) => ({
  id: e.id,
  bankId: e.bank_id,
  judul: e.judul,
  kelasTarget: e.kelas_target,
  durasiMenit: e.durasi_menit,
  token: e.token,
  aktif: Boolean(e.aktif),
  acakSoal: Boolean(e.acak_soal),
  acakOpsi: Boolean(e.acak_opsi),
  batasPelanggaran: Number(e.batas_pelanggaran) || 3,
  wajibExambro: Boolean(e.wajib_exambro),
  tampilkanNilai: Boolean(e.tampilkan_nilai),
  waktuMulai: e.waktu_mulai,
  waktuSelesai: e.waktu_selesai,
});

function checkDbErr(error) {
  if (error) {
    throw new Error(error.message || 'Gagal menghubungi database Supabase.');
  }
}

function requireUser() {
  const u = getStoredUser();
  if (!u) throw new Error('Silakan login kembali.');
  return u;
}

/**
 * Drop-in replacement for the Express apiFetch() — talks directly to Supabase!
 */
export async function apiFetch(rawUrl, options = {}) {
  const [pathOnly] = rawUrl.split('?');
  const method = (options.method || 'GET').toUpperCase();
  const body = options.body instanceof FormData ? options.body : parseBody(options.body);

  // ---------------- HEALTH & DASHBOARD ----------------
  if (pathOnly === '/api/health') {
    return { ok: true, time: new Date().toISOString() };
  }

  if (pathOnly === '/api/dashboard-stats') {
    const [{ count: siswa }, { count: banks }, { count: soal }, { count: aktif }, { count: selesai }, { count: pel }] =
      await Promise.all([
        supabase.from('users').select('*', { count: 'exact', head: true }).eq('role', 'siswa'),
        supabase.from('banks').select('*', { count: 'exact', head: true }),
        supabase.from('questions').select('*', { count: 'exact', head: true }),
        supabase.from('exams').select('*', { count: 'exact', head: true }).eq('aktif', true),
        supabase.from('sessions').select('*', { count: 'exact', head: true }).eq('status', 'selesai'),
        supabase.from('violations').select('*', { count: 'exact', head: true }),
      ]);
    return {
      totalSiswa: siswa || 0,
      totalBankSoal: banks || 0,
      totalSoal: soal || 0,
      ujianAktif: aktif || 0,
      totalSesiSelesai: selesai || 0,
      totalPelanggaran: pel || 0,
      schoolName: 'SDN 251 Pinrang (Cloud 24 Jam)',
    };
  }

  // ---------------- AUTH ----------------
  if (pathOnly === '/api/auth/login' && method === 'POST') {
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const examToken = String(body.examToken || '').trim().toUpperCase();
    if (!username || !password) throw new Error('Username/NISN dan password wajib diisi.');

    const { data: rows, error } = await supabase
      .from('users')
      .select('*')
      .ilike('username', username)
      .limit(1);
    checkDbErr(error);
    const user = rows?.[0];
    const hash = await sha256Hex(password);
    if (!user || user.password_hash !== hash) {
      throw new Error('Username atau password salah.');
    }

    let matchedExam = null;
    if (user.role === 'siswa' && examToken) {
      const { data: exRows, error: exErr } = await supabase
        .from('exams')
        .select('*')
        .eq('aktif', true)
        .ilike('token', examToken)
        .limit(1);
      checkDbErr(exErr);
      matchedExam = exRows?.[0];
      if (!matchedExam) throw new Error('Token ujian tidak valid atau ujian belum diaktifkan.');
      if (!isClassMatch(matchedExam.kelas_target, user.kelas)) {
        throw new Error(`Ujian ini khusus untuk kelas ${matchedExam.kelas_target} (kelas Anda: ${user.kelas}).`);
      }
    }

    if (user.role === 'siswa' && user.active_session_token) {
      throw new Error('Akun Anda masih aktif di perangkat lain. Minta Pengawas menekan tombol "Reset" terlebih dahulu.');
    }

    const sid = randomId(12);
    if (user.role === 'siswa') {
      await supabase.from('users').update({ active_session_token: sid }).eq('id', user.id);
    }

    return {
      token: `${user.id}.${sid}`,
      user: { id: user.id, nama: user.nama, username: user.username, role: user.role, kelas: user.kelas },
      examId: matchedExam ? matchedExam.id : null,
    };
  }

  if (pathOnly === '/api/auth/logout' && method === 'POST') {
    const u = getStoredUser();
    if (u && u.role === 'siswa') {
      await supabase.from('users').update({ active_session_token: null }).eq('id', u.id);
    }
    return { ok: true };
  }

  if (pathOnly === '/api/auth/me') {
    const u = requireUser();
    const { data, error } = await supabase.from('users').select('id,nama,username,role,kelas,active_session_token').eq('id', u.id).single();
    if (error || !data) throw new Error('Sesi berakhir.');
    const localTok = getAuthToken().split('.')[1];
    if (data.role === 'siswa' && data.active_session_token && localTok && data.active_session_token !== localTok) {
      throw new Error('Akun login di perangkat lain.');
    }
    return { user: { id: data.id, nama: data.nama, username: data.username, role: data.role, kelas: data.kelas } };
  }

  // ---------------- USERS ----------------
  if (pathOnly === '/api/users' && method === 'GET') {
    const { data, error } = await supabase.from('users').select('id,nama,username,role,kelas,active_session_token,created_at').order('id');
    checkDbErr(error);
    return {
      users: (data || []).map((u) => ({
        id: u.id, nama: u.nama, username: u.username, role: u.role, kelas: u.kelas,
        isOnline: Boolean(u.active_session_token), createdAt: u.created_at,
      })),
    };
  }

  if (pathOnly === '/api/users' && method === 'POST') {
    const hash = await sha256Hex(body.password || '123456');
    const { data, error } = await supabase.from('users').insert({
      nama: String(body.nama || '').trim(),
      username: String(body.username || '').trim(),
      password_hash: hash,
      role: body.role || 'siswa',
      kelas: String(body.kelas || '-').trim(),
    }).select('id,nama,username,role,kelas').single();
    checkDbErr(error);
    return { user: data };
  }

  const userResetMatch = pathOnly.match(/^\/api\/users\/(\d+)\/reset-login$/);
  if (userResetMatch && method === 'POST') {
    const { error } = await supabase.from('users').update({ active_session_token: null }).eq('id', Number(userResetMatch[1]));
    checkDbErr(error);
    return { ok: true };
  }

  const userIdMatch = pathOnly.match(/^\/api\/users\/(\d+)$/);
  if (userIdMatch && method === 'DELETE') {
    const { error } = await supabase.from('users').delete().eq('id', Number(userIdMatch[1]));
    checkDbErr(error);
    return { ok: true };
  }

  if (pathOnly === '/api/users/import/excel' && method === 'POST') {
    const file = body.get('file');
    const buf = await file.arrayBuffer();
    const wb = XLSX.read(buf, { type: 'array' });
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
    let imported = 0;
    let skipped = 0;
    for (const row of rows) {
      const nama = String(row.nama || row.Nama || row.NAMA || '').trim();
      const username = String(row.username || row.Username || row.NISN || row.nisn || '').trim();
      const password = String(row.password || row.Password || '123456').trim();
      const kelas = String(row.kelas || row.Kelas || '-').trim();
      const rawRole = String(row.role || row.Role || 'siswa').trim().toLowerCase();
      const role = ['admin', 'guru', 'pengawas', 'siswa'].includes(rawRole) ? rawRole : 'siswa';
      if (!nama || !username) { skipped++; continue; }
      const hash = await sha256Hex(password || '123456');
      const { error } = await supabase.from('users').insert({ nama, username, password_hash: hash, role, kelas });
      if (error) skipped++; else imported++;
    }
    return { ok: true, imported, skipped };
  }

  // ---------------- BANKS & QUESTIONS ----------------
  if (pathOnly === '/api/banks' && method === 'GET') {
    const [{ data: banks, error: bErr }, { data: qs, error: qErr }] = await Promise.all([
      supabase.from('banks').select('*').order('id', { ascending: false }),
      supabase.from('questions').select('bank_id,poin'),
    ]);
    checkDbErr(bErr || qErr);
    return {
      banks: (banks || []).map((b) => {
        const items = (qs || []).filter((q) => q.bank_id === b.id);
        return {
          ...b,
          totalSoal: items.length,
          totalPoin: items.reduce((s, q) => s + (Number(q.poin) || 0), 0),
        };
      }),
    };
  }

  if (pathOnly === '/api/banks' && method === 'POST') {
    const u = requireUser();
    const { data, error } = await supabase.from('banks').insert({
      kode: String(body.kode || `BS-${Date.now().toString().slice(-4)}`).toUpperCase(),
      judul: String(body.judul || '').trim(),
      mapel: String(body.mapel || '').trim(),
      kelas: String(body.kelas || 'Semua').trim(),
      guru_id: u.id,
    }).select().single();
    checkDbErr(error);
    return { bank: { ...data, totalSoal: 0, totalPoin: 0 } };
  }

  if (pathOnly === '/api/banks/upload-image' && method === 'POST') {
    const file = body.get('image');
    const dataUrl = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = reject;
      r.readAsDataURL(file);
    });
    return { url: dataUrl };
  }

  if (pathOnly === '/api/banks/parse/excel' && method === 'POST') {
    const file = body.get('file');
    const buf = await file.arrayBuffer();
    const wb = XLSX.read(buf, { type: 'array' });
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
    const parsed = [];
    const errors = [];
    rows.forEach((row, idx) => {
      const getCol = (...keys) => {
        for (const k of keys) {
          for (const rk of Object.keys(row)) {
            if (rk.trim().toLowerCase() === k.toLowerCase()) return row[rk];
          }
        }
        return '';
      };
      const pertanyaan = String(getCol('pertanyaan', 'soal', 'question')).trim();
      if (!pertanyaan) return;
      let jenis = String(getCol('jenis', 'tipe', 'type') || 'PG').trim().toUpperCase();
      if (jenis === 'URAIAN') jenis = 'ESSAY';
      if (!['PG', 'PGK', 'BS', 'ISIAN', 'ESSAY'].includes(jenis)) jenis = 'PG';
      const opsi = [];
      [['A', 'opsi_a'], ['B', 'opsi_b'], ['C', 'opsi_c'], ['D', 'opsi_d'], ['E', 'opsi_e']].forEach(([k, col]) => {
        const text = String(getCol(col, k) ?? '').trim();
        if (text) opsi.push({ key: k, text });
      });
      let kunci = String(getCol('kunci', 'jawaban', 'kunci_jawaban', 'key')).trim().toUpperCase();
      if (jenis === 'BS') kunci = kunci.startsWith('B') ? 'B' : 'S';
      const finalOpsi = jenis === 'BS' ? [{ key: 'B', text: 'Benar' }, { key: 'S', text: 'Salah' }] : (jenis === 'ISIAN' || jenis === 'ESSAY') ? [] : opsi;
      const rowErrs = [];
      if ((jenis === 'PG' || jenis === 'PGK') && finalOpsi.length < 2) rowErrs.push('Opsi kurang dari 2');
      if (jenis !== 'ESSAY' && !kunci) rowErrs.push('Kunci jawaban kosong');
      if (rowErrs.length) errors.push({ no: idx + 1, message: rowErrs.join(', ') });
      parsed.push({
        no: parsed.length + 1, jenis, pertanyaan,
        gambarUrl: String(getCol('gambar_url', 'gambar', 'image')).trim(),
        opsi: finalOpsi, kunci, poin: Number(getCol('poin', 'skor', 'bobot')) || 10,
        valid: rowErrs.length === 0, error: rowErrs.join(', '),
      });
    });
    return { questions: parsed, errors };
  }

  if (pathOnly === '/api/banks/parse/word' && method === 'POST') {
    let rawText = '';
    if (body instanceof FormData) {
      const file = body.get('file');
      const name = (file?.name || '').toLowerCase();
      if (name.endsWith('.docx')) {
        const buf = await file.arrayBuffer();
        const result = await mammoth.extractRawText({ arrayBuffer: buf });
        rawText = result.value || '';
      } else {
        rawText = await file.text();
      }
    } else {
      rawText = String(body.text || '');
    }
    return parseTextQuestions(rawText);
  }

  const bankQMatch = pathOnly.match(/^\/api\/banks\/(\d+)\/questions$/);
  if (bankQMatch && method === 'GET') {
    const bankId = Number(bankQMatch[1]);
    const [{ data: bank, error: bErr }, { data: qs, error: qErr }] = await Promise.all([
      supabase.from('banks').select('*').eq('id', bankId).single(),
      supabase.from('questions').select('*').eq('bank_id', bankId).order('id'),
    ]);
    checkDbErr(bErr || qErr);
    return { bank, questions: (qs || []).map(mapQuestion) };
  }

  if (bankQMatch && method === 'POST') {
    const bankId = Number(bankQMatch[1]);
    const finalJenis = ['PG', 'PGK', 'BS', 'ISIAN', 'ESSAY'].includes(body.jenis) ? body.jenis : 'PG';
    const { data, error } = await supabase.from('questions').insert({
      bank_id: bankId,
      jenis: finalJenis,
      pertanyaan: String(body.pertanyaan || '').trim(),
      gambar_url: String(body.gambarUrl || '').trim(),
      opsi: finalJenis === 'BS' ? [{ key: 'B', text: 'Benar' }, { key: 'S', text: 'Salah' }] : (body.opsi || []).filter((o) => o && String(o.text || '').trim()),
      kunci: String(body.kunci || '').trim(),
      poin: Number(body.poin) || 10,
    }).select().single();
    checkDbErr(error);
    return { question: mapQuestion(data) };
  }

  const bankQIdMatch = pathOnly.match(/^\/api\/banks\/(\d+)\/questions\/(\d+)$/);
  if (bankQIdMatch && method === 'PUT') {
    const qId = Number(bankQIdMatch[2]);
    const { data, error } = await supabase.from('questions').update({
      jenis: body.jenis,
      pertanyaan: String(body.pertanyaan || '').trim(),
      gambar_url: String(body.gambarUrl || '').trim(),
      opsi: body.jenis === 'BS' ? [{ key: 'B', text: 'Benar' }, { key: 'S', text: 'Salah' }] : (body.opsi || []).filter((o) => o && String(o.text || '').trim()),
      kunci: String(body.kunci || '').trim(),
      poin: Number(body.poin) || 10,
    }).eq('id', qId).select().single();
    checkDbErr(error);
    return { question: mapQuestion(data) };
  }
  if (bankQIdMatch && method === 'DELETE') {
    const { error } = await supabase.from('questions').delete().eq('id', Number(bankQIdMatch[2]));
    checkDbErr(error);
    return { ok: true };
  }

  const bankImportMatch = pathOnly.match(/^\/api\/banks\/(\d+)\/import-commit$/);
  if (bankImportMatch && method === 'POST') {
    const bankId = Number(bankImportMatch[1]);
    if (body.replaceAll) {
      await supabase.from('questions').delete().eq('bank_id', bankId);
    }
    const inserts = (body.questions || []).filter((q) => q && q.pertanyaan).map((q) => ({
      bank_id: bankId,
      jenis: ['PG', 'PGK', 'BS', 'ISIAN', 'ESSAY'].includes(q.jenis) ? q.jenis : 'PG',
      pertanyaan: String(q.pertanyaan).trim(),
      gambar_url: String(q.gambarUrl || '').trim(),
      opsi: q.jenis === 'BS' ? [{ key: 'B', text: 'Benar' }, { key: 'S', text: 'Salah' }] : (q.opsi || []),
      kunci: String(q.kunci || '').trim(),
      poin: Number(q.poin) || 10,
    }));
    if (inserts.length > 0) {
      const { error } = await supabase.from('questions').insert(inserts);
      checkDbErr(error);
    }
    return { ok: true, added: inserts.length };
  }

  const bankIdMatch = pathOnly.match(/^\/api\/banks\/(\d+)$/);
  if (bankIdMatch && method === 'DELETE') {
    const { error } = await supabase.from('banks').delete().eq('id', Number(bankIdMatch[1]));
    checkDbErr(error);
    return { ok: true };
  }

  // ---------------- EXAMS ----------------
  if (pathOnly === '/api/exams' && method === 'GET') {
    const u = requireUser();
    const isStaff = ['admin', 'guru', 'pengawas'].includes(u.role);
    const [{ data: exams, error: eErr }, { data: banks }, { data: qs }, { data: sessions }] = await Promise.all([
      supabase.from('exams').select('*').order('id', { ascending: false }),
      supabase.from('banks').select('id,judul,mapel'),
      supabase.from('questions').select('bank_id'),
      supabase.from('sessions').select('exam_id,user_id,status,nilai_akhir'),
    ]);
    checkDbErr(eErr);

    const list = (exams || [])
      .filter((e) => {
        if (isStaff) return true;
        if (!e.aktif) return false;
        return isClassMatch(e.kelas_target, u.kelas);
      })
      .map((e) => {
        const mapped = mapExam(e);
        const bank = (banks || []).find((b) => b.id === e.bank_id);
        const totalSoal = (qs || []).filter((q) => q.bank_id === e.bank_id).length;
        const mySession = !isStaff ? (sessions || []).find((s) => s.exam_id === e.id && s.user_id === u.id) : null;
        return {
          ...mapped,
          token: isStaff ? mapped.token : undefined,
          bankJudul: bank?.judul || '-',
          mapel: bank?.mapel || '-',
          totalSoal,
          totalPeserta: isStaff ? (sessions || []).filter((s) => s.exam_id === e.id).length : undefined,
          myStatus: mySession ? mySession.status : 'belum',
          myScore: mySession && mySession.status === 'selesai' && mapped.tampilkanNilai ? Number(mySession.nilai_akhir) : undefined,
        };
      });
    return { exams: list };
  }

  if (pathOnly === '/api/exams' && method === 'POST') {
    const { data, error } = await supabase.from('exams').insert({
      bank_id: Number(body.bankId),
      judul: String(body.judul || '').trim(),
      kelas_target: String(body.kelasTarget || 'Semua Kelas').trim(),
      durasi_menit: Math.max(5, Number(body.durasiMenit) || 45),
      token: String(body.token || generateExamToken()).trim().toUpperCase(),
      aktif: Boolean(body.aktif),
      acak_soal: body.acakSoal !== false,
      acak_opsi: body.acakOpsi !== false,
      batas_pelanggaran: Math.max(1, Number(body.batasPelanggaran) || 3),
      wajib_exambro: Boolean(body.wajibExambro),
      tampilkan_nilai: body.tampilkanNilai !== false,
    }).select().single();
    checkDbErr(error);
    return { exam: mapExam(data) };
  }

  const examRefreshMatch = pathOnly.match(/^\/api\/exams\/(\d+)\/refresh-token$/);
  if (examRefreshMatch && method === 'POST') {
    const token = generateExamToken(6);
    const { data, error } = await supabase.from('exams').update({ token }).eq('id', Number(examRefreshMatch[1])).select().single();
    checkDbErr(error);
    return { token, exam: mapExam(data) };
  }

  const examStartMatch = pathOnly.match(/^\/api\/exams\/(\d+)\/start$/);
  if (examStartMatch && method === 'POST') {
    const u = requireUser();
    const examId = Number(examStartMatch[1]);
    const { data: examRow, error: eErr } = await supabase.from('exams').select('*').eq('id', examId).single();
    checkDbErr(eErr);
    if (!examRow || !examRow.aktif) throw new Error('Ujian tidak ditemukan atau sedang tidak aktif.');
    if (examRow.wajib_exambro && !isExambroUserAgent(navigator.userAgent)) {
      throw new Error('Ujian ini WAJIB dikerjakan melalui aplikasi Exambro (Android) atau Safe Exam Browser (Laptop/PC).');
    }

    const { data: existingRows } = await supabase.from('sessions').select('*').eq('exam_id', examId).eq('user_id', u.id).limit(1);
    let session = existingRows?.[0];
    if (!session) {
      if (String(body.token || '').trim().toUpperCase() !== examRow.token.toUpperCase()) {
        throw new Error('Token ujian salah! Tanyakan token kepada pengawas.');
      }
      const now = Date.now();
      const { data: created, error: cErr } = await supabase.from('sessions').insert({
        exam_id: examId,
        user_id: u.id,
        status: 'mengerjakan',
        mulai_pada: new Date(now).toISOString(),
        berakhir_pada: new Date(now + examRow.durasi_menit * 60 * 1000).toISOString(),
        answers: {},
        user_agent: navigator.userAgent,
      }).select().single();
      checkDbErr(cErr);
      session = created;
    }

    if (session.status === 'selesai') {
      return {
        status: 'selesai',
        session: {
          id: session.id, status: 'selesai', selesaiPada: session.selesai_pada,
          nilaiAkhir: examRow.tampilkan_nilai ? Number(session.nilai_akhir) : null,
          tampilkanNilai: examRow.tampilkan_nilai,
        },
      };
    }

    const { data: qsRaw } = await supabase.from('questions').select('*').eq('bank_id', examRow.bank_id).order('id');
    const questions = (qsRaw || []).map(mapQuestion);
    const remainingSec = Math.max(0, Math.floor((new Date(session.berakhir_pada).getTime() - Date.now()) / 1000));
    const seedBase = `${examRow.id}:${u.id}:${session.id}`;
    const ordered = examRow.acak_soal ? seededShuffle(questions, seedBase) : questions;

    return {
      status: session.status,
      exam: mapExam(examRow),
      session: {
        id: session.id, status: session.status, mulaiPada: session.mulai_pada, berakhirPada: session.berakhir_pada,
        remainingSec, jumlahPelanggaran: session.jumlah_pelanggaran || 0, answers: session.answers || {},
      },
      questions: ordered.map((q) => ({
        id: q.id, jenis: q.jenis, pertanyaan: q.pertanyaan, gambarUrl: q.gambarUrl,
        opsi: examRow.acak_opsi && (q.jenis === 'PG' || q.jenis === 'PGK') ? seededShuffle(q.opsi, `${seedBase}:q:${q.id}`) : q.opsi,
        poin: q.poin,
      })),
    };
  }

  const examAnswerMatch = pathOnly.match(/^\/api\/exams\/(\d+)\/answer$/);
  if (examAnswerMatch && method === 'POST') {
    const u = requireUser();
    const examId = Number(examAnswerMatch[1]);
    const { data: session, error: sErr } = await supabase.from('sessions').select('*').eq('exam_id', examId).eq('user_id', u.id).single();
    checkDbErr(sErr);
    if (session.status === 'selesai') throw new Error('Ujian sudah selesai.');

    const answers = { ...(session.answers || {}) };
    const now = new Date().toISOString();
    const items = Array.isArray(body.items) ? body.items : [{ questionId: body.questionId, jawaban: body.jawaban, ragu: body.ragu }];
    for (const it of items) {
      if (!it.questionId) continue;
      const prev = answers[it.questionId] || {};
      answers[it.questionId] = {
        ...prev,
        jawaban: it.jawaban !== undefined ? String(it.jawaban) : prev.jawaban || '',
        ragu: it.ragu !== undefined ? Boolean(it.ragu) : Boolean(prev.ragu),
        updatedAt: now,
      };
    }
    const { error } = await supabase.from('sessions').update({ answers, last_seen_at: now }).eq('id', session.id);
    checkDbErr(error);
    return { ok: true, status: session.status };
  }

  const examViolMatch = pathOnly.match(/^\/api\/exams\/(\d+)\/violation$/);
  if (examViolMatch && method === 'POST') {
    const u = requireUser();
    const examId = Number(examViolMatch[1]);
    const [{ data: exam }, { data: session }] = await Promise.all([
      supabase.from('exams').select('*').eq('id', examId).single(),
      supabase.from('sessions').select('*').eq('exam_id', examId).eq('user_id', u.id).single(),
    ]);
    if (!exam || !session || session.status === 'selesai') return { ok: true };
    const nextCount = (session.jumlah_pelanggaran || 0) + 1;
    const locked = nextCount >= exam.batas_pelanggaran;
    const now = new Date().toISOString();
    await Promise.all([
      supabase.from('violations').insert({
        exam_id: examId, session_id: session.id, user_id: u.id, user_name: u.nama, kelas: u.kelas,
        jenis: String(body.jenis || 'Pelanggaran').slice(0, 60),
        detail: String(body.detail || '').slice(0, 160),
        timestamp: now,
      }),
      supabase.from('sessions').update({
        jumlah_pelanggaran: nextCount,
        status: locked ? 'terkunci' : session.status,
        last_seen_at: now,
      }).eq('id', session.id),
    ]);
    return { ok: true, status: locked ? 'terkunci' : session.status, jumlahPelanggaran: nextCount, batasPelanggaran: exam.batas_pelanggaran, locked };
  }

  const examHbMatch = pathOnly.match(/^\/api\/exams\/(\d+)\/heartbeat$/);
  if (examHbMatch && method === 'GET') {
    const u = requireUser();
    const examId = Number(examHbMatch[1]);
    const [{ data: exam }, { data: session }] = await Promise.all([
      supabase.from('exams').select('batas_pelanggaran').eq('id', examId).single(),
      supabase.from('sessions').select('*').eq('exam_id', examId).eq('user_id', u.id).single(),
    ]);
    if (!session) throw new Error('Sesi tidak ditemukan.');
    const remainingSec = Math.max(0, Math.floor((new Date(session.berakhir_pada).getTime() - Date.now()) / 1000));
    await supabase.from('sessions').update({ last_seen_at: new Date().toISOString() }).eq('id', session.id);
    return { status: session.status, remainingSec, jumlahPelanggaran: session.jumlah_pelanggaran || 0, batasPelanggaran: exam?.batas_pelanggaran || 3 };
  }

  const examSubmitMatch = pathOnly.match(/^\/api\/exams\/(\d+)\/submit$/);
  if (examSubmitMatch && method === 'POST') {
    const u = requireUser();
    const examId = Number(examSubmitMatch[1]);
    const [{ data: exam }, { data: session }] = await Promise.all([
      supabase.from('exams').select('*').eq('id', examId).single(),
      supabase.from('sessions').select('*').eq('exam_id', examId).eq('user_id', u.id).single(),
    ]);
    const { data: qsRaw } = await supabase.from('questions').select('*').eq('bank_id', exam.bank_id);
    const score = calculateSessionScore(session, (qsRaw || []).map(mapQuestion));
    await supabase.from('sessions').update({
      status: 'selesai',
      selesai_pada: new Date().toISOString(),
      nilai_akhir: score.nilaiAkhir,
    }).eq('id', session.id);
    return {
      ok: true, status: 'selesai', tampilkanNilai: exam.tampilkan_nilai,
      nilaiAkhir: exam.tampilkan_nilai ? score.nilaiAkhir : null,
      hasUngradedEssay: score.hasUngradedEssay,
    };
  }

  const examIdMatch = pathOnly.match(/^\/api\/exams\/(\d+)$/);
  if (examIdMatch && method === 'PUT') {
    const update = {};
    if (body.aktif !== undefined) update.aktif = body.aktif;
    if (body.wajibExambro !== undefined) update.wajib_exambro = body.wajibExambro;
    if (body.judul !== undefined) update.judul = body.judul;
    if (body.kelasTarget !== undefined) update.kelas_target = body.kelasTarget;
    if (body.durasiMenit !== undefined) update.durasi_menit = Number(body.durasiMenit);
    if (body.token !== undefined) update.token = String(body.token).toUpperCase();
    const { data, error } = await supabase.from('exams').update(update).eq('id', Number(examIdMatch[1])).select().single();
    checkDbErr(error);
    return { exam: mapExam(data) };
  }
  if (examIdMatch && method === 'DELETE') {
    const { error } = await supabase.from('exams').delete().eq('id', Number(examIdMatch[1]));
    checkDbErr(error);
    return { ok: true };
  }

  // ---------------- MONITOR ----------------
  const monExamMatch = pathOnly.match(/^\/api\/monitor\/exam\/(\d+)$/);
  if (monExamMatch && method === 'GET') {
    const examId = Number(monExamMatch[1]);
    const [{ data: exam }, { data: users }, { data: sessions }, { data: violations }] = await Promise.all([
      supabase.from('exams').select('*').eq('id', examId).single(),
      supabase.from('users').select('id,nama,username,kelas,role,active_session_token').eq('role', 'siswa'),
      supabase.from('sessions').select('*').eq('exam_id', examId),
      supabase.from('violations').select('*').eq('exam_id', examId).order('timestamp', { ascending: false }).limit(50),
    ]);
    const { count: qCount } = await supabase.from('questions').select('*', { count: 'exact', head: true }).eq('bank_id', exam.bank_id);
    const targetStudents = (users || []).filter((u) => isClassMatch(exam.kelas_target, u.kelas));
    const participants = targetStudents.map((u) => {
      const s = (sessions || []).find((ses) => ses.user_id === u.id);
      if (!s) {
        return {
          userId: u.id, sessionId: null, nama: u.nama, username: u.username, kelas: u.kelas,
          status: 'belum', isOnline: Boolean(u.active_session_token), answeredCount: 0,
          totalQuestions: qCount || 0, jumlahPelanggaran: 0, remainingSec: exam.durasi_menit * 60, nilaiAkhir: null,
        };
      }
      const answeredCount = Object.values(s.answers || {}).filter((a) => a && String(a.jawaban || '').trim() !== '').length;
      return {
        userId: u.id, sessionId: s.id, nama: u.nama, username: u.username, kelas: u.kelas,
        status: s.status, isOnline: Boolean(u.active_session_token), answeredCount,
        totalQuestions: qCount || 0, jumlahPelanggaran: s.jumlah_pelanggaran || 0,
        remainingSec: s.status === 'selesai' ? 0 : Math.max(0, Math.floor((new Date(s.berakhir_pada).getTime() - Date.now()) / 1000)),
        nilaiAkhir: s.status === 'selesai' ? Number(s.nilai_akhir) : null,
      };
    });
    return {
      exam: mapExam(exam),
      summary: {
        total: participants.length,
        belum: participants.filter((p) => p.status === 'belum').length,
        mengerjakan: participants.filter((p) => p.status === 'mengerjakan').length,
        terkunci: participants.filter((p) => p.status === 'terkunci').length,
        selesai: participants.filter((p) => p.status === 'selesai').length,
        totalPelanggaran: (violations || []).length,
      },
      participants,
      violations: (violations || []).map((v) => ({
        id: v.id, userName: v.user_name, kelas: v.kelas, jenis: v.jenis, detail: v.detail, timestamp: v.timestamp,
      })),
    };
  }

  const unlockMatch = pathOnly.match(/^\/api\/monitor\/session\/(\d+)\/unlock$/);
  if (unlockMatch && method === 'POST') {
    const update = { status: 'mengerjakan' };
    if (body.resetViolations) update.jumlah_pelanggaran = 0;
    const { error } = await supabase.from('sessions').update(update).eq('id', Number(unlockMatch[1]));
    checkDbErr(error);
    return { ok: true };
  }

  const addTimeMatch = pathOnly.match(/^\/api\/monitor\/session\/(\d+)\/add-time$/);
  if (addTimeMatch && method === 'POST') {
    const sid = Number(addTimeMatch[1]);
    const { data: s } = await supabase.from('sessions').select('berakhir_pada,extra_menit').eq('id', sid).single();
    const minutes = Math.max(1, Number(body.minutes) || 5);
    const base = Math.max(new Date(s.berakhir_pada).getTime(), Date.now());
    const berakhir_pada = new Date(base + minutes * 60 * 1000).toISOString();
    await supabase.from('sessions').update({ berakhir_pada, extra_menit: (s.extra_menit || 0) + minutes }).eq('id', sid);
    return { ok: true };
  }

  const forceMatch = pathOnly.match(/^\/api\/monitor\/session\/(\d+)\/force-submit$/);
  if (forceMatch && method === 'POST') {
    const sid = Number(forceMatch[1]);
    const { data: s } = await supabase.from('sessions').select('*').eq('id', sid).single();
    const { data: exam } = await supabase.from('exams').select('bank_id').eq('id', s.exam_id).single();
    const { data: qsRaw } = await supabase.from('questions').select('*').eq('bank_id', exam.bank_id);
    const score = calculateSessionScore(s, (qsRaw || []).map(mapQuestion));
    await supabase.from('sessions').update({ status: 'selesai', selesai_pada: new Date().toISOString(), nilai_akhir: score.nilaiAkhir }).eq('id', sid);
    return { ok: true, nilaiAkhir: score.nilaiAkhir };
  }

  // ---------------- REPORTS ----------------
  const repExamMatch = pathOnly.match(/^\/api\/reports\/exam\/(\d+)$/);
  if (repExamMatch && method === 'GET') {
    const examId = Number(repExamMatch[1]);
    const [{ data: exam }, { data: sessions }, { data: users }] = await Promise.all([
      supabase.from('exams').select('*').eq('id', examId).single(),
      supabase.from('sessions').select('*').eq('exam_id', examId),
      supabase.from('users').select('id,nama,username,kelas'),
    ]);
    const { data: qsRaw } = await supabase.from('questions').select('*').eq('bank_id', exam.bank_id).order('id');
    const questions = (qsRaw || []).map(mapQuestion);

    const results = (sessions || []).map((s) => {
      const u = (users || []).find((x) => x.id === s.user_id);
      const calc = calculateSessionScore(s, questions);
      return {
        sessionId: s.id, userId: s.user_id, nama: u?.nama || '-', username: u?.username || '-', kelas: u?.kelas || '-',
        status: s.status, jumlahPelanggaran: s.jumlah_pelanggaran || 0,
        answeredCount: calc.answeredCount, totalQuestions: calc.totalQuestions,
        correctCount: calc.correctCount, earnedPoints: calc.earnedPoints, totalPoints: calc.totalPoints,
        nilaiAkhir: calc.nilaiAkhir, hasUngradedEssay: calc.hasUngradedEssay, selesaiPada: s.selesai_pada,
      };
    });

    const itemAnalysis = questions.map((q, idx) => {
      let totalAnswered = 0;
      let totalCorrect = 0;
      for (const s of sessions || []) {
        const a = s.answers?.[q.id];
        if (!a || String(a.jawaban || '').trim() === '') continue;
        totalAnswered++;
        if (q.jenis === 'ESSAY') {
          if (typeof a.manualScore === 'number' && a.manualScore >= q.poin * 0.6) totalCorrect++;
        } else if (evaluateAnswer(q, a.jawaban).isCorrect) totalCorrect++;
      }
      return {
        no: idx + 1, questionId: q.id, jenis: q.jenis, pertanyaan: q.pertanyaan, kunci: q.kunci, poin: q.poin,
        totalAnswered, totalCorrect, persentaseBenar: totalAnswered > 0 ? Math.round((totalCorrect / totalAnswered) * 100) : 0,
      };
    });

    const finished = results.filter((r) => r.status === 'selesai').map((r) => r.nilaiAkhir);
    return {
      exam: mapExam(exam),
      stats: {
        totalPeserta: results.length,
        selesai: finished.length,
        rataRata: finished.length ? Math.round((finished.reduce((a, b) => a + b, 0) / finished.length) * 10) / 10 : 0,
        tertinggi: finished.length ? Math.max(...finished) : 0,
        terendah: finished.length ? Math.min(...finished) : 0,
      },
      results,
      itemAnalysis,
    };
  }

  const repDetailMatch = pathOnly.match(/^\/api\/reports\/session\/(\d+)\/detail$/);
  if (repDetailMatch && method === 'GET') {
    const sid = Number(repDetailMatch[1]);
    const { data: s } = await supabase.from('sessions').select('*').eq('id', sid).single();
    const [{ data: exam }, { data: user }] = await Promise.all([
      supabase.from('exams').select('*').eq('id', s.exam_id).single(),
      supabase.from('users').select('nama,username,kelas').eq('id', s.user_id).single(),
    ]);
    const { data: qsRaw } = await supabase.from('questions').select('*').eq('bank_id', exam.bank_id).order('id');
    const items = (qsRaw || []).map(mapQuestion).map((q, idx) => {
      const a = s.answers?.[q.id] || {};
      const ev = evaluateAnswer(q, a.jawaban);
      return {
        no: idx + 1, questionId: q.id, jenis: q.jenis, pertanyaan: q.pertanyaan, opsi: q.opsi, kunci: q.kunci, poin: q.poin,
        jawabanSiswa: a.jawaban || '', isCorrect: ev.isCorrect, autoScore: ev.score,
        manualScore: typeof a.manualScore === 'number' ? a.manualScore : null,
        essaySuggestion: q.jenis === 'ESSAY' ? suggestEssayScore(q.kunci, a.jawaban, Number(q.poin) || 10) : null,
      };
    });
    return { session: s, student: user, exam: { id: exam.id, judul: exam.judul }, items };
  }

  const gradeEssayMatch = pathOnly.match(/^\/api\/reports\/session\/(\d+)\/grade-essay$/);
  if (gradeEssayMatch && method === 'POST') {
    const sid = Number(gradeEssayMatch[1]);
    const { data: s } = await supabase.from('sessions').select('*').eq('id', sid).single();
    const { data: exam } = await supabase.from('exams').select('bank_id').eq('id', s.exam_id).single();
    const { data: qsRaw } = await supabase.from('questions').select('*').eq('bank_id', exam.bank_id);
    const questions = (qsRaw || []).map(mapQuestion);
    const q = questions.find((x) => x.id === Number(body.questionId));
    const clamped = Math.max(0, Math.min(Number(q.poin) || 0, Number(body.score) || 0));
    const answers = { ...(s.answers || {}) };
    if (!answers[q.id]) answers[q.id] = { jawaban: '', ragu: false };
    answers[q.id].manualScore = clamped;
    const calc = calculateSessionScore({ ...s, answers }, questions);
    await supabase.from('sessions').update({ answers, nilai_akhir: calc.nilaiAkhir }).eq('id', sid);
    return { ok: true, manualScore: clamped, nilaiAkhir: calc.nilaiAkhir };
  }

  throw new Error(`Endpoint tidak dikenal: ${method} ${pathOnly}`);
}

/**
 * Browser-side file downloads (Templates Excel/Word, .SEB Config, Export Rekap Nilai Excel)
 */
export async function downloadWithAuth(rawUrl, fallbackFilename) {
  const [pathOnly, qs] = rawUrl.split('?');
  const params = new URLSearchParams(qs || '');

  if (pathOnly === '/api/banks/template/excel') {
    const rows = [
      { no: 1, jenis: 'PG', pertanyaan: 'Ibu kota Indonesia adalah ...', opsi_a: 'Bandung', opsi_b: 'Jakarta', opsi_c: 'Surabaya', opsi_d: 'Makassar', opsi_e: '', kunci: 'B', poin: 10, gambar_url: '' },
      { no: 2, jenis: 'PGK', pertanyaan: 'Pilih semua bilangan genap!', opsi_a: '2', opsi_b: '3', opsi_c: '4', opsi_d: '5', opsi_e: '', kunci: 'A,C', poin: 15, gambar_url: '' },
      { no: 3, jenis: 'BS', pertanyaan: 'Matahari terbit dari timur.', opsi_a: 'Benar', opsi_b: 'Salah', opsi_c: '', opsi_d: '', opsi_e: '', kunci: 'B', poin: 10, gambar_url: '' },
      { no: 4, jenis: 'ISIAN', pertanyaan: 'Hasil dari 8 x 7 adalah ...', opsi_a: '', opsi_b: '', opsi_c: '', opsi_d: '', opsi_e: '', kunci: '56', poin: 10, gambar_url: '' },
      { no: 5, jenis: 'ESSAY', pertanyaan: 'Sebutkan 2 cara menjaga kebersihan kelas!', opsi_a: '', opsi_b: '', opsi_c: '', opsi_d: '', opsi_e: '', kunci: 'piket, buang sampah', poin: 20, gambar_url: '' },
    ];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Template Soal');
    XLSX.writeFile(wb, fallbackFilename || 'template_soal_cbt.xlsx');
    return;
  }

  if (pathOnly === '/api/users/template/excel') {
    const rows = [
      { nama: 'Andi Wijaya', username: '2026001', password: '123456', kelas: '4', role: 'siswa' },
      { nama: 'Nurul Hidayah', username: '2026002', password: '123456', kelas: '4', role: 'siswa' },
    ];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Template Siswa');
    XLSX.writeFile(wb, fallbackFilename || 'template_siswa_cbt.xlsx');
    return;
  }

  if (pathOnly === '/api/banks/template/word-txt') {
    const sample = `FORMAT IMPORT SOAL WORD (.docx) / TEKS CBT EXAMBRO\n\n1. Planet terbesar dalam tata surya kita adalah ...\nA. Bumi\nB. Jupiter\nC. Saturnus\nD. Mars\nKUNCI: B\nPOIN: 10\n`;
    triggerBlobDownload(new Blob([sample], { type: 'text/plain;charset=utf-8' }), fallbackFilename || 'contoh_format_soal_word.txt');
    return;
  }

  const sebMatch = pathOnly.match(/^\/api\/exams\/(\d+)\/seb-config$/);
  if (sebMatch) {
    const { data: exam } = await supabase.from('exams').select('judul').eq('id', Number(sebMatch[1])).single();
    const xml = generateSebConfigXml({ startUrl: params.get('startUrl') || window.location.href, examTitle: exam?.judul || 'CBT Exambro' });
    triggerBlobDownload(new Blob([xml], { type: 'application/seb+xml;charset=utf-8' }), fallbackFilename || `CBT_${sebMatch[1]}.seb`);
    return;
  }

  const expMatch = pathOnly.match(/^\/api\/reports\/exam\/(\d+)\/export-excel$/);
  if (expMatch) {
    const rep = await apiFetch(`/api/reports/exam/${expMatch[1]}`);
    const rows = rep.results.map((r, i) => ({
      No: i + 1, Nama: r.nama, 'Username/NISN': r.username, Kelas: r.kelas, Status: r.status,
      Dijawab: `${r.answeredCount}/${r.totalQuestions}`, Benar: r.correctCount,
      Poin: `${r.earnedPoints}/${r.totalPoints}`, 'Nilai Akhir': r.nilaiAkhir, Pelanggaran: r.jumlahPelanggaran,
    }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows.length ? rows : [{ Info: 'Belum ada peserta' }]), 'Rekap Nilai');
    XLSX.writeFile(wb, fallbackFilename || `Rekap_Nilai_${expMatch[1]}.xlsx`);
  }
}
