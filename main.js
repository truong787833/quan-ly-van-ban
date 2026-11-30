const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const https = require('https');
const http = require('http');
const AdmZip = require('adm-zip');

let mainWindow = null;
let activeWatcher = null;
let watchDebounce = null;

const DEFAULT_GITHUB_REPO = 'truong787833/quan-ly-van-ban';

function getOtaAppDir() {
  return path.join(app.getPath('userData'), 'ota_app');
}

function getAppVersion() {
  try {
    const otaVFile = path.join(getOtaAppDir(), 'version.json');
    if (fs.existsSync(otaVFile)) {
      const parsed = JSON.parse(fs.readFileSync(otaVFile, 'utf8'));
      if (parsed && parsed.version) return String(parsed.version).trim();
    }
    const vFile = path.join(__dirname, 'version.json');
    if (fs.existsSync(vFile)) {
      const parsed = JSON.parse(fs.readFileSync(vFile, 'utf8'));
      if (parsed && parsed.version) return String(parsed.version).trim();
    }
  } catch (e) {}
  return app.getVersion();
}

function getOtaTempDir() {
  return path.join(app.getPath('userData'), 'ota_runtime_temp');
}

function getOtaConfigPath() {
  return path.join(app.getPath('userData'), 'ota_config.json');
}

// Dọn sạch toàn bộ file .zip và file tạm OTA để chống phình dung lượng
function cleanupOtaTempFiles() {
  try {
    const tempDir = getOtaTempDir();
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    const userDataFiles = fs.readdirSync(app.getPath('userData'));
    for (const f of userDataFiles) {
      if (f.endsWith('.zip') || f.startsWith('ota_tmp_')) {
        fs.rmSync(path.join(app.getPath('userData'), f), { recursive: true, force: true });
      }
    }
  } catch (e) {}
}

function createWindow() {
  Menu.setApplicationMenu(null);
  const iconPath = path.join(__dirname, 'assets', 'icon.ico');
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 360,
    minHeight: 540,
    title: `QUẢN LÝ VĂN BẢN v${getAppVersion()}`,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  const otaHtml = path.join(getOtaAppDir(), 'quan-ly-van-ban.html');
  mainWindow.loadFile(fs.existsSync(otaHtml) ? otaHtml : path.join(__dirname, 'quan-ly-van-ban.html'));
}

app.whenReady().then(() => {
  cleanupOtaTempFiles();

  // Khóa bảo mật mạng: chặn tuyệt đối mọi yêu cầu gửi dữ liệu ra ngoài (POST/PUT/PATCH)
  const { session } = require('electron');
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const url = details.url || '';
    if (url.startsWith('file://') || url.startsWith('blob:') || url.startsWith('data:')) {
      return callback({ cancel: false });
    }
    if (details.method && details.method.toUpperCase() !== 'GET') {
      return callback({ cancel: true });
    }
    callback({ cancel: false });
  });

  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (activeWatcher) {
    try { activeWatcher.close(); } catch (e) {}
  }
  if (process.platform !== 'darwin') app.quit();
});

// ==================== NATIVE FILE SYSTEM & SHELL BRIDGE ====================
ipcMain.handle('get-app-info', () => ({
  version: getAppVersion(),
  name: 'QUẢN LÝ VĂN BẢN',
  appDir: __dirname
}));

ipcMain.handle('select-folder', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Chọn Thư Mục Văn Bản trên máy',
    properties: ['openDirectory', 'createDirectory']
  });
  if (res.canceled || !res.filePaths.length) return null;
  const folderPath = res.filePaths[0];
  return { path: folderPath, name: path.basename(folderPath) };
});

ipcMain.handle('scan-folder', async (_e, rootPath, indexFileName) => {
  const results = [];
  if (!rootPath || !fs.existsSync(rootPath)) return results;

  function walk(dir, relParts) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) { return; }

    for (const entry of entries) {
      if (entry.name === indexFileName || entry.name.startsWith('.') || entry.name.startsWith('~$')) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, [...relParts, entry.name]);
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(fullPath);
          results.push({
            name: entry.name,
            parts: relParts,
            fullPath,
            size: st.size,
            lastModified: st.mtimeMs
          });
        } catch (e) {}
      }
    }
  }
  walk(rootPath, []);
  return results;
});

ipcMain.handle('read-file-buffer', async (_e, fullPath) => {
  if (!fullPath || !fs.existsSync(fullPath)) return null;
  const buf = fs.readFileSync(fullPath);
  return new Uint8Array(buf);
});

ipcMain.handle('write-file-buffer', async (_e, rootPath, relParts, fileName, uint8Array) => {
  const targetDir = path.join(rootPath, ...(relParts || []));
  fs.mkdirSync(targetDir, { recursive: true });
  const targetFile = path.join(targetDir, fileName);
  fs.writeFileSync(targetFile, Buffer.from(uint8Array));
  return targetFile;
});

ipcMain.handle('delete-file', async (_e, fullPath) => {
  try {
    if (fullPath && fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
      return true;
    }
  } catch (e) {}
  return false;
});

ipcMain.handle('move-file', async (_e, oldPath, rootPath, newRelParts, fileName) => {
  try {
    if (!oldPath || !fs.existsSync(oldPath)) return null;
    const newDir = path.join(rootPath, ...(newRelParts || []));
    fs.mkdirSync(newDir, { recursive: true });
    const newPath = path.join(newDir, fileName);
    if (oldPath !== newPath) {
      fs.renameSync(oldPath, newPath);
    }
    return newPath;
  } catch (e) {
    return null;
  }
});

ipcMain.handle('read-index', async (_e, rootPath, indexFileName) => {
  try {
    const idxPath = path.join(rootPath, indexFileName);
    if (!fs.existsSync(idxPath)) return null;
    return fs.readFileSync(idxPath, 'utf8');
  } catch (e) { return null; }
});

ipcMain.handle('write-index', async (_e, rootPath, indexFileName, jsonStr) => {
  try {
    const idxPath = path.join(rootPath, indexFileName);
    fs.writeFileSync(idxPath, jsonStr, 'utf8');
    return true;
  } catch (e) { return false; }
});

ipcMain.handle('open-original-path', async (_e, fullPath) => {
  if (!fullPath || !fs.existsSync(fullPath)) return { ok: false, error: 'Không thấy file gốc trên máy.' };
  const errMsg = await shell.openPath(fullPath);
  return { ok: !errMsg, error: errMsg || '' };
});

// Dùng Microsoft Word chạy ngầm xuất tạm .doc/.docx -> .pdf để xem trước chuẩn 100.00% từng pixel (KHÔNG sửa file gốc)
ipcMain.handle('convert-doc-for-preview', async (_e, fullPath) => {
  try {
    if (!fullPath || !fs.existsSync(fullPath)) return { ok: false };
    const { execFile } = require('child_process');
    const crypto = require('crypto');
    const st = fs.statSync(fullPath);
    const key = crypto.createHash('md5').update(`${fullPath}_${st.mtimeMs}_${st.size}`).digest('hex');
    const cacheDir = path.join(app.getPath('userData'), 'doc_preview_cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const outPdfPath = path.join(cacheDir, `${key}.pdf`);

    if (!fs.existsSync(outPdfPath)) {
      const psScript = `
        $ErrorActionPreference = 'Stop'
        $inP = $env:QLVB_IN
        $outP = $env:QLVB_OUT
        $word = $null; $doc = $null
        try {
          $word = New-Object -ComObject Word.Application
          $word.Visible = $false
          $word.DisplayAlerts = 0
          $doc = $word.Documents.Open($inP, $false, $true)
          $doc.SaveAs2($outP, 17)
        } finally {
          if ($doc) { try { $doc.Close($false) } catch {} }
          if ($word) { try { $word.Quit() } catch {} }
        }
      `;
      const encodedCmd = Buffer.from(psScript, 'utf16le').toString('base64');
      await new Promise((resolve, reject) => {
        execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCmd], {
          timeout: 30000,
          env: { ...process.env, QLVB_IN: fullPath, QLVB_OUT: outPdfPath }
        }, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }

    if (fs.existsSync(outPdfPath)) {
      const buf = fs.readFileSync(outPdfPath);
      return { ok: true, format: 'pdf', data: new Uint8Array(buf) };
    }
    return { ok: false };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('watch-folder', async (_e, rootPath) => {
  if (activeWatcher) {
    try { activeWatcher.close(); } catch (e) {}
    activeWatcher = null;
  }
  if (!rootPath || !fs.existsSync(rootPath)) return false;
  try {
    activeWatcher = fs.watch(rootPath, { recursive: true }, (_eventType, filename) => {
      if (!filename || filename.includes('_quan_ly_van_ban_index.json') || filename.startsWith('~$')) return;
      clearTimeout(watchDebounce);
      watchDebounce = setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('folder-changed', { filename });
        }
      }, 700);
    });
    return true;
  } catch (e) { return false; }
});

// ==================== GITHUB OTA UPDATER (SIÊU NHANH, CHỐNG LẶP, DỌN FILE TẠM) ====================
function fetchUrl(url, redirectCount = 0, reportProgress = false) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 6) return reject(new Error('Quá nhiều chuyển hướng HTTP.'));
    const lib = url.startsWith('https://') ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'QuanLyVanBan-OTA/1.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return resolve(fetchUrl(res.headers.location, redirectCount + 1, reportProgress));
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const chunks = [];
      let total = 0;
      const contentLen = Number(res.headers['content-length'] || 0);
      res.on('data', (c) => {
        chunks.push(c);
        total += c.length;
        if (reportProgress && mainWindow && !mainWindow.isDestroyed() && contentLen > 0) {
          mainWindow.webContents.send('ota-progress', {
            percent: Math.min(95, Math.round((total / contentLen) * 100))
          });
        }
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', reject);
    req.setTimeout(20000, () => { req.destroy(new Error('Hết thời gian kết nối GitHub.')); });
  });
}

function compareSemver(a, b) {
  const pa = String(a || '0.0.0').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

ipcMain.handle('get-ota-config', () => {
  try {
    const p = getOtaConfigPath();
    if (fs.existsSync(p)) {
      const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (cfg && cfg.repo) return cfg;
    }
  } catch (e) {}
  return { repo: DEFAULT_GITHUB_REPO, branch: 'main' };
});

ipcMain.handle('save-ota-config', (_e, cfg) => {
  try {
    fs.writeFileSync(getOtaConfigPath(), JSON.stringify(cfg || {}, null, 2), 'utf8');
    return true;
  } catch (e) { return false; }
});

ipcMain.handle('check-ota-update', async (_e, repoOrUrl) => {
  try {
    const input = String(repoOrUrl || DEFAULT_GITHUB_REPO).trim();
    if (!input) return { ok: false, error: 'Chưa có địa chỉ kho GitHub.' };

    const currentVersion = getAppVersion();

    // Nếu nhập dạng owner/repo: ưu tiên gọi GitHub Releases API (tức thì, không bị cache 5 phút như raw.githubusercontent.com)
    if (!input.startsWith('http://') && !input.startsWith('https://')) {
      const cleanRepo = input.replace(/^\/+|\/+$/g, '');
      try {
        const apiBuf = await fetchUrl(`https://api.github.com/repos/${cleanRepo}/releases/latest?t=${Date.now()}`);
        const rel = JSON.parse(apiBuf.toString('utf8'));
        const remoteVersion = String(rel.tag_name || '').replace(/^v/i, '').trim();
        const zipAsset = Array.isArray(rel.assets)
          ? rel.assets.find(a => a.name === 'latest_ota_package.zip' || (a.name || '').endsWith('.zip'))
          : null;
        if (remoteVersion && zipAsset && zipAsset.browser_download_url) {
          return {
            ok: true,
            currentVersion,
            remoteVersion,
            hasUpdate: compareSemver(remoteVersion, currentVersion) > 0,
            notes: rel.body || rel.name || '',
            releaseDate: (rel.published_at || '').slice(0, 10),
            otaUrl: zipAsset.browser_download_url
          };
        }
      } catch (apiErr) {
        // Fallback sang raw version.json nếu API bị giới hạn
      }
    }

    let versionUrl = input;
    if (!input.startsWith('http://') && !input.startsWith('https://')) {
      const cleanRepo = input.replace(/^\/+|\/+$/g, '');
      versionUrl = `https://raw.githubusercontent.com/${cleanRepo}/main/version.json`;
    }

    const buf = await fetchUrl(versionUrl + `?t=${Date.now()}`);
    const remote = JSON.parse(buf.toString('utf8'));
    const remoteVersion = String(remote.version || '').trim();
    const hasUpdate = compareSemver(remoteVersion, currentVersion) > 0;

    return {
      ok: true,
      currentVersion,
      remoteVersion,
      hasUpdate,
      notes: remote.notes || '',
      releaseDate: remote.releaseDate || '',
      otaUrl: remote.otaUrl || ''
    };
  } catch (err) {
    return { ok: false, error: 'Không kiểm tra được cập nhật: ' + err.message };
  }
});

ipcMain.handle('apply-ota-update', async (_e, zipUrl, newVersion) => {
  const tempDir = getOtaTempDir();
  try {
    cleanupOtaTempFiles();
    fs.mkdirSync(tempDir, { recursive: true });
    const zipPath = path.join(tempDir, 'latest_ota_package.zip');

    const zipBuf = await fetchUrl(zipUrl, 0, true);
    fs.writeFileSync(zipPath, zipBuf);

    const otaAppDir = getOtaAppDir();
    fs.mkdirSync(otaAppDir, { recursive: true });
    const zip = new AdmZip(zipPath);
    zip.extractAllTo(otaAppDir, true);

    // Đồng bộ version.json ngay sau khi giải nén để chống lặp cập nhật
    const vPath = path.join(otaAppDir, 'version.json');
    if (newVersion) {
      let vObj = {};
      try { if (fs.existsSync(vPath)) vObj = JSON.parse(fs.readFileSync(vPath, 'utf8')); } catch (e) {}
      vObj.version = String(newVersion).replace(/^v/i, '').trim();
      fs.writeFileSync(vPath, JSON.stringify(vObj, null, 2), 'utf8');
    }

    // Dọn sạch file .zip tạm ngay lập tức
    cleanupOtaTempFiles();

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('ota-progress', { percent: 100 });
    }

    setTimeout(() => {
      const targetExe = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
      app.relaunch({ execPath: targetExe });
      app.exit(0);
    }, 500);

    return { ok: true };
  } catch (err) {
    cleanupOtaTempFiles();
    return { ok: false, error: 'Lỗi cập nhật OTA: ' + err.message };
  }
});

// ==================== BẢN QUYỀN THEO MÁY (ĐỒNG BỘ DELICATE-BLINI-4949E6) ====================
const MASTER_LICENSE_SALT = 'KEY_CO_GIAO_OI_DEEPMIND_2026_MASTER_SECRET_KEY';

function getMachineDeviceId() {
  const os = require('os');
  const crypto = require('crypto');
  let raw = `${os.hostname()}|${os.platform()}|${os.arch()}|${(os.cpus()[0] && os.cpus()[0].model) || ''}`;
  try {
    const { execSync } = require('child_process');
    const guid = execSync('reg query "HKLM\\SOFTWARE\\Microsoft\\Cryptography" /v MachineGuid', { encoding: 'utf8', timeout: 3000 });
    if (guid) raw += '|' + guid.trim();
  } catch (e) {
    const nets = os.networkInterfaces();
    const macs = Object.values(nets).flat().filter(n => n && !n.internal && n.mac && n.mac !== '00:00:00:00:00:00').map(n => n.mac).sort().join(',');
    raw += '|' + macs;
  }
  const h = crypto.createHash('sha256').update(raw).digest('hex').toUpperCase();
  return `KEY-${h.slice(0, 4)}-${h.slice(4, 8)}`;
}

function verifyLicenseKey(deviceId, keyInput) {
  const crypto = require('crypto');
  const cleanId = String(deviceId || '').trim().toUpperCase();
  const key = String(keyInput || '').trim().toUpperCase();
  if (!cleanId || !key) return { valid: false, error: 'Vui lòng nhập mã kích hoạt.' };

  // 1. Kiểm tra key vĩnh viễn: KEY-ACT-XXXX-XXXX-XXXX
  const lifePayload = `${cleanId}:LIFETIME:${MASTER_LICENSE_SALT}`;
  const lifeHash = crypto.createHash('sha256').update(lifePayload).digest('hex').toUpperCase();
  const expectedLife = `KEY-ACT-${lifeHash.slice(0, 4)}-${lifeHash.slice(4, 8)}-${lifeHash.slice(8, 12)}`;
  if (key === expectedLife) {
    return { valid: true, type: 'LIFETIME', label: 'Vĩnh viễn (Trọn đời máy)' };
  }

  // 2. Kiểm tra key có thời hạn: KEY-EXP-<HEX>-XXXX-XXXX
  const m = key.match(/^KEY-EXP-([0-9A-F]+)-([0-9A-F]{4})-([0-9A-F]{4})$/);
  if (m) {
    const expiryHex = m[1];
    const expPayload = `${cleanId}:${expiryHex}:${MASTER_LICENSE_SALT}`;
    const expHash = crypto.createHash('sha256').update(expPayload).digest('hex').toUpperCase();
    if (m[2] === expHash.slice(0, 4) && m[3] === expHash.slice(4, 8)) {
      const expiryMs = parseInt(expiryHex, 16);
      if (Date.now() > expiryMs) {
        return { valid: false, error: 'Mã bản quyền đã hết hạn sử dụng. Vui lòng gia hạn mã mới.' };
      }
      const d = new Date(expiryMs);
      const dateStr = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
      return { valid: true, type: 'EXPIRY', expiryMs, label: `Có thời hạn đến ${dateStr}` };
    }
  }

  return { valid: false, error: 'Mã kích hoạt không đúng hoặc không khớp với Mã thiết bị của máy này.' };
}

function getLicenseFilePath() {
  return path.join(app.getPath('userData'), 'license.json');
}

ipcMain.handle('get-license-status', () => {
  const deviceId = getMachineDeviceId();
  try {
    const p = getLicenseFilePath();
    if (fs.existsSync(p)) {
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      const res = verifyLicenseKey(deviceId, data.key);
      if (res.valid) {
        return { licensed: true, deviceId, label: res.label, type: res.type };
      }
      return { licensed: false, deviceId, error: res.error || '' };
    }
  } catch (e) {}
  return { licensed: false, deviceId, error: '' };
});

ipcMain.handle('activate-license', (_e, keyInput) => {
  const deviceId = getMachineDeviceId();
  const res = verifyLicenseKey(deviceId, keyInput);
  if (!res.valid) return { ok: false, error: res.error };
  try {
    fs.writeFileSync(getLicenseFilePath(), JSON.stringify({
      deviceId,
      key: String(keyInput).trim().toUpperCase(),
      activatedAt: new Date().toISOString()
    }, null, 2), 'utf8');
    return { ok: true, deviceId, label: res.label };
  } catch (e) {
    return { ok: false, error: 'Không lưu được thông tin bản quyền: ' + e.message };
  }
});
