/**
 * ============================================================
 *  ABSENSI KARYAWAN - Backend Google Apps Script
 * ============================================================
 *  Sheet:
 *   - Absensi  : catatan absen (otomatis + input manual admin)
 *   - User     : database karyawan
 *   - Location : lokasi yang sah (koordinat + toleransi meter)
 *   - QR       : daftar QR yang sah
 *  Foto disimpan otomatis di Google Drive: folder "Foto Absensi/<tahun-bulan>"
 *
 *  Cara pasang singkat:
 *   1. Tempel kode ini di Extensions > Apps Script pada spreadsheet.
 *   2. Jalankan fungsi setup() sekali dan izinkan akses (Spreadsheet + Drive).
 *   3. Terapkan > Deployment baru > Aplikasi web
 *        Jalankan sebagai     : Saya
 *        Yang memiliki akses  : Siapa saja
 *   4. Salin URL /exec ke SCRIPT_URL di index.html.
 * ============================================================
 */

// ===================== PENGATURAN =====================
const CONFIG = {
  TZ: 'Asia/Jakarta',

  SHEET_ABSENSI: 'Absensi',
  SHEET_USER: 'User',
  SHEET_LOCATION: 'Location',
  SHEET_QR: 'QR',
  DRIVE_FOLDER_NAME: 'Foto Absensi',

  // Aturan Masuk / Pulang otomatis
  MIN_HOURS_BEFORE_PULANG: 4,    // Pulang baru bisa setelah 4 jam sejak Masuk
  MAX_SHIFT_HOURS: 16,           // Lewat 16 jam tanpa Pulang -> scan berikutnya dianggap Masuk baru
  MIN_MINUTES_AFTER_PULANG: 30,  // Setelah Pulang, Masuk lagi baru bisa setelah 30 menit

  // Penanda terlambat. Contoh '08:00'. Kosongkan ('') untuk menonaktifkan.
  JAM_MASUK: '',

  // QR yang isinya sama dengan User_ID karyawan (QR di ID card) otomatis sah
  QR_USER_ID_VALID: true,

  SESSION_SECONDS: 6 * 60 * 60,
  MAX_LOGIN_FAIL: 5,
  LOCK_SECONDS: 5 * 60,
  MAX_PHOTO_BASE64: 3000000      // batas ukuran foto (~2 MB)
};

const VERSION = '1';

const HEADERS = {
  [CONFIG.SHEET_ABSENSI]: ['Timestamp', 'User_ID', 'Nama', 'Jenis', 'Lokasi', 'QR', 'Akurasi_GPS_m', 'Foto', 'Keterangan'],
  [CONFIG.SHEET_USER]: ['User_ID', 'Password', 'Nama', 'Aktif'],
  [CONFIG.SHEET_LOCATION]: ['Location_Name', 'Latitude', 'Longitude', 'Tolerance_m'],
  [CONFIG.SHEET_QR]: ['QR_Code', 'Keterangan', 'User_ID']
};

const SAMPLES = {
  [CONFIG.SHEET_USER]: [['K001', '1234', 'Karyawan Contoh', 'Ya']],
  [CONFIG.SHEET_LOCATION]: [['Kantor Pusat', -6.175392, 106.827153, 100]], // GANTI dengan koordinat asli
  [CONFIG.SHEET_QR]: [['KANTOR-PUSAT-01', 'QR dinding Kantor Pusat', '']]
};

// ===================== ENDPOINT =====================

function doGet() {
  return json_({ ok: true, message: 'Absensi API aktif', version: VERSION });
}

function doPost(e) {
  let req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'Format request tidak valid' });
  }

  try {
    switch (req.action) {
      case 'login':   return json_(login_(req));
      case 'logout':  return json_(logout_(req));
      case 'status':  return json_(withSession_(req, s => status_(req, s)));
      case 'checkQR': return json_(withSession_(req, s => checkQR_(req, s)));
      case 'submit':  return json_(withSession_(req, s => submit_(req, s)));
      default:
        return json_({ ok: false, error: 'Aksi tidak dikenal. Pastikan Apps Script sudah di-deploy versi terbaru.' });
    }
  } catch (err) {
    return json_({ ok: false, error: 'Server error: ' + err.message });
  }
}

// ===================== LOGIN & SESI =====================

function login_(req) {
  const userId = clean_(req.userId);
  const password = String(req.password || '');
  if (!userId || !password) return { ok: false, error: 'User ID dan Password wajib diisi' };

  const cache = CacheService.getScriptCache();
  const failKey = 'fail_' + userId.toLowerCase();
  const fails = Number(cache.get(failKey) || 0);
  if (fails >= CONFIG.MAX_LOGIN_FAIL) {
    return { ok: false, error: 'Terlalu banyak percobaan gagal. Coba lagi dalam 5 menit.' };
  }

  const user = findUser_(userId);
  if (!user || String(user.Password) !== password) {
    cache.put(failKey, String(fails + 1), CONFIG.LOCK_SECONDS);
    return { ok: false, error: 'User ID atau Password salah' };
  }
  if (!isActive_(user.Aktif)) return { ok: false, error: 'Akun nonaktif, hubungi Admin!' };

  cache.remove(failKey);
  const session = { id: clean_(user.User_ID), nama: clean_(user.Nama) || clean_(user.User_ID) };
  const token = Utilities.getUuid();
  cache.put('sess_' + token, JSON.stringify(session), CONFIG.SESSION_SECONDS);
  return { ok: true, token: token, userId: session.id, nama: session.nama };
}

function logout_(req) {
  if (req.token) CacheService.getScriptCache().remove('sess_' + req.token);
  return { ok: true };
}

function withSession_(req, fn) {
  const cache = CacheService.getScriptCache();
  const raw = req.token ? cache.get('sess_' + req.token) : null;
  if (!raw) return { ok: false, sessionExpired: true, error: 'Sesi berakhir, silakan login ulang' };
  cache.put('sess_' + req.token, raw, CONFIG.SESSION_SECONDS); // perpanjang selama aktif
  return fn(JSON.parse(raw));
}

// ===================== STATUS BERANDA =====================

/** Cek lokasi + tentukan absen berikutnya (Masuk / Pulang / ditolak). */
function status_(req, s) {
  const loc = findLocation_(req.lat, req.lng);
  if (loc.error) return { ok: false, error: loc.error };

  const now = new Date();
  const next = publicNext_(decideNext_(getLastRecord_(s.id), now), now);

  if (!loc.valid) {
    return {
      ok: true,
      location: {
        valid: false,
        message: 'Lokasi tidak terdaftar, hubungi Admin!',
        nearest: loc.nearestDistance == null ? null : Math.round(loc.nearestDistance)
      },
      next: next
    };
  }
  return {
    ok: true,
    location: { valid: true, name: loc.location, distance: Math.round(loc.distance) },
    next: next
  };
}

// ===================== CEK QR (sebelum konfirmasi) =====================

function checkQR_(req, s) {
  const qr = validateQR_(req.qr, s.id);
  const now = new Date();
  return {
    ok: true,
    valid: qr.valid,
    message: qr.message || '',
    qr: qr.code,
    keterangan: qr.keterangan || '',
    next: publicNext_(decideNext_(getLastRecord_(s.id), now), now)
  };
}

function validateQR_(raw, userId) {
  const code = clean_(raw).slice(0, 200);
  if (!code) return { valid: false, code: code, message: 'QR kosong / tidak terbaca' };
  const lc = code.toLowerCase();

  // QR berisi User_ID sendiri (ID card)
  if (CONFIG.QR_USER_ID_VALID && lc === userId.toLowerCase()) {
    return { valid: true, code: code, keterangan: 'ID card' };
  }

  // QR terdaftar di sheet QR
  const row = readSheet_(CONFIG.SHEET_QR).find(r => clean_(r.QR_Code).toLowerCase() === lc);
  if (row) {
    const owner = clean_(row.User_ID);
    if (owner && owner.toLowerCase() !== userId.toLowerCase()) {
      return { valid: false, code: code, message: 'QR ini bukan milik Anda' };
    }
    return { valid: true, code: clean_(row.QR_Code), keterangan: clean_(row.Keterangan) };
  }

  // QR berisi ID karyawan lain
  if (CONFIG.QR_USER_ID_VALID && findUser_(code)) {
    return { valid: false, code: code, message: 'QR ini milik karyawan lain' };
  }
  return { valid: false, code: code, message: 'QR tidak terdaftar' };
}

// ===================== SUBMIT ABSEN =====================

function submit_(req, s) {
  const cache = CacheService.getScriptCache();
  const reqId = clean_(req.requestId).slice(0, 64);
  const reqKey = reqId ? 'req_' + s.id.toLowerCase() + '_' + reqId : null;

  // Kirim ulang (misal internet putus setelah tersimpan) -> kembalikan hasil sebelumnya, tidak dobel
  if (reqKey) {
    const prev = cache.get(reqKey);
    if (prev) return JSON.parse(prev);
  }

  const user = findUser_(s.id);
  if (!user || !isActive_(user.Aktif)) return { ok: false, error: 'Akun nonaktif, hubungi Admin!' };
  const nama = clean_(user.Nama) || s.id;

  const loc = findLocation_(req.lat, req.lng);
  if (loc.error) return { ok: false, error: loc.error };
  if (!loc.valid) return { ok: true, saved: false, message: 'Lokasi tidak terdaftar, hubungi Admin!' };

  const qr = validateQR_(req.qr, s.id);
  if (!qr.valid) return { ok: true, saved: false, canRetry: true, message: qr.message };

  const photo = String(req.photo || '');
  if (!photo || photo.length > CONFIG.MAX_PHOTO_BASE64) return { ok: false, error: 'Foto tidak valid atau terlalu besar' };
  let bytes;
  try { bytes = Utilities.base64Decode(photo); } catch (err) { return { ok: false, error: 'Foto tidak valid' }; }
  if (bytes.length < 3 || bytes[0] !== -1 || bytes[1] !== -40) return { ok: false, error: 'Foto harus berformat JPEG' };

  // Cek awal (tanpa lock) supaya foto tidak di-upload kalau memang ditolak
  const pre = decideNext_(getLastRecord_(s.id), new Date());
  if (pre.blocked) return remember_(cache, reqKey, { ok: true, saved: false, message: pre.message });

  // Upload foto di luar lock agar karyawan lain tidak ikut menunggu
  const file = savePhoto_(bytes, new Date(), s.id, pre.action);

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    file.setTrashed(true);
    return { ok: false, error: 'Server sedang sibuk, silakan SUBMIT ulang.' };
  }

  let result;
  try {
    const now = new Date();
    const next = decideNext_(getLastRecord_(s.id), now); // cek ulang di dalam lock (anti dobel)
    if (next.blocked) {
      file.setTrashed(true);
      result = { ok: true, saved: false, message: next.message };
    } else {
      if (next.action !== pre.action) file.setName(photoName_(now, s.id, next.action));

      const notes = [];
      if (next.action === 'Masuk') {
        const late = lateNote_(now);
        if (late) notes.push(late);
      }
      if (next.missedPulang) notes.push('Absen Pulang sebelumnya tidak tercatat (Masuk ' + fmt_(next.last.time, 'dd/MM/yyyy HH.mm') + ')');
      const acc = Math.round(toNum_(req.accuracy));
      if (isFinite(acc) && acc > loc.tolerance) notes.push('Akurasi GPS rendah (±' + acc + ' m)');
      const keterangan = notes.join('; ');

      const row = [
        now,
        s.id,
        nama,
        next.action,
        loc.location,
        qr.code,
        isFinite(acc) ? acc : '',
        '=HYPERLINK("' + file.getUrl() + '","Lihat Foto")',
        keterangan
      ];
      const sh = sheet_(CONFIG.SHEET_ABSENSI);
      const r = sh.getLastRow() + 1;
      if (r > sh.getMaxRows()) sh.insertRowAfter(sh.getMaxRows());
      sh.getRange(r, 1, 1, row.length).setValues([row]);
      SpreadsheetApp.flush();

      result = {
        ok: true,
        saved: true,
        jenis: next.action,
        nama: nama,
        waktu: fmt_(now, 'dd/MM/yyyy HH.mm.ss'),
        lokasi: loc.location,
        keterangan: keterangan
      };
    }
  } finally {
    lock.releaseLock();
  }
  return remember_(cache, reqKey, result);
}

function remember_(cache, key, result) {
  if (key) cache.put(key, JSON.stringify(result), 60 * 60);
  return result;
}

// ===================== LOGIKA MASUK / PULANG =====================

/** Absen terakhir karyawan berdasarkan jam di kolom Timestamp (bukan urutan baris). */
function getLastRecord_(userId) {
  const sh = sheet_(CONFIG.SHEET_ABSENSI);
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return null;

  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => clean_(h));
  const iT = head.indexOf('Timestamp');
  const iU = head.indexOf('User_ID');
  const iJ = head.indexOf('Jenis');
  if (iT < 0 || iU < 0 || iJ < 0) throw new Error('Sheet Absensi harus punya kolom Timestamp, User_ID, dan Jenis');

  const width = Math.max(iT, iU, iJ) + 1;
  const rows = sh.getRange(2, 1, lastRow - 1, width).getValues();
  const uid = userId.toLowerCase();
  let best = null;
  rows.forEach(r => {
    if (clean_(r[iU]).toLowerCase() !== uid) return;
    const jenis = normJenis_(r[iJ]);
    const time = parseTime_(r[iT]);
    if (!jenis || !time) return;
    if (!best || time > best.time) best = { time: time, jenis: jenis };
  });
  return best;
}

/** Tentukan absen berikutnya dari absen terakhir. */
function decideNext_(last, now) {
  if (!last) return { action: 'Masuk', last: null };
  const minutes = (now.getTime() - last.time.getTime()) / 60000;

  if (last.jenis === 'Masuk') {
    if (minutes < CONFIG.MIN_HOURS_BEFORE_PULANG * 60) {
      return {
        blocked: true, last: last,
        message: 'Anda sudah absen MASUK ' + fmtRel_(last.time, now) + '. Jika perlu pulang lebih awal, hubungi Admin.'
      };
    }
    if (minutes > CONFIG.MAX_SHIFT_HOURS * 60) return { action: 'Masuk', last: last, missedPulang: true };
    return { action: 'Pulang', last: last };
  }

  // Terakhir Pulang
  if (minutes < CONFIG.MIN_MINUTES_AFTER_PULANG) {
    return { blocked: true, last: last, message: 'Anda baru saja absen PULANG ' + fmtRel_(last.time, now) + '.' };
  }
  return { action: 'Masuk', last: last };
}

function publicNext_(next, now) {
  return {
    action: next.action || null,
    blocked: !!next.blocked,
    message: next.message || '',
    lastText: next.last ? next.last.jenis.toUpperCase() + ' ' + fmtRel_(next.last.time, now) : 'Belum ada absensi'
  };
}

function lateNote_(now) {
  if (!CONFIG.JAM_MASUK) return '';
  const target = CONFIG.JAM_MASUK.split(':').map(Number);
  const cur = fmt_(now, 'HH:mm').split(':').map(Number);
  const diff = (cur[0] * 60 + cur[1]) - (target[0] * 60 + (target[1] || 0));
  return diff > 0 ? 'Terlambat ' + diff + ' menit' : '';
}

function normJenis_(v) {
  const s = clean_(v).toLowerCase();
  if (s === 'masuk') return 'Masuk';
  if (s === 'pulang') return 'Pulang';
  return null;
}

/**
 * Baca Timestamp: tanggal asli Sheets, teks "21/10/2026 09:45(:12)", atau ISO.
 * Teks tanpa zona waktu dianggap WIB.
 */
function parseTime_(v) {
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
  const s = clean_(v);
  if (!s) return null;
  const m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})(?:[ ,T]+(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?)?$/);
  if (m) {
    const d = new Date(Date.UTC(+m[3], +m[2] - 1, +m[1], (+m[4] || 0) - 7, +m[5] || 0, +m[6] || 0));
    return isNaN(d.getTime()) ? null : d;
  }
  const iso = new Date(s);
  return isNaN(iso.getTime()) ? null : iso;
}

// ===================== FOTO KE GOOGLE DRIVE =====================

function savePhoto_(bytes, time, userId, jenis) {
  const name = photoName_(time, userId, jenis);
  const blob = Utilities.newBlob(bytes, 'image/jpeg', name);
  return monthFolder_(time).createFile(blob);
}

function photoName_(time, userId, jenis) {
  return fmt_(time, 'yyyy-MM-dd_HH.mm.ss') + '_' + String(userId).replace(/[^\w.-]+/g, '-') + '_' + jenis + '.jpg';
}

function rootFolder_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('FOLDER_ID');
  if (id) {
    try {
      const f = DriveApp.getFolderById(id);
      if (!f.isTrashed()) return f;
    } catch (err) { /* folder dihapus -> buat baru */ }
  }
  const folder = DriveApp.createFolder(CONFIG.DRIVE_FOLDER_NAME);
  props.setProperty('FOLDER_ID', folder.getId());
  return folder;
}

function monthFolder_(time) {
  const root = rootFolder_();
  const name = fmt_(time, 'yyyy-MM');
  const it = root.getFoldersByName(name);
  return it.hasNext() ? it.next() : root.createFolder(name);
}

// ===================== LOKASI =====================

function findLocation_(lat, lng) {
  lat = toNum_(lat);
  lng = toNum_(lng);
  if (!isFinite(lat) || !isFinite(lng)) return { valid: false, error: 'Koordinat GPS tidak valid' };

  const locations = readSheet_(CONFIG.SHEET_LOCATION)
    .map(l => ({ name: clean_(l.Location_Name), lat: toNum_(l.Latitude), lng: toNum_(l.Longitude), tol: toNum_(l.Tolerance_m) }))
    .filter(l => l.name && isFinite(l.lat) && isFinite(l.lng) && isFinite(l.tol));

  let best = null;
  let nearest = null;
  locations.forEach(l => {
    const d = distance_(lat, lng, l.lat, l.lng);
    if (nearest === null || d < nearest) nearest = d;
    if (d <= l.tol && (!best || d < best.distance)) best = { location: l.name, distance: d, tolerance: l.tol };
  });

  if (best) return { valid: true, location: best.location, distance: best.distance, tolerance: best.tolerance };
  return { valid: false, nearestDistance: nearest };
}

function distance_(lat1, lon1, lat2, lon2) {
  const R = 6371e3;
  const toRad = x => x * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ===================== SETUP & TES =====================

/** Jalankan sekali: membuat sheet, header, contoh data, format, dan folder Drive. */
function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  try { ss.setSpreadsheetTimeZone(CONFIG.TZ); } catch (err) { /* lewati */ }

  Object.keys(HEADERS).forEach(name => {
    let sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    if (sh.getLastRow() === 0) {
      const h = HEADERS[name];
      sh.getRange(1, 1, 1, h.length).setValues([h]).setFontWeight('bold');
      sh.setFrozenRows(1);
      if (SAMPLES[name]) sh.getRange(2, 1, SAMPLES[name].length, h.length).setValues(SAMPLES[name]);
    }
  });

  // Format kolom (per kolom, aman untuk fitur Tabel)
  const abs = ss.getSheetByName(CONFIG.SHEET_ABSENSI);
  formatCol_(abs, 'Timestamp', 'dd/MM/yyyy HH:mm:ss');
  ['User_ID', 'QR'].forEach(c => formatCol_(abs, c, '@'));
  jenisDropdown_(abs);
  formatCol_(ss.getSheetByName(CONFIG.SHEET_USER), 'User_ID', '@');
  formatCol_(ss.getSheetByName(CONFIG.SHEET_USER), 'Password', '@');
  formatCol_(ss.getSheetByName(CONFIG.SHEET_QR), 'QR_Code', '@');
  formatCol_(ss.getSheetByName(CONFIG.SHEET_QR), 'User_ID', '@');

  const folder = rootFolder_();
  Logger.log('Folder foto: ' + folder.getUrl());
  Logger.log('Setup selesai. Isi sheet User, Location, dan QR, lalu deploy sebagai Aplikasi web.');
}

function formatCol_(sh, header, format) {
  if (!sh) return;
  try {
    const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => clean_(h));
    const c = head.indexOf(header) + 1;
    if (c > 0 && sh.getMaxRows() > 1) sh.getRange(2, c, sh.getMaxRows() - 1, 1).setNumberFormat(format);
  } catch (err) { /* lewati */ }
}

function jenisDropdown_(sh) {
  try {
    const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => clean_(h));
    const c = head.indexOf('Jenis') + 1;
    if (c < 1 || sh.getMaxRows() < 2) return;
    const rule = SpreadsheetApp.newDataValidation().requireValueInList(['Masuk', 'Pulang'], true).setAllowInvalid(false).build();
    sh.getRange(2, c, sh.getMaxRows() - 1, 1).setDataValidation(rule);
  } catch (err) { /* lewati */ }
}

/** Tes login memakai user di baris pertama sheet User (tidak perlu diubah). */
function testLogin() {
  const users = readSheet_(CONFIG.SHEET_USER);
  if (users.length === 0) { Logger.log('Sheet User masih kosong.'); return; }
  const u = users[0];
  CacheService.getScriptCache().remove('fail_' + clean_(u.User_ID).toLowerCase());
  Logger.log('Mencoba login sebagai: ' + clean_(u.User_ID));
  const res = doPost({ postData: { contents: JSON.stringify({ action: 'login', userId: clean_(u.User_ID), password: String(u.Password) }) } });
  Logger.log(res.getContent());
}

// ===================== HELPER =====================

function sheet_(name) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sh) throw new Error('Sheet "' + name + '" tidak ditemukan. Jalankan fungsi setup().');
  return sh;
}

function readSheet_(name) {
  const values = sheet_(name).getDataRange().getValues();
  if (values.length < 2) return [];
  const headers = values[0].map(h => String(h).trim());
  return values.slice(1).map(r => {
    const o = {};
    headers.forEach((h, i) => { o[h] = r[i]; });
    return o;
  });
}

function findUser_(userId) {
  const id = clean_(userId).toLowerCase();
  if (!id) return null;
  return readSheet_(CONFIG.SHEET_USER).find(u => clean_(u.User_ID).toLowerCase() === id) || null;
}

function clean_(v) {
  return String(v === null || v === undefined ? '' : v).trim();
}

function toNum_(v) {
  if (typeof v === 'number') return v;
  const s = clean_(v);
  if (s === '') return NaN;
  return Number(s.replace(',', '.'));
}

function isActive_(v) {
  if (v === false) return false;
  const s = clean_(v).toUpperCase();
  return ['FALSE', 'TIDAK', 'NO', '0', 'NONAKTIF'].indexOf(s) === -1;
}

function fmt_(date, pattern) {
  return Utilities.formatDate(date, CONFIG.TZ, pattern);
}

/** "pukul 08.05" jika hari yang sama, selain itu "pada 20/10/2026 17.02". */
function fmtRel_(time, now) {
  if (fmt_(time, 'yyyyMMdd') === fmt_(now, 'yyyyMMdd')) return 'pukul ' + fmt_(time, 'HH.mm');
  return 'pada ' + fmt_(time, 'dd/MM/yyyy HH.mm');
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
