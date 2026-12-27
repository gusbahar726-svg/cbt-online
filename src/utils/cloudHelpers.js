// Browser-side CBT helpers (zero Node.js dependency)

export async function sha256Hex(text) {
  const data = new TextEncoder().encode(String(text || ''));
  const hashBuf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function randomId(len = 16) {
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function generateExamToken(length = 6) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const arr = new Uint8Array(length);
  crypto.getRandomValues(arr);
  return Array.from(arr)
    .map((b) => chars[b % chars.length])
    .join('');
}

export function seededShuffle(items, seedStr) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let a = h >>> 0;
  const rand = () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function normalizeAnswer(val) {
  return String(val ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ' ');
}

export function normalizeClass(val) {
  return String(val ?? '')
    .trim()
    .toLowerCase()
    .replace(/^kelas\s+/i, '')
    .replace(/\s+/g, ' ');
}

export function isClassMatch(kelasTarget, userKelas) {
  const t = normalizeClass(kelasTarget);
  if (!t || t === 'semua' || t === 'semua kelas' || t === '-') return true;
  return t === normalizeClass(userKelas);
}

const ID_STOPWORDS = new Set([
  'yang', 'dan', 'di', 'ke', 'dari', 'untuk', 'pada', 'dengan', 'adalah', 'itu',
  'ini', 'atau', 'juga', 'karena', 'agar', 'supaya', 'tidak', 'akan', 'bisa',
  'dapat', 'kita', 'kami', 'saya', 'mereka', 'ada', 'dalam', 'sebagai', 'seperti',
  'harus', 'cara', 'hal', 'saat', 'oleh', 'bagi', 'serta', 'namun', 'tetapi',
  'lebih', 'paling', 'sangat', 'sudah', 'belum', 'secara', 'lain', 'lainnya',
]);

export function stemIndonesian(word) {
  let w = String(word || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (w.length <= 4) return w;
  w = w.replace(/(nya|kan|lah|kah|pun|an|i)$/, '');
  if (w.length <= 3) return w;
  if (w.startsWith('mem') && w.length > 5) w = w.slice(3);
  else if (w.startsWith('men') && w.length > 5) w = w.slice(3);
  else if (w.startsWith('meng') && w.length > 6) w = w.slice(4);
  else if (w.startsWith('meny') && w.length > 6) w = 's' + w.slice(4);
  else if (w.startsWith('me') && w.length > 5) w = w.slice(2);
  else if (w.startsWith('ber') && w.length > 5) w = w.slice(3);
  else if (w.startsWith('ter') && w.length > 5) w = w.slice(3);
  else if (w.startsWith('per') && w.length > 5) w = w.slice(3);
  else if (w.startsWith('pen') && w.length > 5) w = w.slice(3);
  else if (w.startsWith('pem') && w.length > 5) w = w.slice(3);
  else if (w.startsWith('ke') && w.length > 5) w = w.slice(2);
  else if (w.startsWith('di') && w.length > 5) w = w.slice(2);
  else if (w.startsWith('se') && w.length > 5) w = w.slice(2);
  return w;
}

function editDistance(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

function tokenMatches(keyTok, stuTokens) {
  const kStem = stemIndonesian(keyTok);
  for (const sTok of stuTokens) {
    const sStem = stemIndonesian(sTok);
    if (sTok === keyTok || sStem === kStem) return true;
    if (kStem.length >= 4 && (sTok.includes(kStem) || keyTok.includes(sStem))) return true;
    if (Math.max(keyTok.length, sTok.length) >= 5 && editDistance(keyTok, sTok) <= 1) return true;
  }
  return false;
}

export function suggestEssayScore(keyText, studentText, maxPoin = 20) {
  const rawKey = String(keyText || '').trim();
  const rawStu = String(studentText || '').trim();
  if (!rawStu) {
    return { suggestedScore: 0, matchPercent: 0, matchedKeywords: [], missedKeywords: [], label: 'Kosong' };
  }
  if (!rawKey) {
    return { suggestedScore: Math.round(maxPoin * 0.5), matchPercent: 0, matchedKeywords: [], missedKeywords: [], label: 'Perlu Dibaca Guru' };
  }
  const tokenize = (str) =>
    str
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 2 && !ID_STOPWORDS.has(w));

  const keyTokens = [...new Set(tokenize(rawKey))];
  const stuTokens = [...new Set(tokenize(rawStu))];
  if (keyTokens.length === 0) {
    return { suggestedScore: Math.round(maxPoin * 0.5), matchPercent: 0, matchedKeywords: [], missedKeywords: [], label: 'Perlu Dibaca Guru' };
  }

  const matched = [];
  const missed = [];
  for (const kt of keyTokens) {
    if (tokenMatches(kt, stuTokens)) matched.push(kt);
    else missed.push(kt);
  }
  const ratio = matched.length / keyTokens.length;
  const matchPercent = Math.round(ratio * 100);
  let suggestedScore = 0;
  let label = 'Kurang Tepat';
  if (ratio >= 0.7) { suggestedScore = maxPoin; label = 'Sangat Cocok'; }
  else if (ratio >= 0.4) { suggestedScore = Math.round(maxPoin * 0.75); label = 'Cukup Tepat (Cek Guru)'; }
  else if (ratio >= 0.2) { suggestedScore = Math.round(maxPoin * 0.5); label = 'Sebagian Benar'; }
  else if (matched.length > 0) { suggestedScore = Math.round(maxPoin * 0.25); label = 'Sedikit Cocok'; }

  return { suggestedScore, matchPercent, matchedKeywords: matched, missedKeywords: missed, label };
}

export function evaluateAnswer(question, studentAnswer) {
  const raw = String(studentAnswer ?? '').trim();
  if (!raw) return { answered: false, isCorrect: false, score: 0, autoGraded: question.jenis !== 'ESSAY' };
  const poin = Number(question.poin) || 0;
  const type = question.jenis;

  if (type === 'PG' || type === 'BS') {
    const isCorrect = normalizeAnswer(raw) === normalizeAnswer(question.kunci);
    return { answered: true, isCorrect, score: isCorrect ? poin : 0, autoGraded: true };
  }
  if (type === 'PGK') {
    const expected = String(question.kunci || '').split(',').map(normalizeAnswer).filter(Boolean).sort();
    const given = raw.split(',').map(normalizeAnswer).filter(Boolean).sort();
    const isCorrect = expected.length > 0 && expected.length === given.length && expected.every((v, i) => v === given[i]);
    return { answered: true, isCorrect, score: isCorrect ? poin : 0, autoGraded: true };
  }
  if (type === 'ISIAN') {
    const givenNorm = normalizeAnswer(raw);
    const accepted = String(question.kunci || '').split('|').map(normalizeAnswer).filter(Boolean);
    const isCorrect = accepted.some((acc) => {
      if (acc === givenNorm) return true;
      if (!/^\d+$/.test(acc) && Math.max(acc.length, givenNorm.length) >= 5) {
        return editDistance(acc.toLowerCase(), givenNorm.toLowerCase()) <= 1;
      }
      return false;
    });
    return { answered: true, isCorrect, score: isCorrect ? poin : 0, autoGraded: true };
  }
  return { answered: true, isCorrect: null, score: 0, autoGraded: false };
}

export function calculateSessionScore(session, questions) {
  let totalPoints = 0;
  let earnedPoints = 0;
  let hasUngradedEssay = false;
  let answeredCount = 0;
  let correctCount = 0;

  for (const q of questions) {
    totalPoints += Number(q.poin) || 0;
    const ansObj = session.answers?.[q.id];
    const given = ansObj?.jawaban ?? '';
    if (String(given).trim() !== '') answeredCount++;
    if (q.jenis === 'ESSAY') {
      if (typeof ansObj?.manualScore === 'number') {
        earnedPoints += ansObj.manualScore;
        if (ansObj.manualScore >= (Number(q.poin) || 0) * 0.6) correctCount++;
      } else {
        hasUngradedEssay = true;
      }
    } else {
      const ev = evaluateAnswer(q, given);
      earnedPoints += ev.score;
      if (ev.isCorrect) correctCount++;
    }
  }
  const nilaiAkhir = totalPoints > 0 ? Math.round((earnedPoints / totalPoints) * 1000) / 10 : 0;
  return { totalPoints, earnedPoints, nilaiAkhir, hasUngradedEssay, answeredCount, totalQuestions: questions.length, correctCount };
}

export function parseTextQuestions(rawText) {
  const lines = String(rawText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').map((l) => l.trim());
  const blocks = [];
  let current = [];
  const qStartRegex = /^(?:SOAL\s+)?(\d+)\s*[.)]\s+(.+)/i;
  for (const line of lines) {
    if (!line) continue;
    if (qStartRegex.test(line) && current.length > 0) {
      blocks.push(current);
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) blocks.push(current);

  const parsed = [];
  const errors = [];
  blocks.forEach((block, idx) => {
    const firstMatch = block[0].match(qStartRegex);
    let questionText = firstMatch ? firstMatch[2].trim() : block[0].trim();
    const opsi = [];
    let kunci = '';
    let poin = 10;
    let jenis = '';
    let readingOptions = false;
    for (let i = 1; i < block.length; i++) {
      const line = block[i];
      const optMatch = line.match(/^([A-E])\s*[.)]\s+(.+)/i);
      const keyMatch = line.match(/^(?:KUNCI|JAWABAN|KEY|ANSWER)\s*[:=-]\s*(.+)/i);
      const poinMatch = line.match(/^(?:POIN|SKOR|BOBOT|POINT)\s*[:=-]\s*(\d+)/i);
      const jenisMatch = line.match(/^(?:JENIS|TIPE|TYPE)\s*[:=-]\s*(.+)/i);
      if (keyMatch) kunci = keyMatch[1].trim().toUpperCase().replace(/\s+/g, '');
      else if (poinMatch) poin = Number(poinMatch[1]) || 10;
      else if (jenisMatch) {
        const j = jenisMatch[1].trim().toUpperCase();
        if (['PG', 'PGK', 'BS', 'ISIAN', 'ESSAY', 'URAIAN'].includes(j)) jenis = j === 'URAIAN' ? 'ESSAY' : j;
      } else if (optMatch) {
        readingOptions = true;
        opsi.push({ key: optMatch[1].toUpperCase(), text: optMatch[2].trim() });
      } else if (readingOptions && opsi.length > 0) {
        opsi[opsi.length - 1].text += ' ' + line;
      } else {
        questionText += ' ' + line;
      }
    }
    if (!jenis) {
      if (opsi.length >= 2) jenis = kunci.includes(',') ? 'PGK' : 'PG';
      else if (['B', 'S', 'BENAR', 'SALAH'].includes(kunci)) { jenis = 'BS'; kunci = kunci.startsWith('B') ? 'B' : 'S'; }
      else if (kunci && kunci.length <= 40) jenis = 'ISIAN';
      else jenis = 'ESSAY';
    }
    const finalOpsi = jenis === 'BS' && opsi.length === 0
      ? [{ key: 'B', text: 'Benar' }, { key: 'S', text: 'Salah' }]
      : opsi;
    const rowErrors = [];
    if (!questionText) rowErrors.push('Teks pertanyaan kosong');
    if ((jenis === 'PG' || jenis === 'PGK') && finalOpsi.length < 2) rowErrors.push('Opsi kurang dari 2');
    if (jenis !== 'ESSAY' && !kunci) rowErrors.push('Kunci jawaban kosong');
    if (rowErrors.length > 0) errors.push({ no: idx + 1, message: rowErrors.join(', ') });
    parsed.push({ no: idx + 1, jenis, pertanyaan: questionText, gambarUrl: '', opsi: finalOpsi, kunci, poin, valid: rowErrors.length === 0, error: rowErrors.join(', ') });
  });
  return { questions: parsed, errors };
}

export function generateSebConfigXml({ startUrl, examTitle }) {
  const esc = (str) => String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>startURL</key><string>${esc(startUrl)}</string>
  <key>allowQuit</key><true/>
  <key>allowSwitchToApplications</key><false/>
  <key>enableRightMouse</key><false/>
  <key>enableJavaScript</key><true/>
  <key>enablePrintScreen</key><false/>
  <key>allowScreenCapture</key><false/>
  <key>browserWindowTitleSuffix</key><string>${esc(examTitle || 'CBT Exambro')}</string>
  <key>browserUserAgentWinDesktopModeCustom</key><string>SEB-CBT-Exambro/1.0</string>
  <key>browserUserAgentMacCustom</key><string>SEB-CBT-Exambro/1.0</string>
</dict>
</plist>`;
}

export function isExambroUserAgent(ua) {
  const s = String(ua || '').toLowerCase();
  return s.includes('exambro') || s.includes('seb') || s.includes('safeexambrowser');
}
