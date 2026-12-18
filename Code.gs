/**
 * ============================================================
 *  ABSENSI KARYAWAN MDU - Backend Google Apps Script
 *  VERSI BETA 10.1 (Uji Coba 1, sudah dikroscek 4 tim). Pasang HANYA di salinan spreadsheet.
 *  Karyawan dikenali dari QR kode acak di ID card.
 * ============================================================
 *  Tab yang dipakai:
 *   - Absensi        : absen yang DIHITUNG (Masuk / Pulang) + status + perangkat
 *   - Log Aktivitas  : SEMUA percobaan absen, termasuk yang tidak dihitung / ditolak
 *   - Lembur         : pengajuan lembur dari "Pulang + ajukan lembur" (approve di sini)
 *   - Izin           : Izin / Sakit / Cuti / Alpa yang diisi Admin
 *   - Antrian        : 4 antrian pagi Admin (dibuat ulang otomatis tiap 15 menit)
 *   - User, Location, Setting : data master (sama seperti sebelumnya)
 *
 *  Aturan beta (sesuai Manual Book Uji Coba 1):
 *   - Hari mulai 00.00 WIB. Absen pertama hari itu = Masuk, berikutnya = Pulang.
 *   - Absen kurang dari 60 menit setelah absen yang dihitung -> TIDAK dihitung,
 *     hanya masuk Log Aktivitas. Absen pertama yang dipakai.
 *   - Absen tidak ditolak karena jam. Hanya diberi status: Tepat, Masuk awal, Telat.
 *   - Di luar area (lokasi belum terdaftar) -> ditolak, dicatat di Log Aktivitas.
 *   - Sudah Pulang lalu absen lagi -> ditanya "Dipanggil lagi buat lembur?".
 *     Ya = sesi Panggilan lembur (jeda 1 jam tidak berlaku).
 *   - Lupa Pulang -> ditutup otomatis setelah 00.00 dengan Pulang di Jam_Clock_Out.
 *     Dihitung jam kerja biasa, TIDAK pernah lembur.
 *   - Pulang + ajukan lembur: pekerjaan + minimal 2 foto berjarak >= 30 menit.
 *     Jam lembur = di luar jadwal, dibulatkan ke bawah per 30 menit, status Menunggu.
 *
 *  Cara pasang: lihat file PASANG_BETA.md di folder project.
 * ============================================================
 */

// ===================== PENGATURAN =====================
const CONFIG = {
  TZ: 'Asia/Jakarta',

  SHEET_ABSENSI: 'Absensi',
  SHEET_USER: 'User',
  SHEET_LOCATION: 'Location',
  SHEET_LOG: 'Log Aktivitas',
  SHEET_LEMBUR: 'Lembur',
  SHEET_IZIN: 'Izin',
  SHEET_ANTRIAN: 'Antrian',
  SHEET_ATURAN: 'Setting',
  DRIVE_FOLDER_NAME: 'Foto Absensi BETA',   // folder foto beta terpisah dari yang live

  KOLOM_JAM_CLOCK_IN: 'Jam_Clock_In',
  KOLOM_JAM_CLOCK_OUT: 'Jam_Clock_Out',
  JAM_MULAI_CLOCK_IN: '08:00',      // dipakai untuk "Fleksibel" / kosong
  JAM_CLOCK_OUT_DEFAULT: '16:30',   // dipakai kalau Jam_Clock_Out kosong
  PILIHAN_JAM_CLOCK_IN: ['Fleksibel', '07:00', '07:30', '08:00', '08:30', '09:00'],

  // Angka-angka di tab Setting (kolom A = judul, kolom C = nilai). Baris dibuat oleh setupBeta() kalau belum ada.
  LABEL_TOLERANSI_TELAT: 'Toleransi telat (menit)',
  TOLERANSI_TELAT_DEFAULT: 15,
  LABEL_BUKA_MASUK: 'Absen masuk dibuka (menit sebelum Jam_Clock_In)',   // batas Masuk awal vs Tepat
  BUKA_MASUK_DEFAULT: 15,
  LABEL_JEDA: 'Jeda minimal antar absen (menit)',
  JEDA_DEFAULT: 60,
  LABEL_FOTO_LEMBUR: 'Minimal foto lembur',
  FOTO_LEMBUR_DEFAULT: 2,
  LABEL_JARAK_FOTO: 'Jarak foto lembur pertama-terakhir (menit)',
  JARAK_FOTO_DEFAULT: 30,
  LABEL_KUNCI: 'Data dikunci sampai (tanggal)',

  TANDA_AUTO_PULANG: 'Auto clock out',
  SESI_NORMAL: 'Normal',
  SESI_PANGGILAN: 'Panggilan lembur',
  SESI_AUTO: 'Auto',

  // Backup otomatis seluruh spreadsheet tiap malam (menu Absensi > Aktifkan backup harian)
  BACKUP_FOLDER_NAME: 'Backup Absensi BETA',
  BACKUP_JAM: 23,
  BACKUP_SIMPAN_HARI: 30,

  // Deteksi lokasi palsu: absen tetap tercatat, hanya diberi tanda di Keterangan
  CURIGA_AKTIF: true,
  CURIGA_JARAK_TITIK_M: 0,
  CURIGA_KECEPATAN_KMJ: 100,
  CURIGA_JARAK_PINDAH_M: 1000,

  MAX_PHOTO_BASE64: 3000000,       // batas ukuran 1 foto (~2 MB)
  MAX_FOTO_LEMBUR: 6,
  MAX_POST_CHARS: 25000000,        // request lebih besar dari ini ditolak (~25 MB)
  FOTO_LEMBUR_SEBELUM_MASUK_MENIT: 15,   // foto lembur boleh diambil paling cepat segini menit sebelum absen Masuk sesi itu

  LABEL_DEVICE_KIOS: 'Device kios (Device_ID, pisah koma)',   // HP bersama di lokasi: tidak diberi tanda "HP dipakai orang lain"
  FOLDER_PROP: 'FOLDER_ID_BETA'    // kunci Script Properties folder foto beta (beda dari live)
};

const VERSION = '10.1-beta';

// Kolom Absensi: 9 kolom pertama SAMA dengan versi lama (Rekap Harian membaca kolom ini). Kolom baru di belakang.
const ABSENSI_HEAD = ['Timestamp', 'User_ID', 'Nama', 'Jenis', 'Lokasi', 'Akurasi_GPS_m', 'Foto', 'Keterangan', 'Foto_URL',
  'Status', 'Sesi', 'Verifikasi', 'Catatan_Admin', 'Device_ID', 'Device_Model', 'IP'];

const HEADERS = {
  [CONFIG.SHEET_ABSENSI]: ABSENSI_HEAD,
  [CONFIG.SHEET_USER]: ['User_ID', 'Nama', 'Aktif', 'QR_Token', 'QR', 'Jam_Clock_In', 'Jam_Clock_Out'],
  [CONFIG.SHEET_LOCATION]: ['Location_Name', 'Latitude', 'Longitude', 'Tolerance_m'],
  [CONFIG.SHEET_LOG]: ['Timestamp', 'User_ID', 'Nama', 'Percobaan', 'Hasil', 'Alasan', 'Lokasi', 'Akurasi_GPS_m',
    'Foto_URL', 'Device_ID', 'Device_Model', 'IP'],
  [CONFIG.SHEET_LEMBUR]: ['ID_Lembur', 'Tanggal', 'User_ID', 'Nama', 'Masuk', 'Pulang', 'Sesi', 'Pemanggil',
    'Lembur_Pagi_jam', 'Lembur_Sore_jam', 'Lembur_Libur_jam', 'Total_Diajukan_jam', 'Pekerjaan', 'Foto_URL',
    'Status', 'Diputuskan_Oleh', 'Catatan', 'Jam_Foto'],
  [CONFIG.SHEET_IZIN]: ['Tanggal', 'User_ID', 'Nama', 'Jenis', 'Catatan', 'Diisi_Oleh']
};

const STATUS = {
  TEPAT: 'Tepat',
  AWAL: 'Masuk awal',
  TELAT: 'Telat',
  PULANG: 'Pulang',
  PULANG_LEMBUR: 'Pulang + lembur',
  AUTO: 'Auto Pulang',
  HP_LAIN: 'HP dipakai orang lain',
  LIBUR: 'Hari libur'
};
const VERIF = { MENUNGGU: 'Menunggu', TERIMA: 'Diterima', TETAP_TELAT: 'Tetap telat', TOLAK: 'Ditolak' };
const LEMBUR_STATUS = ['Menunggu', 'Disetujui', 'Ditolak'];
const IZIN_JENIS = ['Izin', 'Sakit', 'Cuti', 'Alpa'];

// Huruf & angka tanpa yang mirip (0/O, 1/I) -> 32 karakter
const TOKEN_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

// ===================== ENDPOINT =====================

function doGet() {
  return json_({ ok: true, message: 'Absensi API aktif', version: VERSION });
}

function doPost(e) {
  let req;
  try {
    if (!e || !e.postData || e.postData.contents.length > CONFIG.MAX_POST_CHARS) {
      return json_({ ok: false, error: 'Data yang dikirim terlalu besar. Kurangi jumlah foto lalu coba lagi.' });
    }
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'Format request tidak valid' });
  }
  try {
    switch (req.action) {
      case 'status':   return json_(status_(req));
      case 'identify': return json_(identify_(req));
      case 'submit':   return json_(submit_(req));
      case 'cancel':   return json_(cancel_(req));
      default:
        return json_({ ok: false, error: 'Versi server tidak cocok. Hubungi Admin.' });
    }
  } catch (err) {
    Logger.log('Server error: ' + (err && err.stack || err));
    return json_({ ok: false, error: 'Server sedang gangguan. Coba lagi 1 menit lagi. Kalau tetap gagal, foto layar ini dan kirim ke Admin. (' + clean_(err && err.message).slice(0, 80) + ')' });
  }
}

// ===================== 1. CEK LOKASI =====================

function status_(req) {
  const loc = findLocation_(req.lat, req.lng);
  if (loc.error) return { ok: false, error: loc.error };
  if (!loc.valid) {
    const near = loc.nearestDistance == null ? null : Math.round(loc.nearestDistance);
    // Dicatat maksimal 1 baris per perangkat per 10 menit (endpoint ini bisa dipanggil tanpa QR)
    const device = deviceInfo_(req.device);
    const cache = CacheService.getScriptCache();
    const key = 'luar_' + (device.id || fmtCoord_(req.lat, req.lng)).replace(/[^\w]/g, '').slice(0, 200);
    if (!cache.get(key)) {
      cache.put(key, '1', 600);
      logAktivitas_({ percobaan: 'Cek lokasi', hasil: 'Ditolak', alasan: 'Di luar area' + (near != null ? ' (titik terdekat ' + near + ' m)' : ''),
        lokasi: fmtCoord_(req.lat, req.lng), akurasi: req.accuracy, device: device });
    }
    return {
      ok: true,
      valid: false,
      message: 'Lokasi ini belum terdaftar',
      nearest: near
    };
  }
  return { ok: true, valid: true, name: loc.location, distance: Math.round(loc.distance) };
}

// ===================== 2. KENALI KARYAWAN DARI QR =====================

function identify_(req) {
  const user = findUserByToken_(req.qr);
  if (!user) return { ok: true, valid: false, message: 'ID card tidak dikenali. Coba scan lagi; kalau tetap gagal, hubungi Admin.' };
  if (!isActive_(user.Aktif)) return { ok: true, valid: false, message: 'Akun kamu nonaktif. Hubungi Admin.' };
  const id = clean_(user.User_ID);
  const now = new Date();
  const records = recordsOf_(id);
  const next = decide_(records, now, user, {});
  return {
    ok: true,
    valid: true,
    userId: id,
    nama: clean_(user.Nama) || id,
    next: publicNext_(next, now, user, records)
  };
}

// ===================== 3. SIMPAN ABSEN =====================

/**
 * req: qr, photo (selfie base64), lat, lng, accuracy, gps, requestId, device {id, model, ip},
 *      panggilan (true kalau menjawab Ya di "Dipanggil lagi buat lembur?"), pemanggil,
 *      lembur (kalau Pulang + ajukan lembur): { pekerjaan, photos: [base64], times: [ms epoch] }
 */
function submit_(req) {
  const cache = CacheService.getScriptCache();
  const reqId = clean_(req.requestId).replace(/[^\w-]/g, '').slice(0, 64);
  const reqKey = reqId ? 'req_' + reqId : null;
  if (reqKey) {
    const prev = cache.get(reqKey);
    if (prev) {
      const p = JSON.parse(prev);
      if (p.pending) return { ok: false, error: 'Absen kamu masih diproses server. Tunggu 15 detik, lalu tekan kirim lagi.' };
      return p;   // kirim ulang setelah internet putus -> tidak dobel
    }
  }

  const user = findUserByToken_(req.qr);
  if (!user) return { ok: true, saved: false, canRetry: true, message: 'ID card tidak dikenali. Coba scan lagi; kalau tetap gagal, hubungi Admin.' };
  if (!isActive_(user.Aktif)) return { ok: true, saved: false, message: 'Akun kamu nonaktif. Hubungi Admin.' };
  const userId = clean_(user.User_ID);
  const nama = clean_(user.Nama) || userId;
  const device = deviceInfo_(req.device);
  const pemanggil = safeCell_(req.pemanggil, 60);
  if (req.panggilan === true && clean_(req.pemanggil).length < 2) {
    return { ok: false, error: 'Isi dulu siapa yang memanggil lembur.' };
  }

  const loc = findLocation_(req.lat, req.lng);
  if (loc.error) return { ok: false, error: loc.error };
  if (!loc.valid) {
    logAktivitas_({ userId: userId, nama: nama, percobaan: 'Absen', hasil: 'Ditolak', alasan: 'Di luar area',
      lokasi: fmtCoord_(req.lat, req.lng), akurasi: req.accuracy, device: device });
    return remember_(cache, reqKey, { ok: true, saved: false, nama: nama,
      message: 'Lokasi ini belum terdaftar. Absen ditolak.' });
  }

  const bytes = decodeJpeg_(req.photo);
  if (bytes.error) return { ok: false, error: bytes.error };

  // Validasi isi form lembur dulu (sebelum upload apa pun). lemburError = karyawan tetap di form lembur.
  let lemburIn = null;
  if (req.lembur) {
    lemburIn = cekLembur_(req.lembur);
    if (lemburIn.error) return { ok: true, saved: false, lemburError: true, nama: nama, message: lemburIn.error };
  }

  // Cek awal tanpa lock
  const pre = decide_(recordsOf_(userId), new Date(), user, req);
  if (pre.kind === 'confirm') return handleNotSaved_(pre, req, user, loc, device, null, new Date());   // tidak di-cache: dikirim ulang dengan jawaban
  if (lemburIn) {
    const cek = cekLemburSesi_(lemburIn, pre, user, new Date(), req.clientNow);
    if (cek.error) return { ok: true, saved: false, lemburError: true, nama: nama, message: cek.error };
  }
  if (pre.kind !== 'save') {
    return remember_(cache, reqKey, handleNotSaved_(pre, req, user, loc, device, bytes, new Date()));
  }

  // Tanda "sedang diproses": kalau HP kirim ulang saat upload foto masih berjalan, tidak diproses dua kali
  if (reqKey) cache.put(reqKey, JSON.stringify({ pending: true }), 180);

  let file = null;
  const fotoLembur = [];
  const buang = () => { if (file) file.setTrashed(true); fotoLembur.forEach(f => f.setTrashed(true)); };
  let result;
  let lock = null;
  try {
    file = savePhoto_(bytes, new Date(), userId, pre.action);
    if (lemburIn) {
      lemburIn.photos.forEach((p, i) => fotoLembur.push(savePhoto_(p, new Date(lemburIn.times[i]), userId, 'Lembur-' + (i + 1))));
    }

    lock = LockService.getScriptLock();
    if (!lock.tryLock(30000)) {
      lock = null;
      buang();
      if (reqKey) cache.remove(reqKey);
      return { ok: false, error: 'Server sedang sibuk. Tunggu sebentar, lalu tekan kirim lagi.' };
    }

    // Permintaan yang sama sudah selesai diproses (kiriman ulang)?
    if (reqKey) {
      const done = cache.get(reqKey);
      if (done && !JSON.parse(done).pending) { buang(); return JSON.parse(done); }
    }

    const now = new Date();
    const records = recordsOf_(userId);
    const next = decide_(records, now, user, req);   // cek ulang di dalam lock (anti dobel)

    if (lemburIn && !(next.kind === 'save' && next.action === 'Pulang')) {
      // Data berubah sejak layar konfirmasi dibuka: lembur tidak boleh hilang diam-diam
      buang();
      if (reqKey) cache.remove(reqKey);
      return { ok: true, saved: false, lemburError: true, nama: nama,
        message: 'Data absen kamu berubah sejak layar ini dibuka. Tekan KEMBALI, BATAL, lalu scan ulang.' };
    }

    if (next.kind !== 'save') {
      fotoLembur.forEach(f => f.setTrashed(true));
      if (next.kind === 'confirm') {
        file.setTrashed(true);
        if (reqKey) cache.remove(reqKey);
        return handleNotSaved_(next, req, user, loc, device, null, now);
      }
      // ignore: selfie tetap disimpan supaya Admin bisa lihat dia memang ada di lokasi
      file.setName(photoName_(now, userId, 'TidakDihitung'));
      result = handleNotSaved_(next, req, user, loc, device, file.getUrl(), now);
    } else {
      if (next.action !== pre.action) file.setName(photoName_(now, userId, next.action));
      // Sesi hari sebelumnya yang belum ditutup -> tutup dulu (Auto Pulang di Jam_Clock_Out)
      if (next.openPrev) tulisAutoPulang_([autoPulangRow_(next.openPrev, userId, nama, user, now)]);

      const acc = Math.round(toNum_(req.accuracy));
      const notes = [];
      if (isFinite(acc) && acc > loc.tolerance) notes.push('Akurasi GPS rendah (±' + acc + ' m)');
      suspiciousNotes_(req, loc, next.lastAny, now).forEach(n => notes.push(n));
      if (next.sesi === CONFIG.SESI_PANGGILAN && next.action === 'Masuk') notes.push('Dipanggil lembur oleh: ' + (pemanggil || '-'));

      const statuses = [next.status];
      const hpLain = deviceDipakaiOrangLain_(device.id, userId, now);
      if (hpLain) { statuses.push(STATUS.HP_LAIN); notes.push('Perangkat yang sama dipakai: ' + hpLain); }

      let lembur = null;
      if (next.action === 'Pulang' && lemburIn) {
        statuses[0] = STATUS.PULANG_LEMBUR;
        lembur = hitungLembur_(next.openMasuk, now, user);
      }
      const curiga = notes.some(n => n.indexOf('⚠') === 0);
      const perluCek = statuses.indexOf(STATUS.TELAT) !== -1 || statuses.indexOf(STATUS.HP_LAIN) !== -1 || curiga;

      const row = {
        Timestamp: now, User_ID: userId, Nama: nama, Jenis: next.action, Lokasi: loc.location,
        Akurasi_GPS_m: isFinite(acc) ? acc : '', Foto: '', Keterangan: notes.join('; '), Foto_URL: file.getUrl(),
        Status: statuses.join(', '), Sesi: next.sesi, Verifikasi: perluCek ? VERIF.MENUNGGU : '', Catatan_Admin: '',
        Device_ID: device.id, Device_Model: device.model, IP: device.ip
      };
      const r = appendAbsensi_(row);
      sheet_(CONFIG.SHEET_ABSENSI).getRange(r, colAbsensi_('Foto')).setRichTextValue(
        SpreadsheetApp.newRichTextValue().setText('Lihat Foto').setLinkUrl(file.getUrl()).build());

      let lemburOut = null;
      if (lembur) {
        const idL = 'L' + fmt_(now, 'yyMMddHHmmss') + '-' + userId.replace(/[^\w]/g, '');
        appendRow_(CONFIG.SHEET_LEMBUR, {
          ID_Lembur: idL, Tanggal: jamPadaTanggal_(next.openMasuk.time, 0), User_ID: userId, Nama: nama,
          Masuk: next.openMasuk.time, Pulang: now, Sesi: next.openMasuk.sesi || CONFIG.SESI_NORMAL,
          Pemanggil: safeCell_(next.openMasuk.pemanggil, 60),
          Lembur_Pagi_jam: lembur.pagi, Lembur_Sore_jam: lembur.sore, Lembur_Libur_jam: lembur.libur,
          Total_Diajukan_jam: lembur.total, Pekerjaan: safeCell_(lemburIn.pekerjaan, 1000),
          Foto_URL: fotoLembur.map(f => f.getUrl()).join('\n'), Status: 'Menunggu', Diputuskan_Oleh: '', Catatan: '',
          Jam_Foto: lemburIn.times.map(t => fmt_(new Date(t), 'dd/MM HH.mm')).join(', ')
        });
        lemburOut = { id: idL, pagi: lembur.pagi, sore: lembur.sore, libur: lembur.libur, total: lembur.total,
          masuk: fmt_(next.openMasuk.time, 'HH.mm'), pulang: fmt_(now, 'HH.mm') };
      }

      logAktivitas_({ time: now, userId: userId, nama: nama, percobaan: 'Absen', hasil: 'Dihitung: ' + next.action,
        alasan: row.Status, lokasi: loc.location, akurasi: acc, fotoUrl: file.getUrl(), device: device });
      SpreadsheetApp.flush();

      result = {
        ok: true, saved: true, jenis: next.action, status: next.action === 'Pulang' && lemburIn ? STATUS.PULANG_LEMBUR : next.status,
        sesi: next.sesi, nama: nama, userId: userId, waktu: fmt_(now, 'dd/MM/yyyy HH.mm.ss'), lokasi: loc.location,
        lembur: lemburOut, autoPulangKemarin: next.openPrev ? fmt_(next.openPrev.time, 'dd/MM') + ' (pulang dicatat ' +
          labelJam_(endMinutes_(user, next.openPrev.time)) + ')' : '',
        keterangan: ''
      };
    }
  } catch (err) {
    if (reqKey) cache.remove(reqKey);
    throw err;
  } finally {
    if (lock) lock.releaseLock();
  }
  return remember_(cache, reqKey, result);
}

/** Karyawan menekan Batal di pertanyaan "Dipanggil lagi buat lembur?" -> hanya dicatat di Log Aktivitas. */
function cancel_(req) {
  const user = findUserByToken_(req.qr);
  if (!user) return { ok: true };
  logAktivitas_({ userId: clean_(user.User_ID), nama: clean_(user.Nama), percobaan: 'Absen', hasil: 'Tidak dihitung',
    alasan: safeCell_(req.reason, 200) || 'Dibatalkan karyawan', lokasi: safeCell_(req.lokasi, 200), akurasi: req.accuracy,
    device: deviceInfo_(req.device) });
  return { ok: true };
}

/** Absen yang tidak disimpan ke tab Absensi: jeda < 1 jam, atau perlu konfirmasi panggilan lembur. */
/** fotoOrUrl: bytes selfie (diunggah di sini) atau URL foto yang sudah diunggah. */
function handleNotSaved_(next, req, user, loc, device, fotoOrUrl, now) {
  const userId = clean_(user.User_ID), nama = clean_(user.Nama) || userId;
  if (next.kind === 'confirm') {
    return { ok: true, saved: false, needConfirm: true, nama: nama, message: next.message };
  }
  // kind === 'ignore' -> foto tetap disimpan supaya Admin bisa lihat dia memang ada di lokasi
  let url = typeof fotoOrUrl === 'string' ? fotoOrUrl : '';
  if (fotoOrUrl && !url) { try { url = savePhoto_(fotoOrUrl, now, userId, 'TidakDihitung').getUrl(); } catch (err) { /* lewati */ } }
  logAktivitas_({ time: now, userId: userId, nama: nama, percobaan: 'Absen', hasil: 'Tidak dihitung',
    alasan: next.reason, lokasi: loc.location, akurasi: req.accuracy, fotoUrl: url, device: device });
  return { ok: true, saved: false, ignored: true, nama: nama, message: next.message };
}

// ===================== LOGIKA MASUK / PULANG =====================

/**
 * Tentukan apa yang terjadi dengan absen sekarang.
 *  kind 'save'    -> disimpan: action Masuk/Pulang, status, sesi
 *  kind 'ignore'  -> tidak dihitung (jeda < 60 menit), masuk Log Aktivitas
 *  kind 'confirm' -> sudah Pulang hari ini: tanya "Dipanggil lagi buat lembur?"
 */
function decide_(records, now, user, req) {
  const today = fmt_(now, 'yyyyMMdd');
  const lastAny = records.length ? records[records.length - 1] : null;
  const todays = records.filter(r => fmt_(r.time, 'yyyyMMdd') === today);
  const lastToday = todays.length ? todays[todays.length - 1] : null;
  const jeda = settingNum_(CONFIG.LABEL_JEDA, CONFIG.JEDA_DEFAULT);
  const panggilan = req && req.panggilan === true;

  // Sesi dari hari sebelumnya yang masih terbuka (lupa Pulang, reset belum jalan)
  const openPrev = lastAny && lastAny.jenis === 'Masuk' && fmt_(lastAny.time, 'yyyyMMdd') < today ? lastAny : null;

  // Sudah Pulang hari ini -> panggilan lembur?
  if (lastToday && lastToday.jenis === 'Pulang') {
    if (!panggilan) {
      return { kind: 'confirm', lastAny: lastAny,
        message: 'Kamu sudah absen PULANG jam ' + fmt_(lastToday.time, 'HH.mm') + '. Dipanggil lagi buat lembur?' };
    }
    return { kind: 'save', action: 'Masuk', status: CONFIG.SESI_PANGGILAN, sesi: CONFIG.SESI_PANGGILAN, lastAny: lastAny, openPrev: null };
  }

  // Jeda minimal dari absen terakhir yang dihitung
  // (hanya di hari yang sama: Pulang 23.50 lalu Masuk 00.10 tetap dua sesi)
  if (lastAny && jeda > 0 && fmt_(lastAny.time, 'yyyyMMdd') === today &&
      (now.getTime() - lastAny.time.getTime()) < jeda * 60000) {
    return { kind: 'ignore', lastAny: lastAny,
      reason: 'Diabaikan: jeda kurang dari ' + jeda + ' menit dari ' + lastAny.jenis + ' ' + fmt_(lastAny.time, 'HH.mm'),
      message: 'Absen ' + lastAny.jenis.toUpperCase() + ' kamu jam ' + fmt_(lastAny.time, 'HH.mm') + ' sudah tercatat. Aman, tidak perlu absen lagi.' };
  }

  // Sudah Masuk hari ini -> Pulang
  if (lastToday && lastToday.jenis === 'Masuk') {
    return { kind: 'save', action: 'Pulang', status: STATUS.PULANG, sesi: lastToday.sesi || CONFIG.SESI_NORMAL,
      openMasuk: lastToday, lastAny: lastAny, openPrev: null };
  }

  // Absen pertama hari ini -> Masuk
  return { kind: 'save', action: 'Masuk', status: statusMasuk_(now, user), sesi: CONFIG.SESI_NORMAL,
    lastAny: lastAny, openPrev: openPrev };
}

/** Tepat / Masuk awal / Telat dari Jam_Clock_In, "Absen masuk dibuka" dan "Toleransi telat" di tab Setting. */
function statusMasuk_(now, user) {
  const setting = user ? user[CONFIG.KOLOM_JAM_CLOCK_IN] : '';
  if (isFlexible_(setting)) return STATUS.TEPAT;
  if (!jadwalHari_(now)) return STATUS.LIBUR;   // hari libur: semua jam dihitung lembur, tidak ada telat
  const start = startMinutes_(user);
  const cur = menitDari_(now);
  if (cur < start - settingNum_(CONFIG.LABEL_BUKA_MASUK, CONFIG.BUKA_MASUK_DEFAULT)) return STATUS.AWAL;
  if (cur <= start + settingNum_(CONFIG.LABEL_TOLERANSI_TELAT, CONFIG.TOLERANSI_TELAT_DEFAULT)) return STATUS.TEPAT;
  return STATUS.TELAT;
}

function publicNext_(next, now, user, records) {
  const last = next.lastAny;
  const out = {
    kind: next.kind,
    action: next.kind === 'save' ? next.action : null,
    status: next.kind === 'save' ? next.status : '',
    sesi: next.kind === 'save' ? next.sesi : '',
    needConfirm: next.kind === 'confirm',
    message: next.message || '',
    canLembur: next.kind === 'save' && next.action === 'Pulang',
    libur: !jadwalHari_(now),
    lastText: last ? last.jenis.toUpperCase() + ' ' + fmtRel_(last.time, now) : 'Belum ada absensi',
    lemburRule: { minFoto: settingNum_(CONFIG.LABEL_FOTO_LEMBUR, CONFIG.FOTO_LEMBUR_DEFAULT),
      jarak: settingNum_(CONFIG.LABEL_JARAK_FOTO, CONFIG.JARAK_FOTO_DEFAULT), max: CONFIG.MAX_FOTO_LEMBUR }
  };
  if (next.kind === 'save' && next.action === 'Masuk') {
    out.jadwalMasuk = isFlexible_(user && user[CONFIG.KOLOM_JAM_CLOCK_IN]) ? '' : labelJam_(startMinutes_(user));
    // Kemarin lupa Pulang (ditutup otomatis)? Beri tahu karyawan.
    if (last && last.status === STATUS.AUTO) out.autoPulangKemarin = fmt_(last.time, 'dd/MM') + ' jam ' + fmt_(last.time, 'HH.mm');
    else if (next.openPrev) out.autoPulangKemarin = fmt_(next.openPrev.time, 'dd/MM') + ' jam ' + labelJam_(endMinutes_(user, next.openPrev.time));
  }
  if (out.canLembur) {
    const end = jamPadaTanggal_(next.openMasuk.time, endMinutes_(user, next.openMasuk.time));
    out.jadwalPulang = labelJam_(endMinutes_(user, next.openMasuk.time));
    out.awal = !out.libur && next.sesi !== CONFIG.SESI_PANGGILAN && now < end && fmt_(end, 'yyyyMMdd') === fmt_(now, 'yyyyMMdd');
    out.masukJam = fmt_(next.openMasuk.time, 'HH.mm');
    out.masukMs = next.openMasuk.time.getTime();
    out.serverNow = now.getTime();
    out.estimasi = hitungLembur_(next.openMasuk, now, user);
  }
  return out;
}

/** Semua absen yang DIHITUNG milik satu karyawan, urut waktu (14 hari terakhir cukup). */
function recordsOf_(userId) {
  const sh = sheet_(CONFIG.SHEET_ABSENSI);
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return [];
  const head = headOf_(sh);
  const iT = head.indexOf('Timestamp'), iU = head.indexOf('User_ID'), iJ = head.indexOf('Jenis');
  const iL = head.indexOf('Lokasi'), iS = head.indexOf('Sesi'), iK = head.indexOf('Keterangan'), iSt = head.indexOf('Status');
  if (iT < 0 || iU < 0 || iJ < 0) throw new Error('Sheet Absensi harus punya kolom Timestamp, User_ID, dan Jenis');
  const width = Math.max(iT, iU, iJ, iL, iS, iK, iSt) + 1;
  const from = Math.max(2, lastRow - 5000 + 1);   // cukup 5.000 baris terakhir (14 hari), supaya cepat saat ramai
  const rows = sh.getRange(from, 1, lastRow - from + 1, width).getValues();
  const uid = clean_(userId).toLowerCase();
  const batas = Date.now() - 14 * 86400000;
  const out = [];
  rows.forEach(r => {
    if (clean_(r[iU]).toLowerCase() !== uid) return;
    const jenis = normJenis_(r[iJ]);
    const time = parseTime_(r[iT]);
    if (!jenis || !time || time.getTime() < batas) return;
    const ket = iK >= 0 ? clean_(r[iK]) : '';
    const m = ket.match(/Dipanggil lembur oleh: ([^;]*)/);
    out.push({ time: time, jenis: jenis, lokasi: iL >= 0 ? clean_(r[iL]) : '',
      sesi: iS >= 0 ? clean_(r[iS]) : '', status: iSt >= 0 ? clean_(r[iSt]) : '', pemanggil: m ? m[1].trim() : '' });
  });
  out.sort((a, b) => a.time - b.time);
  return out;
}

/** Perangkat ini sudah dipakai karyawan lain hari ini? Kembalikan nama-namanya, atau ''. */
function deviceDipakaiOrangLain_(deviceId, userId, now) {
  const id = clean_(deviceId);
  if (!id || id === 'tanpa-penyimpanan' || id.indexOf('S-') === 0) return '';   // S- = ID sementara (browser tanpa penyimpanan)
  const kios = settingTeks_(CONFIG.LABEL_DEVICE_KIOS).split(/[,;\s]+/).filter(String);
  if (kios.indexOf(id) !== -1) return '';
  const sh = sheet_(CONFIG.SHEET_ABSENSI);
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return '';
  const head = headOf_(sh);
  const iT = head.indexOf('Timestamp'), iU = head.indexOf('User_ID'), iN = head.indexOf('Nama'), iD = head.indexOf('Device_ID');
  if (iD < 0) return '';
  const from = Math.max(2, lastRow - 1500);   // cukup baris terakhir
  const rows = sh.getRange(from, 1, lastRow - from + 1, Math.max(iT, iU, iN, iD) + 1).getValues();
  const today = fmt_(now, 'yyyyMMdd');
  const names = {};
  rows.forEach(r => {
    if (clean_(r[iD]) !== id) return;
    const t = parseTime_(r[iT]);
    if (!t || fmt_(t, 'yyyyMMdd') !== today) return;
    if (clean_(r[iU]).toLowerCase() === clean_(userId).toLowerCase()) return;
    names[clean_(r[iN]) || clean_(r[iU])] = true;
  });
  return Object.keys(names).join(', ');
}

// ===================== LEMBUR =====================

/** Cek isi form lembur dari website. Hasil { pekerjaan, photos: [bytes], times: [ms] } atau { error }. */
function cekLembur_(l) {
  const pekerjaan = clean_(l.pekerjaan).slice(0, 1000);
  if (pekerjaan.length < 5) return { error: 'Tulis pekerjaan lemburnya apa saja (minimal 1 kalimat).' };
  const photos = Array.isArray(l.photos) ? l.photos.slice(0, CONFIG.MAX_FOTO_LEMBUR) : [];
  const times = Array.isArray(l.times) ? l.times.slice(0, photos.length).map(Number) : [];
  const minFoto = settingNum_(CONFIG.LABEL_FOTO_LEMBUR, CONFIG.FOTO_LEMBUR_DEFAULT);
  if (photos.length < minFoto) return { error: 'Lembur butuh minimal ' + minFoto + ' foto kerja.' };
  const decoded = [];
  for (let i = 0; i < photos.length; i++) {
    const b = decodeJpeg_(photos[i]);
    if (b.error) return { error: 'Foto lembur ke-' + (i + 1) + ': ' + b.error };
    if (!isFinite(times[i]) || times[i] <= 0) return { error: 'Jam foto lembur ke-' + (i + 1) + ' tidak terbaca. Hapus foto itu dan ambil ulang.' };
    decoded.push(b);
  }
  return { pekerjaan: pekerjaan, photos: decoded, times: times };
}

/**
 * Cek foto lembur terhadap sesi kerja: semua foto harus diambil di sesi ini
 * (paling cepat 15 menit sebelum Masuk, paling lambat sekarang + 5 menit), jarak foto pertama-terakhir cukup,
 * dan memang ada jam lembur. clientNow = jam HP saat kirim, untuk mengoreksi jam HP yang salah.
 */
function cekLemburSesi_(lemburIn, next, user, now, clientNow) {
  if (next.kind !== 'save' || next.action !== 'Pulang') {
    return { error: 'Absen ini tidak tercatat sebagai PULANG, jadi lembur tidak bisa diajukan. Tekan KEMBALI, BATAL, lalu scan ulang.' };
  }
  const cn = Number(clientNow);
  const offset = isFinite(cn) && cn > 0 && Math.abs(now.getTime() - cn) > 2 * 60000 ? now.getTime() - cn : 0;
  if (offset) lemburIn.times = lemburIn.times.map(t => t + offset);   // jam HP beda dengan server -> disamakan
  const times = lemburIn.times;
  const awal = next.openMasuk.time.getTime() - CONFIG.FOTO_LEMBUR_SEBELUM_MASUK_MENIT * 60000;
  const akhir = now.getTime() + 5 * 60000;
  for (let i = 0; i < times.length; i++) {
    if (times[i] < awal || times[i] > akhir) {
      return { error: 'Foto ke-' + (i + 1) + ' diambil ' + fmt_(new Date(times[i]), 'dd/MM HH.mm') + ', di luar sesi kerja kamu (Masuk ' +
        fmt_(next.openMasuk.time, 'dd/MM HH.mm') + '). Pakai foto yang diambil setelah absen Masuk.' };
    }
  }
  const jarak = settingNum_(CONFIG.LABEL_JARAK_FOTO, CONFIG.JARAK_FOTO_DEFAULT);
  const span = (Math.max.apply(null, times) - Math.min.apply(null, times)) / 60000;
  if (jarak > 0 && span < jarak) {
    return { error: 'Foto pertama dan terakhir baru berjarak ' + Math.floor(span) + ' menit, minimal ' + jarak + ' menit. ' +
      'Kalau lupa foto saat mulai lembur: pilih PULANG biasa, lalu lapor ke Pak Ahmad/Admin di grup WA supaya lemburnya diinput manual.' };
  }
  const est = hitungLembur_(next.openMasuk, now, user);
  if (!(est.total > 0)) {
    return { error: 'Belum ada jam lembur (kurang dari 30 menit di luar jadwal ' + labelJam_(startMinutes_(user)) + '-' +
      labelJam_(endMinutes_(user, next.openMasuk.time)) + '). Tekan KEMBALI lalu pilih PULANG biasa.' };
  }
  return { ok: true };
}

/**
 * Jam lembur satu sesi (Masuk -> Pulang), dibulatkan ke bawah per 30 menit:
 *  pagi  = jam sebelum jadwal masuk, sore = jam sesudah jadwal pulang,
 *  libur = semua jam kalau hari itu libur (Setting tanpa Jam_Masuk, contoh Minggu).
 */
function hitungLembur_(masuk, pulang, user) {
  const a = masuk.time.getTime(), b = pulang.getTime();
  const hari = jadwalHari_(masuk.time);
  const bulat = ms => Math.floor(Math.max(0, ms) / 1800000) * 0.5;
  if (!hari) {
    const libur = bulat(b - a);
    return { pagi: 0, sore: 0, libur: libur, total: libur };
  }
  const s = jamPadaTanggal_(masuk.time, startMinutes_(user)).getTime();
  const e = jamPadaTanggal_(masuk.time, endMinutes_(user, masuk.time)).getTime();
  const pagi = isFlexible_(user ? user[CONFIG.KOLOM_JAM_CLOCK_IN] : '') ? 0 : bulat(Math.min(b, s) - a);   // Fleksibel: tidak ada lembur pagi
  const sore = bulat(b - Math.max(a, e));
  return { pagi: pagi, sore: sore, libur: 0, total: pagi + sore };
}

/** Jadwal hari itu dari tab Setting baris 1-8 (No_Hari, Hari, Jam_Masuk, Jam_Pulang). null = libur. */
function jadwalHari_(date) {
  const cache = CacheService.getScriptCache();
  let rows = cache.get('jadwal_hari');
  if (rows) rows = JSON.parse(rows);
  else {
    rows = {};
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CONFIG.SHEET_ATURAN);
    if (sh) {
      const vals = sh.getRange(1, 1, Math.min(9, sh.getMaxRows()), 4).getDisplayValues();
      vals.forEach(v => {
        const no = parseInt(clean_(v[0]), 10);
        if (no >= 1 && no <= 7) {
          rows[no] = { libur: clean_(v[2]) === '', masuk: parseClock_(v[2]), pulang: parseClock_(v[3]) };
          if (!rows[no].libur && rows[no].masuk == null) Logger.log('Setting baris hari ' + no + ': Jam_Masuk "' + v[2] + '" tidak terbaca');
        }
      });
    }
    cache.put('jadwal_hari', JSON.stringify(rows), 300);
  }
  const no = Number(fmt_(date, 'u'));   // 1 = Senin ... 7 = Minggu
  const r = rows[no];
  if (!r) return { masuk: null, pulang: null };   // tab Setting tidak ada -> anggap hari kerja
  if (r.libur) return null;
  return r;
}

/** Jam pulang jadwal (menit): Jam_Clock_Out karyawan, tapi tidak lewat Jam_Pulang hari itu di Setting (contoh Sabtu 13:00). */
function endMinutes_(user, date) {
  let out = parseClock_(user ? user[CONFIG.KOLOM_JAM_CLOCK_OUT] : '');
  if (out == null) out = parseClock_(CONFIG.JAM_CLOCK_OUT_DEFAULT);
  const hari = date ? jadwalHari_(date) : null;
  if (hari && hari.pulang != null && hari.pulang < out) out = hari.pulang;
  return out;
}

// ===================== RESET 00.00 (LUPA PULANG) =====================

/** Jalankan SEKALI dari menu: pasang reset otomatis + refresh Antrian tiap 15 menit. */
function pasangTriggerReset() {
  ScriptApp.getProjectTriggers().forEach(t => {
    const h = t.getHandlerFunction();
    if (h === 'cekResetOtomatis') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('cekResetOtomatis').timeBased().everyMinutes(15).create();
  cekResetOtomatis();
  notify_('Aktif: tiap 15 menit sistem menutup absen Masuk hari sebelumnya yang lupa Pulang (Auto Pulang di Jam_Clock_Out) dan memperbarui tab Antrian.');
}

/** Dipanggil trigger tiap 15 menit. */
function cekResetOtomatis() {
  resetLupaPulang_(new Date());
  try { refreshAntrian_(); } catch (err) { Logger.log('Antrian: ' + err.message); }
}

/** Menu: jalankan reset sekarang. */
function resetSekarang() {
  const n = resetLupaPulang_(new Date());
  notify_(n ? n + ' absen Masuk yang lupa Pulang sudah ditutup (Auto Pulang).' : 'Tidak ada yang perlu ditutup.');
}

/** Tutup semua absen Masuk dari hari SEBELUM hari ini yang belum ada Pulang-nya. */
function resetLupaPulang_(now) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return 0;
  try {
    const users = {};
    readUsers_().forEach(u => { if (clean_(u.User_ID)) users[clean_(u.User_ID).toLowerCase()] = u; });
    const lastAll = lastRecordsAll_();
    const today = fmt_(now, 'yyyyMMdd');
    const rows = [];
    Object.keys(lastAll).forEach(uid => {
      const last = lastAll[uid];
      if (last.jenis !== 'Masuk' || fmt_(last.time, 'yyyyMMdd') >= today) return;
      const u = users[uid] || {};
      rows.push(autoPulangRow_(last, last.userId, clean_(u.Nama) || last.nama || last.userId, u, now));
    });
    tulisAutoPulang_(rows);
    return rows.length;
  } finally {
    lock.releaseLock();
  }
}

/** Baris Auto Pulang: tanggal Masuk + jam pulang jadwal. Sesi panggilan lembur yang lupa ditutup = 1 menit setelah Masuk. */
function autoPulangRow_(last, userId, nama, user, now) {
  const out = endMinutes_(user, last.time);
  let waktu = jamPadaTanggal_(last.time, out);
  if (!(waktu > last.time)) waktu = new Date(last.time.getTime() + 60000);
  if (waktu > now) waktu = new Date(now.getTime() - 1000);
  return {
    Timestamp: waktu, User_ID: userId, Nama: nama, Jenis: 'Pulang', Lokasi: last.lokasi || '', Akurasi_GPS_m: '', Foto: '',
    Keterangan: CONFIG.TANDA_AUTO_PULANG + ': lupa absen Pulang, ditutup otomatis di jam pulang jadwal (' + labelJam_(out) +
      '). Dihitung jam kerja biasa, bukan lembur.',
    Foto_URL: '', Status: STATUS.AUTO, Sesi: CONFIG.SESI_AUTO, Verifikasi: VERIF.MENUNGGU, Catatan_Admin: '',
    Device_ID: '', Device_Model: '', IP: ''
  };
}

function tulisAutoPulang_(rows) {
  rows.forEach(r => appendAbsensi_(r));
  if (rows.length) SpreadsheetApp.flush();
}

/** Absen terakhir SEMUA karyawan (sekali baca sheet). Kunci = User_ID huruf kecil. */
function lastRecordsAll_() {
  const sh = sheet_(CONFIG.SHEET_ABSENSI);
  const lastRow = sh.getLastRow();
  const out = {};
  if (lastRow < 2) return out;
  const head = headOf_(sh);
  const iT = head.indexOf('Timestamp'), iU = head.indexOf('User_ID'), iN = head.indexOf('Nama');
  const iJ = head.indexOf('Jenis'), iL = head.indexOf('Lokasi');
  const rows = sh.getRange(2, 1, lastRow - 1, Math.max(iT, iU, iN, iJ, iL) + 1).getValues();
  rows.forEach(r => {
    const id = clean_(r[iU]);
    const uid = id.toLowerCase();
    const jenis = normJenis_(r[iJ]);
    const time = parseTime_(r[iT]);
    if (!uid || !jenis || !time) return;
    if (!out[uid] || time > out[uid].time) {
      out[uid] = { time: time, jenis: jenis, lokasi: iL >= 0 ? clean_(r[iL]) : '', userId: id, nama: clean_(r[iN]) };
    }
  });
  return out;
}

// ===================== ANTRIAN ADMIN =====================

/** Menu: perbarui tab Antrian sekarang. */
function perbaruiAntrian() {
  const n = refreshAntrian_();
  notify_('Tab Antrian diperbarui: ' + n + ' baris perlu ditindaklanjuti.');
}

/**
 * Tulis ulang tab Antrian (hanya baca, tindakan dilakukan di tab sumbernya):
 *  1. Perlu cek     : Absensi Verifikasi = Menunggu, selain Auto Pulang -> isi Verifikasi di tab Absensi
 *  2. Belum absen   : karyawan aktif tanpa absen Masuk & tanpa Izin di hari kerja kemarin -> isi tab Izin
 *  3. Lembur menunggu: tab Lembur Status = Menunggu -> ubah Status di tab Lembur
 *  4. Lupa Pulang   : Absensi Status Auto Pulang & Verifikasi Menunggu -> isi Verifikasi / koreksi jam
 */
function refreshAntrian_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(CONFIG.SHEET_ANTRIAN) || ss.insertSheet(CONFIG.SHEET_ANTRIAN);
  const now = new Date();
  const out = [];
  ensureHeaders_(CONFIG.SHEET_ABSENSI);
  const W = 7;
  const pad = r => { while (r.length < W) r.push(''); return r.slice(0, W); };
  const tgl = (v, p) => { const t = parseTime_(v); return t ? fmt_(t, p) : clean_(v); };
  const q = v => String(v).replace(/"/g, '""');
  const linkBaris = (shName, row) => {
    const t = ss.getSheetByName(shName);
    return t ? '=HYPERLINK("#gid=' + t.getSheetId() + '&range=A' + row + '","Buka baris ' + row + '")' : shName + ' baris ' + row;
  };
  const linkFoto = url => (/^https:\/\//.test(url) ? '=HYPERLINK("' + q(url) + '","Lihat foto")' : '');
  let total = 0;

  // Data Absensi
  const abs = sheet_(CONFIG.SHEET_ABSENSI);
  const head = headOf_(abs);
  const lastRow = abs.getLastRow();
  const vals = lastRow >= 2 ? abs.getRange(2, 1, lastRow - 1, head.length).getValues() : [];
  const ix = n => head.indexOf(n);
  const perluCek = [], lupa = [];
  vals.forEach((r, i) => {
    if (clean_(r[ix('Verifikasi')]) !== VERIF.MENUNGGU) return;
    const auto = clean_(r[ix('Status')]) === STATUS.AUTO;
    const line = [tgl(r[ix('Timestamp')], 'dd/MM/yyyy HH.mm'), clean_(r[ix('Nama')]), auto ? clean_(r[ix('Lokasi')]) : clean_(r[ix('Jenis')]),
      clean_(r[ix('Status')]), clean_(r[ix('Keterangan')]).slice(0, 200), linkBaris(CONFIG.SHEET_ABSENSI, i + 2), linkFoto(clean_(r[ix('Foto_URL')]))];
    if (auto) lupa.push(line); else perluCek.push(line);
  });

  // Belum absen: hari kerja terakhir sebelum hari ini
  const kemarin = hariKerjaSebelum_(now);
  const sudah = {};
  vals.forEach(r => {
    const t = parseTime_(r[ix('Timestamp')]);
    if (t && fmt_(t, 'yyyyMMdd') === fmt_(kemarin, 'yyyyMMdd') && normJenis_(r[ix('Jenis')]) === 'Masuk') sudah[clean_(r[ix('User_ID')]).toLowerCase()] = true;
  });
  const izinSh = ss.getSheetByName(CONFIG.SHEET_IZIN);
  if (izinSh && izinSh.getLastRow() >= 2) {
    izinSh.getRange(2, 1, izinSh.getLastRow() - 1, 2).getValues().forEach(r => {
      const t = parseTime_(r[0]);
      if (t && fmt_(t, 'yyyyMMdd') === fmt_(kemarin, 'yyyyMMdd')) sudah[clean_(r[1]).toLowerCase()] = true;
    });
  }
  const belum = [];
  readUsers_().forEach(u => {
    const id = clean_(u.User_ID);
    if (!id || !isActive_(u.Aktif) || sudah[id.toLowerCase()]) return;
    belum.push([fmt_(kemarin, 'dd/MM/yyyy'), clean_(u.Nama) || id, id, '', 'Isi Izin/Sakit/Cuti/Alpa di tab Izin', '', '']);
  });

  // Lembur menunggu
  const lem = [];
  const lSh = ss.getSheetByName(CONFIG.SHEET_LEMBUR);
  if (lSh && lSh.getLastRow() >= 2) {
    const lh = headOf_(lSh);
    lSh.getRange(2, 1, lSh.getLastRow() - 1, lh.length).getValues().forEach((r, i) => {
      if (clean_(r[lh.indexOf('Status')]) !== 'Menunggu') return;
      lem.push([tgl(r[lh.indexOf('Tanggal')], 'dd/MM/yyyy'), clean_(r[lh.indexOf('Nama')]), clean_(r[lh.indexOf('Sesi')]),
        r[lh.indexOf('Total_Diajukan_jam')] + ' jam', clean_(r[lh.indexOf('Pekerjaan')]).slice(0, 200),
        linkBaris(CONFIG.SHEET_LEMBUR, i + 2), linkFoto(clean_(r[lh.indexOf('Foto_URL')]).split('\n')[0])]);
    });
  }

  const judulBaris = [];
  const blok = (judul, petunjuk, kolom, rows) => {
    judulBaris.push(out.length + 1);
    out.push(pad([judul + ' (' + rows.length + ')']));
    out.push(pad([petunjuk]));
    out.push(pad(kolom));
    rows.forEach(r => out.push(pad(r)));
    if (!rows.length) out.push(pad(['Kosong']));
    out.push(pad([]));
    total += rows.length;
  };
  out.push(pad(['ANTRIAN ADMIN', 'Diperbarui ' + fmt_(now, 'dd/MM/yyyy HH.mm'),
    'Dibuat ulang otomatis tiap 15 menit. Jangan ketik di sini. Sudah dikerjakan tapi masih muncul? Menu Absensi BETA > Perbarui Antrian sekarang.']));
  out.push(pad([]));
  blok('1. PERLU CEK', 'Klik "Buka baris", lalu isi kolom Verifikasi di tab Absensi: Diterima / Tetap telat / Ditolak, plus Catatan_Admin.',
    ['Waktu', 'Nama', 'Jenis', 'Status', 'Keterangan', 'Letak', 'Foto'], perluCek);
  blok('2. BELUM ABSEN', 'Karyawan aktif tanpa absen Masuk di hari kerja terakhir. Isi tab Izin.',
    ['Tanggal', 'Nama', 'User_ID', '', 'Tindakan', '', ''], belum);
  blok('3. LEMBUR MENUNGGU', 'Cek foto dan pekerjaan, lalu ubah Status di tab Lembur: Disetujui / Ditolak.',
    ['Tanggal', 'Nama', 'Sesi', 'Diajukan', 'Pekerjaan', 'Letak', 'Foto'], lem);
  blok('4. LUPA PULANG', 'Sudah ditutup Auto Pulang. Kalau karyawan lapor jam pulang asli, ubah jamnya di tab Absensi, lalu isi Verifikasi.',
    ['Pulang dicatat', 'Nama', 'Lokasi', 'Status', 'Keterangan', 'Letak', ''], lupa);

  sh.clear();
  sh.getRange(1, 1, out.length, W).setValues(out);
  sh.getRange(1, 1).setFontWeight('bold').setFontSize(13);
  judulBaris.forEach(r => sh.getRange(r, 1).setFontWeight('bold').setFontSize(12));
  return total;
}

function hariKerjaSebelum_(now) {
  let d = new Date(now.getTime() - 86400000);
  for (let i = 0; i < 7; i++) {
    if (jadwalHari_(d)) return d;
    d = new Date(d.getTime() - 86400000);
  }
  return new Date(now.getTime() - 86400000);
}

// ===================== KUNCI MINGGUAN =====================

/**
 * Menu: kunci data sampai hari Minggu kemarin. Baris Absensi & Lembur sebelum Senin ini diproteksi
 * (hanya pemilik spreadsheet yang bisa mengubah). Tanggal kunci ditulis di tab Setting.
 */
function kunciMingguLalu() {
  const now = new Date();
  const senin = jamPadaTanggal_(new Date(now.getTime() - (Number(fmt_(now, 'u')) - 1) * 86400000), 0);
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  // Jangan kunci kalau masih ada yang belum diputuskan (Admin tidak bisa mengubahnya lagi setelah dikunci)
  let belum = 0;
  [[CONFIG.SHEET_ABSENSI, 'Timestamp', 'Verifikasi'], [CONFIG.SHEET_LEMBUR, 'Pulang', 'Status']].forEach(([name, kolT, kolS]) => {
    const sh = ss.getSheetByName(name);
    if (!sh || sh.getLastRow() < 2) return;
    const head = headOf_(sh);
    const iT = head.indexOf(kolT), iS = head.indexOf(kolS);
    if (iT < 0 || iS < 0) return;
    sh.getRange(2, 1, sh.getLastRow() - 1, head.length).getValues().forEach(r => {
      const d = parseTime_(r[iT]);
      if (d && d < senin && clean_(r[iS]) === 'Menunggu') belum++;
    });
  });
  if (belum) {
    notify_('Belum dikunci: masih ada ' + belum + ' item minggu lalu yang statusnya Menunggu (lihat tab Antrian). Selesaikan dulu, lalu jalankan menu ini lagi.');
    return;
  }

  let n = 0;
  [CONFIG.SHEET_ABSENSI, CONFIG.SHEET_LEMBUR].forEach(name => {
    const sh = ss.getSheetByName(name);
    if (!sh || sh.getLastRow() < 2) return;
    const head = headOf_(sh);
    const iT = name === CONFIG.SHEET_ABSENSI ? head.indexOf('Timestamp') : head.indexOf('Pulang');
    const times = sh.getRange(2, iT + 1, sh.getLastRow() - 1, 1).getValues();
    // Hanya baris berurutan dari atas yang semuanya sebelum Senin (baris minggu ini tidak ikut terkunci)
    let last = 0;
    for (let i = 0; i < times.length; i++) {
      const d = parseTime_(times[i][0]);
      if (d && d >= senin) break;
      last = i + 2;
    }
    if (!last) return;
    sh.getProtections(SpreadsheetApp.ProtectionType.RANGE).forEach(p => {
      if (p.getDescription().indexOf('Kunci mingguan') === 0) p.remove();
    });
    const p = sh.getRange(2, 1, last - 1, sh.getLastColumn()).protect()
      .setDescription('Kunci mingguan sampai ' + fmt_(new Date(senin.getTime() - 1000), 'dd/MM/yyyy'));
    p.removeEditors(p.getEditors());
    if (p.canDomainEdit()) p.setDomainEdit(false);
    n += last - 1;
  });
  tulisSetting_(CONFIG.LABEL_KUNCI, fmt_(new Date(senin.getTime() - 1000), 'dd/MM/yyyy'),
    'Diisi otomatis oleh menu Kunci data minggu lalu.');
  notify_('Data sampai ' + fmt_(new Date(senin.getTime() - 1000), 'dd/MM/yyyy') + ' dikunci (' + n + ' baris). Koreksi setelah ini hanya oleh pemilik spreadsheet.');
}

// ===================== LOG AKTIVITAS =====================

function logAktivitas_(o) {
  try {
    const d = o.device || {};
    appendRow_(CONFIG.SHEET_LOG, {
      Timestamp: o.time || new Date(), User_ID: o.userId || '', Nama: o.nama || '', Percobaan: o.percobaan || '',
      Hasil: o.hasil || '', Alasan: safeCell_(o.alasan, 300), Lokasi: safeCell_(o.lokasi, 200),
      Akurasi_GPS_m: isFinite(Math.round(toNum_(o.akurasi))) ? Math.round(toNum_(o.akurasi)) : '',
      Foto_URL: o.fotoUrl || '', Device_ID: safeCell_(d.id, 100), Device_Model: safeCell_(d.model, 100), IP: safeCell_(d.ip, 60)
    });
  } catch (err) { Logger.log('Log gagal: ' + err.message); }
}

function fmtCoord_(lat, lng) {
  const a = toNum_(lat), b = toNum_(lng);
  return isFinite(a) && isFinite(b) ? a.toFixed(6) + ', ' + b.toFixed(6) : '';
}

// ===================== TULIS BARIS =====================

/** Tambah satu baris ke Absensi menurut nama kolom. Mengembalikan nomor baris. */
function appendAbsensi_(obj) {
  ensureHeaders_(CONFIG.SHEET_ABSENSI);
  return appendRow_(CONFIG.SHEET_ABSENSI, obj);
}

function appendRow_(name, obj) {
  const sh = ensureHeaders_(name);
  const head = headOf_(sh);
  const row = head.map(h => (h in obj ? obj[h] : ''));
  sh.appendRow(row);   // atomik: dua permintaan bersamaan tidak saling timpa
  return sh.getLastRow();
}

function colAbsensi_(name) {
  return headOf_(sheet_(CONFIG.SHEET_ABSENSI)).indexOf(name) + 1;
}

/** Pastikan tab ada dan semua judul kolom wajib ada (kolom baru ditambah di kanan, tidak menggeser yang lama). */
function ensureHeaders_(name) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  const want = HEADERS[name];
  if (!want) return sh;
  const cache = CacheService.getScriptCache();
  if (cache.get('head_ok_' + name)) return sh;
  const lastCol = Math.max(1, sh.getLastColumn());
  const head = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(h => clean_(h));
  let lastFilled = 0;
  head.forEach((h, i) => { if (h) lastFilled = i + 1; });
  const missing = want.filter(h => head.indexOf(h) === -1);
  if (missing.length) {
    if (lastFilled + missing.length > sh.getMaxColumns()) sh.insertColumnsAfter(sh.getMaxColumns(), lastFilled + missing.length - sh.getMaxColumns());
    sh.getRange(1, lastFilled + 1, 1, missing.length).setValues([missing]).setFontWeight('bold');
    if (!sh.getFrozenRows()) sh.setFrozenRows(1);
  }
  cache.put('head_ok_' + name, '1', 600);
  return sh;
}

function headOf_(sh) {
  return sh.getRange(1, 1, 1, Math.max(1, sh.getLastColumn())).getValues()[0].map(h => clean_(h));
}

function decodeJpeg_(b64) {
  const photo = String(b64 || '');
  if (!photo || photo.length > CONFIG.MAX_PHOTO_BASE64) return { error: 'Foto tidak valid atau terlalu besar' };
  let bytes;
  try { bytes = Utilities.base64Decode(photo); } catch (err) { return { error: 'Foto tidak valid' }; }
  if (bytes.length < 3 || bytes[0] !== -1 || bytes[1] !== -40) return { error: 'Foto harus berformat JPEG' };
  return bytes;
}

// ===================== SETTING =====================

function settingNum_(label, def) {
  const v = settingAngka_(label, def);
  return v == null ? 0 : v;
}

function tulisSetting_(label, nilai, catatan) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CONFIG.SHEET_ATURAN);
  if (!sh) return;
  const vals = sh.getDataRange().getDisplayValues();
  for (let r = 0; r < vals.length; r++) {
    if (clean_(vals[r][0]) === label) { sh.getRange(r + 1, 3).setValue(nilai); return; }
  }
  sh.getRange(sh.getLastRow() + 1, 1, 1, 4).setValues([[label, '', nilai, catatan || '']]);
}

function menitDari_(date) {
  const t = fmt_(date, 'HH:mm').split(':').map(Number);
  return t[0] * 60 + t[1];
}

// ===================== MENU & SETUP =====================

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Absensi BETA')
    .addItem('1. Siapkan tab beta (jalankan sekali)', 'setupBeta')
    .addItem('2. Aktifkan reset 00.00 + Antrian otomatis', 'pasangTriggerReset')
    .addSeparator()
    .addItem('Perbarui Antrian sekarang', 'perbaruiAntrian')
    .addItem('Jalankan reset lupa Pulang sekarang', 'resetSekarang')
    .addItem('Kunci data minggu lalu', 'kunciMingguLalu')
    .addSeparator()
    .addItem('Buat kode QR karyawan', 'buatKodeQR')
    .addItem('Ganti kode QR (baris terpilih)', 'gantiKodeQRTerpilih')
    .addItem('Siapkan kolom Jam_Clock_In', 'siapkanJamClockIn')
    .addItem('Aktifkan backup harian', 'pasangTriggerBackup')
    .addToUi();
}

/**
 * Jalankan SEKALI di salinan: buat tab Log Aktivitas, Lembur, Izin, Antrian; tambah kolom baru di Absensi;
 * tambah baris setting beta di tab Setting; pasang dropdown. Tidak menghapus data apa pun.
 */
function setupBeta() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const tzLama = ss.getSpreadsheetTimeZone();
  CacheService.getScriptCache().removeAll(Object.keys(HEADERS).map(n => 'head_ok_' + n));
  Object.keys(HEADERS).forEach(n => ensureHeaders_(n));

  const abs = sheet_(CONFIG.SHEET_ABSENSI);
  formatCol_(abs, 'Timestamp', 'dd/MM/yyyy HH:mm:ss');
  formatCol_(abs, 'User_ID', '@');
  dropdown_(abs, 'Verifikasi', [VERIF.MENUNGGU, VERIF.TERIMA, VERIF.TETAP_TELAT, VERIF.TOLAK]);
  const lem = sheet_(CONFIG.SHEET_LEMBUR);
  formatCol_(lem, 'Tanggal', 'dd/MM/yyyy');
  formatCol_(lem, 'Masuk', 'dd/MM/yyyy HH:mm');
  formatCol_(lem, 'Pulang', 'dd/MM/yyyy HH:mm');
  dropdown_(lem, 'Status', LEMBUR_STATUS);
  const izin = sheet_(CONFIG.SHEET_IZIN);
  formatCol_(izin, 'Tanggal', 'dd/MM/yyyy');
  dropdown_(izin, 'Jenis', IZIN_JENIS);
  formatCol_(sheet_(CONFIG.SHEET_LOG), 'Timestamp', 'dd/MM/yyyy HH:mm:ss');

  // Baris setting beta (yang sudah ada tidak diubah)
  settingAngka_(CONFIG.LABEL_JEDA, CONFIG.JEDA_DEFAULT, true,
    'Absen kurang dari segini menit setelah absen yang dihitung tidak dihitung (masuk Log Aktivitas).');
  settingAngka_(CONFIG.LABEL_FOTO_LEMBUR, CONFIG.FOTO_LEMBUR_DEFAULT, true, 'Jumlah minimal foto kerja di form lembur.');
  settingAngka_(CONFIG.LABEL_JARAK_FOTO, CONFIG.JARAK_FOTO_DEFAULT, true,
    'Foto lembur pertama dan terakhir harus berjarak minimal segini menit.');
  settingAngka_(CONFIG.LABEL_BUKA_MASUK, CONFIG.BUKA_MASUK_DEFAULT, true,
    'BETA: absen sebelum Jam_Clock_In dikurangi segini menit = Masuk awal (jam sebelum jadwal hanya dibayar lewat lembur). Tidak menolak absen.');
  settingAngka_(CONFIG.LABEL_TOLERANSI_TELAT, CONFIG.TOLERANSI_TELAT_DEFAULT, true,
    'Telat kalau absen Masuk lewat Jam_Clock_In + segini menit.');
  settingTeks_(CONFIG.LABEL_DEVICE_KIOS, true,
    'BETA: Device_ID HP bersama di lokasi (lihat kolom Device_ID di Absensi), pisah koma. HP ini tidak diberi tanda "HP dipakai orang lain".');
  CacheService.getScriptCache().remove('jadwal_hari');
  formatCol_(sheet_(CONFIG.SHEET_USER), CONFIG.KOLOM_JAM_CLOCK_OUT, '@');

  rootFolder_();
  refreshAntrian_();
  const cekJadwal = [1, 2, 3, 4, 5, 6, 7].map(no => {
    const d = new Date(Date.UTC(2026, 11, 13 + no, 5));   // 14/12/2026 = Senin
    const j = jadwalHari_(d);
    return ['', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min'][no] + ' ' + (j ? (j.masuk == null ? '?' : labelJam_(j.masuk)) + '-' + (j.pulang == null ? '?' : labelJam_(j.pulang)) : 'libur');
  }).join(', ');
  notify_('Setup beta selesai. Tab Log Aktivitas, Lembur, Izin, Antrian siap.\n\nJadwal terbaca dari tab Setting: ' + cekJadwal +
    (tzLama !== CONFIG.TZ ? '\n\nPERHATIAN: zona waktu spreadsheet ini ' + tzLama + ', bukan ' + CONFIG.TZ +
      '. Ubah di File > Setelan sebelum dipakai (tidak diubah otomatis supaya data lama tidak bergeser).' : '') +
    '\n\nLanjut: menu Absensi BETA > 2. Aktifkan reset 00.00 + Antrian otomatis.');
}

function dropdown_(sh, header, list) {
  try {
    const c = headOf_(sh).indexOf(header) + 1;
    if (c < 1 || sh.getMaxRows() < 2) return;
    const rule = SpreadsheetApp.newDataValidation().requireValueInList(list, true).setAllowInvalid(true).build();
    sh.getRange(2, c, sh.getMaxRows() - 1, 1).setDataValidation(rule);
  } catch (err) { /* lewati */ }
}

/** Alias lama: setup() = setupBeta(). */
function setup() { setupBeta(); }

/**
 * Trigger sederhana: saat Status di tab Lembur diubah, isi Diputuskan_Oleh (email kalau terbaca) + jamnya.
 * Catatan: untuk akun Gmail biasa email pengedit lain sering tidak terbaca -> ditulis "Admin".
 */
function onEdit(e) {
  try {
    if (!e || !e.range) return;
    const sh = e.range.getSheet();
    if (sh.getName() !== CONFIG.SHEET_LEMBUR || e.range.getRow() < 2 || e.range.getNumRows() !== 1) return;
    const head = headOf_(sh);
    if (e.range.getColumn() !== head.indexOf('Status') + 1) return;
    const c = head.indexOf('Diputuskan_Oleh') + 1;
    if (c < 1) return;
    const v = clean_(e.range.getValue());
    let siapa = '';
    try { siapa = Session.getActiveUser().getEmail(); } catch (err) { /* lewati */ }
    sh.getRange(e.range.getRow(), c).setValue(v && v !== 'Menunggu' ? (siapa || 'Admin') + ' · ' + fmt_(new Date(), 'dd/MM/yyyy HH.mm') : '');
  } catch (err) { /* jangan ganggu pengeditan */ }
}


// ===================== DETEKSI LOKASI PALSU =====================

/**
 * Tanda-tanda fake GPS. Tidak menolak absen, hanya mengembalikan catatan ⚠ untuk HRD.
 * Catatan: dari browser, lokasi palsu tidak bisa dipastikan 100%; ini penyaring kecurigaan.
 */
function suspiciousNotes_(req, loc, last, now) {
  if (!CONFIG.CURIGA_AKTIF) return [];
  const out = [];

  // 1. GPS "beku": koordinat & akurasi sama persis di semua sampel kalibrasi
  const g = req.gps || {};
  const samples = toNum_(g.samples), uPos = toNum_(g.uniquePos), uAcc = toNum_(g.uniqueAcc);
  if (samples >= 3 && uPos === 1 && uAcc === 1) {
    out.push('⚠ Curiga lokasi palsu: koordinat GPS tidak bergerak sama sekali (' + samples + ' sampel identik)');
  }

  // 2. Titik terlalu pas dengan titik lokasi terdaftar
  if (CONFIG.CURIGA_JARAK_TITIK_M > 0 && isFinite(loc.distance) && loc.distance < CONFIG.CURIGA_JARAK_TITIK_M) {
    out.push('⚠ Curiga lokasi palsu: posisi persis di titik lokasi terdaftar (' + loc.distance.toFixed(1) + ' m)');
  }

  // 3. Pindah lokasi terlalu cepat dibanding absen sebelumnya
  if (last && last.lokasi && last.lokasi !== loc.location) {
    const prev = readSheet_(CONFIG.SHEET_LOCATION).find(l => clean_(l.Location_Name) === last.lokasi);
    const cur = readSheet_(CONFIG.SHEET_LOCATION).find(l => clean_(l.Location_Name) === loc.location);
    if (prev && cur) {
      const d = distance_(toNum_(prev.Latitude), toNum_(prev.Longitude), toNum_(cur.Latitude), toNum_(cur.Longitude));
      const hours = Math.max((now.getTime() - last.time.getTime()) / 3600000, 1 / 60);
      if (d > CONFIG.CURIGA_JARAK_PINDAH_M && d / 1000 / hours > CONFIG.CURIGA_KECEPATAN_KMJ) {
        out.push('⚠ Curiga lokasi palsu: pindah dari ' + last.lokasi + ' ke ' + loc.location + ' (' + (d / 1000).toFixed(1) +
          ' km) dalam ' + Math.round(hours * 60) + ' menit');
      }
    }
  }
  return out;
}

function remember_(cache, key, result) {
  if (key) cache.put(key, JSON.stringify(result), 60 * 60);
  return result;
}

// ===================== HELPER JAM =====================

function isFlexible_(v) {
  return ['FLEKSIBEL', 'FLEXIBLE', 'BEBAS'].indexOf(clean_(v).toUpperCase()) !== -1;
}

/** Baca jam: teks "08:00" / "8.00" / "8", jam asli Sheets, atau angka pecahan hari. Hasil dalam menit, atau null. */
function parseClock_(v) {
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return null;
    const t = fmt_(v, 'HH:mm').split(':').map(Number);
    return t[0] * 60 + t[1];
  }
  if (typeof v === 'number' && v >= 0 && v < 1) return Math.round(v * 24 * 60);
  const m = clean_(v).match(/^(\d{1,2})(?:[:.](\d{2}))?(?:[:.]\d{2})?$/);   // "8", "08:00", "8:00:00"
  if (!m || +m[1] > 23 || +(m[2] || 0) > 59) return null;
  return +m[1] * 60 + +(m[2] || 0);
}

/** Patokan jam masuk karyawan dalam menit (Fleksibel / kosong -> JAM_MULAI_CLOCK_IN). */
function startMinutes_(user) {
  const setting = user ? user[CONFIG.KOLOM_JAM_CLOCK_IN] : '';
  let start = isFlexible_(setting) ? null : parseClock_(setting);
  if (start == null) start = parseClock_(CONFIG.JAM_MULAI_CLOCK_IN);
  return start == null ? 8 * 60 : start;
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

// ===================== KODE QR KARYAWAN =====================

function normToken_(v) {
  return clean_(v).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function findUserByToken_(raw) {
  const t = normToken_(raw).slice(0, 64);
  if (t.length < 8) return null;
  return readUsers_().find(u => normToken_(u.QR_Token) === t) || null;
}

/**
 * Sheet User dibaca sebagai TEKS TAMPILAN, supaya jam "16:30" terbaca apa adanya.
 * (getValues mengubah jam menjadi tanggal 1899 yang bergeser +7 menit di zona Asia/Jakarta.)
 */
function readUsers_() {
  const values = sheet_(CONFIG.SHEET_USER).getDataRange().getDisplayValues();
  if (values.length < 2) return [];
  const headers = values[0].map(h => String(h).trim());
  return values.slice(1).map(r => {
    const o = {};
    headers.forEach((h, i) => { o[h] = r[i]; });
    return o;
  });
}

/** Kode acak 12 karakter, contoh: K7QX-92MF-PL3T (60 bit, tidak bisa ditebak). */
function newToken_() {
  const hex = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
  let out = '';
  for (let i = 0; i < 12; i++) {
    out += TOKEN_CHARS.charAt(parseInt(hex.substr(i * 2, 2), 16) % TOKEN_CHARS.length);
    if (i === 3 || i === 7) out += '-';
  }
  return out;
}

function qrFormula_(row, tokenCol) {
  const ref = String.fromCharCode(64 + tokenCol) + row;
  return '=IF(' + ref + '="","",IMAGE("https://quickchart.io/qr?size=200&text="&ENCODEURL(' + ref + ')))';
}

/** Menu: buat kode QR untuk karyawan yang belum punya. */
function buatKodeQR() {
  const n = fillTokens_(false);
  notify_(n ? n + ' kode QR baru dibuat. Cetak gambar QR di kolom QR untuk ID card.' : 'Semua karyawan sudah punya kode QR.');
}

/** Menu: ganti kode QR untuk baris yang sedang dipilih (misal ID card hilang). */
function gantiKodeQRTerpilih() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getActiveSheet();
  if (sh.getName() !== CONFIG.SHEET_USER) { notify_('Buka sheet User dan pilih baris karyawannya dulu.'); return; }
  const range = sh.getActiveRange();
  const rows = [];
  for (let r = range.getRow(); r < range.getRow() + range.getNumRows(); r++) if (r >= 2) rows.push(r);
  if (!rows.length) { notify_('Pilih baris karyawan (bukan baris judul).'); return; }
  const cols = userCols_(sh);
  rows.forEach(r => {
    if (!clean_(sh.getRange(r, cols.id).getValue())) return;
    sh.getRange(r, cols.token).setValue(newToken_());
    if (cols.qr) sh.getRange(r, cols.qr).setFormula(qrFormula_(r, cols.token));
  });
  notify_(rows.length + ' kode QR diganti. QR lama tidak berlaku lagi, cetak ulang ID card.');
}

function fillTokens_(force) {
  const sh = sheet_(CONFIG.SHEET_USER);
  const last = sh.getLastRow();
  if (last < 2) return 0;
  const cols = userCols_(sh);
  const ids = sh.getRange(2, cols.id, last - 1, 1).getValues();
  const tokens = sh.getRange(2, cols.token, last - 1, 1).getValues();
  const used = {};
  tokens.forEach(t => { if (normToken_(t[0])) used[normToken_(t[0])] = true; });
  let n = 0;
  for (let i = 0; i < ids.length; i++) {
    if (!clean_(ids[i][0])) continue;
    if (!force && normToken_(tokens[i][0])) continue;
    let t;
    do { t = newToken_(); } while (used[normToken_(t)]);
    used[normToken_(t)] = true;
    tokens[i][0] = t;
    n++;
  }
  sh.getRange(2, cols.token, last - 1, 1).setValues(tokens);
  if (cols.qr) {
    const f = ids.map((_, i) => [qrFormula_(i + 2, cols.token)]);
    sh.getRange(2, cols.qr, last - 1, 1).setFormulas(f);
  }
  return n;
}

function userCols_(sh) {
  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => clean_(h));
  const id = head.indexOf('User_ID') + 1;
  let token = head.indexOf('QR_Token') + 1;
  let qr = head.indexOf('QR') + 1;
  if (!id) throw new Error('Sheet User harus punya kolom User_ID');
  if (!token) { token = head.length + 1; sh.getRange(1, token).setValue('QR_Token').setFontWeight('bold'); }
  if (!qr) { qr = Math.max(head.length, token) + 1; sh.getRange(1, qr).setValue('QR').setFontWeight('bold'); }
  return { id: id, token: token, qr: qr };
}

function notify_(msg) {
  try { SpreadsheetApp.getUi().alert(msg); } catch (err) { Logger.log(msg); }
}

/** Menu: tambah kolom Jam_Clock_In di sheet User (bila belum ada), beri dropdown, isi yang kosong dengan jam default. */
function siapkanJamClockIn() {
  const sh = sheet_(CONFIG.SHEET_USER);
  const lastCol = Math.max(1, sh.getLastColumn());
  const head = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(h => clean_(h));
  let c = head.indexOf(CONFIG.KOLOM_JAM_CLOCK_IN) + 1;
  const baru = !c;
  if (baru) {
    let lastFilled = 0;
    head.forEach((h, i) => { if (h) lastFilled = i + 1; });
    c = lastFilled + 1;   // kolom kosong pertama setelah judul terakhir
    sh.getRange(1, c).setValue(CONFIG.KOLOM_JAM_CLOCK_IN).setFontWeight('bold');
  }
  const last = sh.getLastRow();
  if (sh.getMaxRows() > 1) {
    const col = sh.getRange(2, c, sh.getMaxRows() - 1, 1);
    col.setNumberFormat('@');   // teks, supaya "08:00" tidak diubah Sheets jadi format jam
    col.setDataValidation(SpreadsheetApp.newDataValidation()
      .requireValueInList(CONFIG.PILIHAN_JAM_CLOCK_IN, true).setAllowInvalid(true).build());   // jam lain boleh diketik
  }
  let diisi = 0;
  if (last >= 2 && CONFIG.JAM_MULAI_CLOCK_IN) {
    const idCol = head.indexOf('User_ID') + 1;
    const ids = sh.getRange(2, idCol, last - 1, 1).getValues();
    const vals = sh.getRange(2, c, last - 1, 1).getValues();
    vals.forEach((v, i) => { if (clean_(ids[i][0]) && !clean_(v[0])) { v[0] = CONFIG.JAM_MULAI_CLOCK_IN; diisi++; } });
    sh.getRange(2, c, last - 1, 1).setValues(vals);
  }
  notify_((baru ? 'Kolom ' + CONFIG.KOLOM_JAM_CLOCK_IN + ' dibuat. ' : 'Kolom ' + CONFIG.KOLOM_JAM_CLOCK_IN + ' sudah ada. ') +
    (diisi ? diisi + ' karyawan diisi ' + CONFIG.JAM_MULAI_CLOCK_IN + '. ' : '') +
    'Ganti jadi "Fleksibel" untuk karyawan yang boleh clock in jam berapa saja, atau ketik jam lain (contoh 07:30).');
}

// ===================== BACKUP HARIAN =====================

/** Jalankan SEKALI (dari editor atau menu Absensi): pasang backup otomatis tiap malam + langsung buat backup pertama. */
function pasangTriggerBackup() {
  ScriptApp.getProjectTriggers().forEach(t => {
    if (t.getHandlerFunction() === 'backupHarian') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('backupHarian').timeBased().everyDays(1).atHour(CONFIG.BACKUP_JAM).inTimezone(CONFIG.TZ).create();
  backupHarian();
  notify_('Backup harian aktif (tiap jam ' + CONFIG.BACKUP_JAM + '.00). Backup pertama sudah dibuat di folder "' + CONFIG.BACKUP_FOLDER_NAME + '".');
}

/** Salin seluruh spreadsheet (termasuk Apps Script ini) ke folder Backup Absensi, simpan 30 hari terakhir. */
function backupHarian() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const it = DriveApp.getFoldersByName(CONFIG.BACKUP_FOLDER_NAME);
  const folder = it.hasNext() ? it.next() : DriveApp.createFolder(CONFIG.BACKUP_FOLDER_NAME);
  DriveApp.getFileById(ss.getId()).makeCopy('Backup Absensi ' + fmt_(new Date(), 'yyyy-MM-dd'), folder);

  const batas = new Date(Date.now() - CONFIG.BACKUP_SIMPAN_HARI * 86400000);
  const files = folder.getFiles();
  while (files.hasNext()) {
    const f = files.next();
    if (f.getDateCreated() < batas) f.setTrashed(true);
  }
}

// ===================== SETTING (baca angka) =====================

/**
 * Angka dari bagian SETTING UMUM di tab Setting: cari judul di kolom A, ambil nilai di kolom C.
 * Baris tidak ada -> pakai def. Nilai kosong -> null (mati). Disimpan di cache 5 menit.
 */
function settingAngka_(label, def, buatBila, catatan) {
  const cache = CacheService.getScriptCache();
  const key = 'set_' + label.replace(/[^\w]/g, '_').slice(0, 200);
  if (!buatBila) {
    const c = cache.get(key);
    if (c !== null) return c === '' ? null : +c;
  }
  let hasil = def;
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(CONFIG.SHEET_ATURAN) || ss.getSheetByName('Aturan Jam Kerja');
  if (sh) {
    const vals = sh.getDataRange().getDisplayValues();
    let found = false;
    for (let r = 0; r < vals.length; r++) {
      if (clean_(vals[r][0]) === label) {
        const v = toNum_(vals[r][2]);
        hasil = clean_(vals[r][2]) === '' || !isFinite(v) ? null : Math.max(0, v);
        found = true;
        break;
      }
    }
    if (!found && buatBila) {
      sh.getRange(sh.getLastRow() + 1, 1, 1, 4).setValues([[label, '', def, catatan || '']]);
    }
  }
  cache.put(key, hasil == null ? '' : String(hasil), 300);   // perubahan di sheet berlaku maks. 5 menit kemudian
  return hasil;
}

/** Tanggal dari `date` (WIB) dengan jam `menit` sejak 00.00. */
function jamPadaTanggal_(date, menit) {
  const d = fmt_(date, 'yyyy-MM-dd').split('-').map(Number);
  return new Date(Date.UTC(d[0], d[1] - 1, d[2], Math.floor(menit / 60) - 7, menit % 60, 0));
}

function labelJam_(menit) {
  return ('0' + Math.floor(menit / 60)).slice(-2) + ':' + ('0' + (menit % 60)).slice(-2);
}

// ===================== FOTO KE GOOGLE DRIVE =====================

function savePhoto_(bytes, time, userId, jenis) {
  const blob = Utilities.newBlob(bytes, 'image/jpeg', photoName_(time, userId, jenis));
  return monthFolder_(time).createFile(blob);
}

function photoName_(time, userId, jenis) {
  return fmt_(time, 'yyyy-MM-dd_HH.mm.ss') + '_' + String(userId).replace(/[^\w.-]+/g, '-') + '_' + jenis + '.jpg';
}

function rootFolder_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty(CONFIG.FOLDER_PROP);
  if (id) {
    try {
      const f = DriveApp.getFolderById(id);
      if (!f.isTrashed()) return f;
    } catch (err) { /* folder dihapus -> buat baru */ }
  }
  const folder = DriveApp.createFolder(CONFIG.DRIVE_FOLDER_NAME);
  props.setProperty(CONFIG.FOLDER_PROP, folder.getId());
  return folder;
}

function monthFolder_(time) {
  const name = fmt_(time, 'yyyy-MM');
  const props = PropertiesService.getScriptProperties();
  const key = 'BULAN_BETA_' + name;
  const id = props.getProperty(key);
  if (id) {
    try { const f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; } catch (err) { /* dibuat ulang */ }
  }
  const root = rootFolder_();
  const it = root.getFoldersByName(name);
  const folder = it.hasNext() ? it.next() : root.createFolder(name);
  props.setProperty(key, folder.getId());
  return folder;
}

// ===================== LOKASI =====================

function findLocation_(lat, lng) {
  lat = toNum_(lat);
  lng = toNum_(lng);
  if (!isFinite(lat) || !isFinite(lng)) return { valid: false, error: 'Koordinat GPS tidak valid' };

  const locations = readSheet_(CONFIG.SHEET_LOCATION)
    .map(l => ({ name: clean_(l.Location_Name), lat: toNum_(l.Latitude), lng: toNum_(l.Longitude), tol: toNum_(l.Tolerance_m) }))
    .filter(l => l.name && validCoord_(l.lat, l.lng) && isFinite(l.tol) && l.tol > 0);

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

function validCoord_(lat, lng) {
  return isFinite(lat) && isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

/**
 * Cek dari editor: bagaimana sistem membaca setiap baris di sheet Location.
 * Pilih fungsi ini di dropdown, lalu klik Jalankan. Hasilnya di Log eksekusi.
 */
function cekLokasi() {
  const sh = sheet_(CONFIG.SHEET_LOCATION);
  const range = sh.getDataRange();
  const vals = range.getValues();
  const disp = range.getDisplayValues();
  const head = vals[0].map(h => clean_(h));
  const iN = head.indexOf('Location_Name'), iA = head.indexOf('Latitude'), iO = head.indexOf('Longitude'), iT = head.indexOf('Tolerance_m');
  if (iN < 0 || iA < 0 || iO < 0 || iT < 0) {
    Logger.log('Judul kolom harus persis: Location_Name, Latitude, Longitude, Tolerance_m. Sekarang: ' + head.join(', '));
    return;
  }
  for (let r = 1; r < vals.length; r++) {
    const name = clean_(vals[r][iN]);
    if (!name) continue;
    const lat = toNum_(vals[r][iA]), lng = toNum_(vals[r][iO]), tol = toNum_(vals[r][iT]);
    const problems = [];
    if (!isFinite(lat) || Math.abs(lat) > 90) problems.push('Latitude tidak valid');
    if (!isFinite(lng) || Math.abs(lng) > 180) problems.push('Longitude tidak valid');
    if (!isFinite(tol) || tol <= 0) problems.push('Tolerance_m tidak valid');
    else if (tol < 50) problems.push('Tolerance_m terlalu kecil (sarankan 100)');
    Logger.log(name + ' | Latitude tampil "' + disp[r][iA] + '" -> dibaca ' + lat +
      ' | Longitude tampil "' + disp[r][iO] + '" -> dibaca ' + lng +
      ' | Toleransi ' + tol + ' m | ' + (problems.length ? '❌ ' + problems.join(', ') : '✅ OK'));
  }
}

function distance_(lat1, lon1, lat2, lon2) {
  const R = 6371e3;
  const toRad = x => x * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ===================== FORMAT & TES =====================

function formatCol_(sh, header, format) {
  if (!sh) return;
  try {
    const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => clean_(h));
    const c = head.indexOf(header) + 1;
    if (c > 0 && sh.getMaxRows() > 1) sh.getRange(2, c, sh.getMaxRows() - 1, 1).setNumberFormat(format);
  } catch (err) { /* lewati */ }
}

/** Tes dari editor: kenali karyawan pertama di sheet User lewat kode QR-nya. */
function testQR() {
  const users = readSheet_(CONFIG.SHEET_USER).filter(u => clean_(u.QR_Token));
  if (!users.length) { Logger.log('Belum ada kode QR. Jalankan buatKodeQR atau setup dulu.'); return; }
  Logger.log('Tes QR milik: ' + clean_(users[0].User_ID));
  const res = doPost({ postData: { contents: JSON.stringify({ action: 'identify', qr: users[0].QR_Token }) } });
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

function clean_(v) {
  return String(v === null || v === undefined ? '' : v).trim();
}

/** Teks dari HP untuk ditulis ke sheet: dipotong, dan tidak boleh terbaca sebagai rumus (= + - @). */
function safeCell_(v, max) {
  const s = clean_(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').slice(0, max || 200);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

/** Data perangkat dari website (ID acak, model HP, IP), sudah dibersihkan. */
function deviceInfo_(d) {
  d = d && typeof d === 'object' ? d : {};
  return { id: safeCell_(d.id, 100), model: safeCell_(d.model, 100), ip: safeCell_(d.ip, 60) };
}

/** Teks dari bagian SETTING UMUM (kolom A = judul, kolom C = nilai). buatBila = tambah baris kosong kalau belum ada. */
function settingTeks_(label, buatBila, catatan) {
  const cache = CacheService.getScriptCache();
  const key = 'sett_' + label.replace(/[^\w]/g, '_').slice(0, 200);
  if (!buatBila) { const c = cache.get(key); if (c !== null) return c; }
  let hasil = '';
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CONFIG.SHEET_ATURAN);
  if (sh) {
    const vals = sh.getDataRange().getDisplayValues();
    let found = false;
    for (let r = 0; r < vals.length; r++) {
      if (clean_(vals[r][0]) === label) { hasil = clean_(vals[r][2]); found = true; break; }
    }
    if (!found && buatBila) sh.getRange(sh.getLastRow() + 1, 1, 1, 4).setValues([[label, '', '', catatan || '']]);
  }
  cache.put(key, hasil, 300);
  return hasil;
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
