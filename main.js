const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const https = require('https');
const http = require('http');
const AdmZip = require('adm-zip');
const os = require('os');

let mainWindow = null;
let activeWatchers = [];
let watchDebounce = null;

const DEFAULT_GITHUB_REPO = 'truong787833/quan-ly-van-ban';

function getOtaAppDir() {
  return path.join(app.getPath('userData'), 'ota_app');
}

function getInstalledVersion() {
  try {
    const vFile = path.join(__dirname, 'version.json');
    if (fs.existsSync(vFile)) {
      const parsed = JSON.parse(fs.readFileSync(vFile, 'utf8'));
      if (parsed && parsed.version) return String(parsed.version).trim();
    }
  } catch (e) {}
  return app.getVersion();
}

function getAppVersion() {
  const baseVer = getInstalledVersion();
  try {
    const otaVFile = path.join(getOtaAppDir(), 'version.json');
    if (fs.existsSync(otaVFile)) {
      const parsed = JSON.parse(fs.readFileSync(otaVFile, 'utf8'));
      if (parsed && parsed.version && compareSemver(parsed.version, baseVer) > 0) {
        return String(parsed.version).trim();
      }
    }
  } catch (e) {}
  return baseVer;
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
  const useOta = fs.existsSync(otaHtml) && (getAppVersion() !== getInstalledVersion());
  if (!useOta && fs.existsSync(getOtaAppDir())) {
    try { fs.rmSync(getOtaAppDir(), { recursive: true, force: true }); } catch (e) {}
  }
  mainWindow.loadFile(useOta ? otaHtml : path.join(__dirname, 'quan-ly-van-ban.html'));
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
  activeWatchers.forEach(w => { try { w.close(); } catch (e) {} });
  activeWatchers = [];
  if (process.platform !== 'darwin') app.quit();
});

// ==================== NATIVE FILE SYSTEM & SHELL BRIDGE ====================
ipcMain.handle('get-app-info', () => {
  const defaultDocsDir = path.join(app.getPath('documents'), 'QuanLyVanBan');
  try { fs.mkdirSync(defaultDocsDir, { recursive: true }); } catch (e) {}
  return {
    version: getAppVersion(),
    name: 'QUẢN LÝ VĂN BẢN',
    appDir: __dirname,
    defaultDocsDir
  };
});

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
      if (entry.name === indexFileName || entry.name === '_Backup_DOC' || entry.name === '_Backup_Replace' || entry.name.startsWith('.') || entry.name.startsWith('~$')) continue;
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

ipcMain.handle('show-item-in-folder', async (_e, fullPath) => {
  if (!fullPath || !fs.existsSync(fullPath)) return { ok: false, error: 'Không thấy file gốc trên máy.' };
  shell.showItemInFolder(fullPath);
  return { ok: true };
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

// Dùng Microsoft PowerPoint chạy ngầm xuất tạm .ppt/.pptx -> .pdf để xem trước từng slide chuẩn 100%
ipcMain.handle('convert-ppt-for-preview', async (_e, fullPath) => {
  try {
    if (!fullPath || !fs.existsSync(fullPath)) return { ok: false };
    const { execFile } = require('child_process');
    const crypto = require('crypto');
    const st = fs.statSync(fullPath);
    const cacheDir = path.join(app.getPath('userData'), 'doc_preview_cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const cacheKey = crypto.createHash('md5').update(`ppt_${fullPath}_${st.mtimeMs}_${st.size}`).digest('hex');
    const outPdfPath = path.join(cacheDir, `${cacheKey}.pdf`);

    if (fs.existsSync(outPdfPath)) {
      const buf = fs.readFileSync(outPdfPath);
      return { ok: true, format: 'pdf', data: new Uint8Array(buf) };
    }

    const ps = `
      $ErrorActionPreference = 'Stop'
      $inP = $env:QLVB_IN
      $outP = $env:QLVB_OUT
      $ppt = $null; $pres = $null
      try {
        $ppt = New-Object -ComObject PowerPoint.Application
        $pres = $ppt.Presentations.Open($inP, -1, 0, 0)
        $pres.SaveAs($outP, 32)
      } finally {
        if ($pres) { try { $pres.Close() } catch {} }
        if ($ppt) { try { $ppt.Quit() } catch {} }
      }
    `;
    const encoded = Buffer.from(ps, 'utf16le').toString('base64');
    await new Promise((resolve, reject) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        windowsHide: true,
        timeout: 45000,
        env: { ...process.env, QLVB_IN: fullPath, QLVB_OUT: outPdfPath }
      }, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });

    if (fs.existsSync(outPdfPath)) {
      const buf = fs.readFileSync(outPdfPath);
      return { ok: true, format: 'pdf', data: new Uint8Array(buf) };
    }
    return { ok: false };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('watch-folder', async (_e, rootPaths) => {
  activeWatchers.forEach(w => { try { w.close(); } catch (e) {} });
  activeWatchers = [];
  const list = Array.isArray(rootPaths) ? rootPaths : [rootPaths];
  let watchedCount = 0;
  for (const rp of list) {
    if (!rp || !fs.existsSync(rp)) continue;
    try {
      const w = fs.watch(rp, { recursive: true }, (_eventType, filename) => {
        if (!filename || filename.includes('_quan_ly_van_ban_index.json') || filename.startsWith('~$')) return;
        clearTimeout(watchDebounce);
        watchDebounce = setTimeout(() => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('folder-changed', { filename });
          }
        }, 700);
      });
      activeWatchers.push(w);
      watchedCount++;
    } catch (e) {}
  }
  return watchedCount > 0;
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

    // Nếu bản cài đặt cho phép ghi vào resources/app (VD: ổ D/H hoặc bản không nằm trong Program Files), đồng bộ luôn main.js & preload.js
    if (app.isPackaged) {
      try {
        const resAppDir = path.join(process.resourcesPath, 'app');
        if (fs.existsSync(resAppDir)) {
          zip.extractAllTo(resAppDir, true);
        }
      } catch (e) {}
    }

    // Đồng bộ version.json ngay sau khi giải nén để chống lặp cập nhật
    const vPath = path.join(otaAppDir, 'version.json');
    if (newVersion) {
      let vObj = {};
      try { if (fs.existsSync(vPath)) vObj = JSON.parse(fs.readFileSync(vPath, 'utf8')); } catch (e) {}
      vObj.version = String(newVersion).replace(/^v/i, '').trim();
      fs.writeFileSync(vPath, JSON.stringify(vObj, null, 2), 'utf8');
      if (app.isPackaged) {
        try {
          const resVPath = path.join(process.resourcesPath, 'app', 'version.json');
          if (fs.existsSync(path.dirname(resVPath))) {
            fs.writeFileSync(resVPath, JSON.stringify(vObj, null, 2), 'utf8');
          }
        } catch (e) {}
      }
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

// ==================== 4 TÍNH NĂNG NĐ 30 & WORD COM ====================
function runWordPs(psScript, envVars = {}, timeoutMs = 45000) {
  const { execFile } = require('child_process');
  const encodedCmd = Buffer.from(psScript, 'utf16le').toString('base64');
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCmd], {
      timeout: timeoutMs,
      env: { ...process.env, ...envVars }
    }, (err, stdout, stderr) => {
      if (err) {
        const rawErr = String(stderr || err.message || '');
        const errTags = [];
        const reErr = /<S S="Error">([\s\S]*?)<\/S>/g;
        let em;
        while ((em = reErr.exec(rawErr)) !== null) {
          errTags.push(em[1].replace(/_x000D__x000A_/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim());
        }
        const cleanErr = errTags.length > 0
          ? errTags.slice(0, 3).join(' ')
          : rawErr.replace(/#< CLIXML[\s\S]*?<\/Objs>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        reject(new Error(cleanErr || 'Lỗi chạy Microsoft Word COM.'));
      } else {
        resolve(stdout || '');
      }
    });
  });
}

ipcMain.handle('invalidate-preview-cache', (_e, fullPath) => {
  try {
    const cacheDir = path.join(app.getPath('userData'), 'doc_preview_cache');
    if (fs.existsSync(cacheDir)) {
      const crypto = require('crypto');
      const st = fs.existsSync(fullPath) ? fs.statSync(fullPath) : null;
      if (st) {
        const key = crypto.createHash('md5').update(`${fullPath}_${st.mtimeMs}_${st.size}`).digest('hex');
        const p = path.join(cacheDir, `${key}.pdf`);
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  } catch (e) {}
  return true;
});

// 1. Chuẩn hóa lề & thể thức theo Nghị định 30/2020/NĐ-CP
ipcMain.handle('format-nd30-word', async (_e, fullPath, overwrite = false) => {
  try {
    if (!fullPath || !fs.existsSync(fullPath)) return { ok: false, error: 'Không tìm thấy file gốc trên máy.' };
    const ext = path.extname(fullPath);
    const dir = path.dirname(fullPath);
    const base = path.basename(fullPath, ext);
    const outPath = overwrite ? fullPath : path.join(dir, `${base}_ChuanND30.docx`);
    const psOutPath = overwrite ? path.join(os.tmpdir(), `qlvb_nd30_ovr_${Date.now()}.docx`) : outPath;
    if (overwrite) {
      try {
        const fd = fs.openSync(fullPath, 'r+');
        fs.closeSync(fd);
      } catch (lockErr) {
        return { ok: false, error: 'File đang được mở trong Microsoft Word. Vui lòng đóng file đó rồi bấm Chuẩn hóa lại (hoặc chọn "Tạo bản mới _ChuanND30.docx")!' };
      }
    }

    const ps = `
      $ErrorActionPreference = 'Stop'
      $inP = $env:QLVB_IN
      $outP = $env:QLVB_OUT
      $word = $null; $doc = $null
      try {
        $word = New-Object -ComObject Word.Application
        $word.Visible = $false
        $word.DisplayAlerts = 0
        $doc = $word.Documents.Open($inP, $false, $true)
        foreach ($sec in $doc.Sections) {
          $ps = $sec.PageSetup
          $ps.PaperSize = 7 # wdPaperA4
          $ps.TopMargin = $word.MillimetersToPoints(20)
          $ps.BottomMargin = $word.MillimetersToPoints(20)
          $ps.LeftMargin = $word.MillimetersToPoints(30)
          $ps.RightMargin = $word.MillimetersToPoints(15)
        }
        foreach ($p in $doc.Paragraphs) {
          $p.Range.Font.Name = 'Times New Roman'
          if ($p.Range.Tables.Count -eq 0) {
            $rawTxt = $p.Range.Text
            $txt = $rawTxt.Trim()
            if ([string]::IsNullOrWhiteSpace($txt)) { continue }

            # Xóa khoảng trắng / Tab thừa đầu dòng nếu người soạn trước đây đẩy tay bằng Space/Tab
            if ($rawTxt -match '^[\\s\\t]+') {
              $cleanTxt = $txt
              $isBold = $p.Range.Font.Bold
              $isItalic = $p.Range.Font.Italic
              $p.Range.Text = $cleanTxt + [char]13
              $p.Range.Font.Name = 'Times New Roman'
              $p.Range.Font.Bold = $isBold
              $p.Range.Font.Italic = $isItalic
            }

            $p.LeftIndent = 0
            $p.RightIndent = 0
            $p.FirstLineIndent = 0
            $p.SpaceBefore = 0
            $p.SpaceAfter = 6
            $p.LineSpacingRule = 5 # wdLineSpaceMultiple
            $p.LineSpacing = $word.LinesToPoints(1.15)

            # 1. Quốc hiệu
            if ($txt -match 'CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM') {
              $p.Alignment = 1 # Center
              $p.Range.Font.Size = 13
              $p.Range.Font.Bold = 1
              $p.Range.Font.Italic = 0
              $p.SpaceAfter = 2
            }
            # 2. Tiêu ngữ
            elseif ($txt -match 'Độc lập\\s*-\\s*Tự do\\s*-\\s*Hạnh phúc') {
              $p.Alignment = 1 # Center
              $p.Range.Font.Size = 14
              $p.Range.Font.Bold = 1
              $p.Range.Font.Underline = 1
              $p.SpaceAfter = 6
            }
            # 3. Địa danh, ngày tháng năm
            elseif ($txt -match 'ngày\\s+[\\d\\.]+\\s+tháng\\s+[\\d\\.]+\\s+năm\\s+\\d{4}') {
              $p.Alignment = 2 # Right
              $p.Range.Font.Size = 14
              $p.Range.Font.Italic = 1
              $p.Range.Font.Bold = 0
              $p.SpaceAfter = 10
            }
            # 4. Tên loại / Tiêu đề văn bản (IN HOA toàn bộ và không bắt đầu bằng I./1.)
            elseif (($txt -cmatch '^(BÁO CÁO|BẢN TỰ NHẬN XÉT|KẾ HOẠCH|TỜ TRÌNH|QUYẾT ĐỊNH|CÔNG VĂN|CHƯƠNG TRÌNH|THÔNG BÁO|GIẤY MỜI|BIÊN BẢN)') -or ($txt.Length -le 90 -and $txt -ceq $txt.ToUpper() -and $txt -match '[A-ZÀ-Ỹ]' -and $txt -notmatch '^(I|II|III|IV|V|VI|VII|VIII|IX|X)+\\.')) {
              $p.Alignment = 1 # Center
              $p.Range.Font.Size = 14
              $p.Range.Font.Bold = 1
              $p.SpaceAfter = 4
            }
            # 5. Trích yếu / Đề nghị / Dòng trong ngoặc dưới tiêu đề
            elseif ($txt -match '^(Đề nghị|V/v|Về việc|\\(Ban hành kèm)') {
              $p.Alignment = 1 # Center
              $p.Range.Font.Size = 14
              if ($txt.StartsWith('(')) { $p.Range.Font.Italic = 1; $p.Range.Font.Bold = 0 }
              else { $p.Range.Font.Bold = 1 }
              $p.SpaceAfter = 8
            }
            # 6. Mục La Mã lớn (I., II., III....)
            elseif ($txt -match '^(I|II|III|IV|V|VI|VII|VIII|IX|X)+\\.\\s+') {
              $p.Alignment = 0 # Left
              $p.Range.Font.Size = 14
              $p.Range.Font.Bold = 1
              $p.SpaceBefore = 6
            }
            # 7. Các dòng thông tin ngắn (1. Họ và tên, Cấp bậc, Chức vụ...)
            elseif ($txt -match '^(\\d+\\.|Họ và tên|Cấp [Bb]ậc|Chức vụ|Đơn vị|Kính gửi)') {
              $p.Alignment = 0 # Left
              $p.Range.Font.Size = 14
              $p.FirstLineIndent = $word.CentimetersToPoints(1.27)
            }
            # 8. Đoạn văn nội dung bình thường -> Căn đều 2 bên, thụt đầu dòng 1.27cm
            else {
              $p.Alignment = 3 # Justify
              $p.Range.Font.Size = 14
              $p.FirstLineIndent = $word.CentimetersToPoints(1.27)
            }
          }
        }
        $doc.SaveAs2($outP, 16)
      } finally {
        if ($doc) { try { $doc.Close($false) } catch {} }
        if ($word) { try { $word.Quit() } catch {} }
      }
    `;
    try {
      await runWordPs(ps, { QLVB_IN: fullPath, QLVB_OUT: psOutPath }, 45000);
      if (overwrite && fs.existsSync(psOutPath)) {
        fs.copyFileSync(psOutPath, outPath);
      }
    } finally {
      if (overwrite) { try { fs.unlinkSync(psOutPath); } catch {} }
    }
    return { ok: true, outPath };
  } catch (err) {
    return { ok: false, error: 'Lỗi chuẩn hóa NĐ 30: ' + err.message };
  }
});

// Bộ phân tích văn bản AI (hỗ trợ cả text chuẩn lẫn text bị dính dòng khi copy từ Gemini/Web)
function parseAiTextToNd30(rawText, userKind, userTitle, userNum) {
  const VN_UP = 'A-ZĐÀÁẢÃẠĂẮẰẲẴẶÂẤẦẨẪẬÈÉẺẼẸÊẾỀỂỄỆÌÍỈĨỊÒÓỎÕỌÔỐỒỔỖỘƠỚỜỞỠỢÙÚỦŨỤƯỨỪỬỮỰỲÝỶỸỴ';
  const VN_LO = 'a-zàáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵ';

  let text = String(rawText || '').replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ').trim();
  if (!text) {
    return {
      finalKind: String(userKind || 'CÔNG VĂN').toUpperCase(),
      finalNum: userNum || '.../...',
      subtitleLines: userTitle ? [userTitle] : [],
      blocks: [],
      recipients: [],
      signerTitle: '',
      signerNote: '',
      signerName: ''
    };
  }

  // 1. Tách các đoạn bị dính bằng 2+ dấu cách hoặc dính chữ thường -> Chữ Hoa / dấu : -> Chữ Hoa
  text = text
    .replace(/[ \t]{2,}/g, '\n')
    .replace(new RegExp(`([${VN_LO}0-9\\)\\]\\;])([${VN_UP}\\[])`, 'g'), '$1\n$2')
    .replace(new RegExp(`([:;])([${VN_UP}\\[])`, 'g'), (m, p1, p2, offset, str) => {
      const before = str.slice(Math.max(0, offset - 12), offset);
      if (/(http|https|Số|Chủ đề|Kính gửi|Nơi nhận|Lưu)$/i.test(before)) return m;
      return `${p1}\n${p2}`;
    })
    .replace(/(CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM)/g, '\n$1\n')
    .replace(/(Độc lập\s*[–-]\s*Tự do\s*[–-]\s*Hạnh phúc)/g, '\n$1\n')
    .replace(/(\[?Địa danh\]?,\s*ngày\s+[^\n]*năm\s+\d{4})/gi, '\n$1\n')
    .replace(/(BÁO CÁO(?:\s+CHUYÊN ĐỀ|\s+TỔNG KẾT|\s+KẾT QUẢ)?|KẾ HOẠCH|TỜ TRÌNH|QUYẾT ĐỊNH|THÔNG BÁO|CÔNG VĂN)(?=\s|[A-ZĐÀÁẢÃẠ]|$)/g, '\n$1\n')
    .replace(/(Nơi nhận:)/g, '\n$1\n')
    .replace(/(THỦ TRƯỞNG ĐƠN VỊ|\(Ký tên, đóng dấu\)|\[Họ và tên\])/g, '\n$1\n')
    .replace(/(\*\*)(Chủ đề:)/gi, '$1\n$2')
    .replace(/(\s+)((?:I|II|III|IV|V|VI|VII|VIII|IX|X)+\.\s+)/g, '\n$2')
    .replace(/(\s+)(\d+\.\s+[A-ZĐÀÁẢÃẠ])/g, '\n$2');

  let rawLines = text.split('\n').map(l => l.trim()).filter(Boolean);

  // 2. Lọc bỏ phần tiêu đề Quốc hiệu/Cơ quan trùng lặp ở đầu bài AI
  let detectedNum = '';
  let detectedKind = '';
  const cleanedLines = [];
  for (let i = 0; i < rawLines.length; i++) {
    let ln = rawLines[i];
    if (/^[-*_]{3,}$/.test(ln)) continue;
    if (/^#{1,6}$/.test(ln)) continue;
    if (/^\[?TÊN CƠ QUAN/i.test(ln)) continue;
    if (/^[-•\s]*(?:S|s)?ố:\s*/.test(ln) && i < 8) {
      const mNum = ln.match(/ố:\s*(.+)$/i);
      if (mNum && !detectedNum) detectedNum = mNum[1].trim();
      continue;
    }
    if (/^CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM$/i.test(ln)) continue;
    if (/^Độc lập\s*[–-]\s*Tự do\s*[–-]\s*Hạnh phúc$/i.test(ln)) continue;
    if (/^\[?Địa danh\]?,\s*ngày\s+.*năm\s+\d{4}$/i.test(ln)) continue;
    cleanedLines.push(ln);
  }

  // 3. Tách tên loại văn bản + trích yếu ở đầu nếu AI có sẵn
  const subtitleLines = [];
  let bodyStartIdx = 0;
  if (cleanedLines.length > 0) {
    const firstPlain = cleanedLines[0].replace(/^#{1,6}\s*/, '').replace(/\*\*/g, '').trim();
    if (/^(BÁO CÁO(?:\s+CHUYÊN ĐỀ|\s+TỔNG KẾT|\s+KẾT QUẢ)?|KẾ HOẠCH|TỜ TRÌNH|QUYẾT ĐỊNH|THÔNG BÁO|CÔNG VĂN)$/i.test(firstPlain)) {
      detectedKind = firstPlain.toUpperCase();
      bodyStartIdx = 1;
      while (bodyStartIdx < cleanedLines.length && bodyStartIdx <= 3) {
        const candPlain = cleanedLines[bodyStartIdx].replace(/^#{1,6}\s*/, '').replace(/\*\*/g, '').trim();
        if (/^(I|II|III|IV|V|Kính gửi|1\.)\b/.test(candPlain) || candPlain.length > 160) break;
        if (candPlain) subtitleLines.push(candPlain);
        bodyStartIdx++;
      }
    }
  }
  const isDefaultTitle = !userTitle || userTitle === `${userKind} mới` || userTitle === 'V/v ...';
  const finalKind = detectedKind || String(userKind || 'CÔNG VĂN').toUpperCase();
  const finalSubtitles = (subtitleLines.length > 0 && isDefaultTitle)
    ? subtitleLines
    : (userTitle ? [userTitle] : subtitleLines);
  const finalNum = (userNum && userNum !== '.../...') ? userNum : (detectedNum || userNum || '.../...');

  // 4. Tách phần Nơi nhận & Chữ ký ở cuối
  let bodyEndIdx = cleanedLines.length;
  let recipients = [];
  let signerTitle = '';
  let signerNote = '';
  let signerName = '';
  for (let i = bodyStartIdx; i < cleanedLines.length; i++) {
    if (/^Nơi nhận:/i.test(cleanedLines[i])) {
      bodyEndIdx = i;
      for (let j = i + 1; j < cleanedLines.length; j++) {
        const fl = cleanedLines[j];
        if (/^(THỦ TRƯỞNG ĐƠN VỊ|KT\.|TM\.|CHỦ TỊCH|GIÁM ĐỐC|ĐỒN TRƯỞNG)/i.test(fl)) {
          signerTitle = fl;
        } else if (/^\(Ký/i.test(fl)) {
          signerNote = fl;
        } else if (/^\[Họ và tên\]/i.test(fl)) {
          signerName = fl;
        } else if (signerTitle && !signerName) {
          signerName = fl;
        } else {
          const item = fl.replace(/^[-•]\s*/, '').trim();
          if (item) recipients.push('- ' + item);
        }
      }
      break;
    }
  }

  // 5. Phân loại từng khối nội dung thân bài
  const blocks = [];
  let i = bodyStartIdx;
  while (i < bodyEndIdx) {
    let ln = cleanedLines[i];

    // Bảng Markdown | a | b |
    if (/^\|.+\|$/.test(ln)) {
      const tableRows = [];
      while (i < bodyEndIdx && /^\|.+\|$/.test(cleanedLines[i])) {
        const rowTxt = cleanedLines[i];
        i++;
        if (/^\|[\s:-]+\|$/.test(rowTxt.replace(/\|/g, '|').replace(/[^|\s:-]/g, ''))) {
          if (/^\|(\s*:?-+:?\s*\|)+$/.test(rowTxt)) continue;
        }
        const cells = rowTxt.slice(1, -1).split('|').map(c => c.trim());
        tableRows.push(cells);
      }
      if (tableRows.length > 0) blocks.push({ type: 'table', rows: tableRows });
      continue;
    }

    let isMdHeading = false;
    if (/^#{1,6}\s+/.test(ln)) {
      ln = ln.replace(/^#{1,6}\s+/, '').trim();
      isMdHeading = true;
    }
    if (/^\*\s+/.test(ln)) {
      ln = '- ' + ln.slice(2).trim();
    }

    const stripMdBold = (s) => {
      const spans = [];
      let out = '';
      let pos = 0;
      const re = /\*\*(.+?)\*\*/g;
      let m;
      while ((m = re.exec(s)) !== null) {
        out += s.slice(pos, m.index);
        const st = out.length;
        out += m[1];
        spans.push([st, m[1].length]);
        pos = m.index + m[0].length;
      }
      out += s.slice(pos);
      return { clean: out.replace(/\*\*/g, ''), spans };
    };

    if (/^(I|II|III|IV|V|VI|VII|VIII|IX|X)+\.\s+/.test(ln) || isMdHeading) {
      blocks.push({ type: 'h1', text: ln.replace(/\*\*/g, '') });
    } else if (/^\d+\.\s+/.test(ln)) {
      blocks.push({ type: 'h2', text: ln.replace(/\*\*/g, '') });
    } else if (/^Kính gửi:/i.test(ln)) {
      blocks.push({ type: 'h2', text: ln.replace(/\*\*/g, '') });
    } else if (/^[“"]/.test(ln)) {
      blocks.push({ type: 'quote', text: ln.replace(/\*\*/g, '') });
    } else {
      const { clean, spans } = stripMdBold(ln);
      const colonIdx = clean.indexOf(':');
      if (colonIdx > 3 && colonIdx < 65 && !/^https?:/i.test(clean) && !clean.startsWith('Chủ đề:') && clean.length > colonIdx + 12) {
        blocks.push({
          type: 'lead_p',
          lead: clean.slice(0, colonIdx + 1),
          rest: clean.slice(colonIdx + 1),
          spans
        });
      } else {
        blocks.push({ type: 'p', text: clean, spans });
      }
    }
    i++;
  }

  return { finalKind, finalNum, subtitleLines: finalSubtitles, blocks, recipients, signerTitle, signerNote, signerName };
}

// 2. Tạo nhanh văn bản mới từ mẫu chuẩn NĐ 30 (hỗ trợ dán thẳng văn bản từ AI)
ipcMain.handle('create-nd30-template', async (_e, opts) => {
  try {
    const { rootPath, relParts, fileName, kind, parentOrg, orgName, docNum, placeDate, titleText, aiBodyText, signerRole, signerName, receivers } = opts || {};
    if (!rootPath) return { ok: false, error: 'Chưa chọn thư mục lưu.' };
    const targetDir = path.join(rootPath, ...(relParts || []));
    fs.mkdirSync(targetDir, { recursive: true });

    const parsed = parseAiTextToNd30(aiBodyText, kind, titleText, docNum);
    if (signerRole && String(signerRole).trim()) parsed.signerTitle = String(signerRole).trim().replace(/\s*\|\s*/g, '\n');
    if (signerName && String(signerName).trim()) parsed.signerName = String(signerName).trim();
    if (receivers && String(receivers).trim()) {
      parsed.recipients = String(receivers).split(/[;\n]+/).map(s => s.trim()).filter(Boolean).map(s => s.startsWith('-') ? s : `- ${s}`);
    }
    let desiredName = fileName;
    if (/^(CÔNG VĂN|BÁO CÁO|KẾ HOẠCH|TỜ TRÌNH|QUYẾT ĐỊNH)\s+mới\.docx$/i.test(desiredName) && parsed.subtitleLines.length > 0) {
      const autoTitle = `${parsed.finalKind} - ${parsed.subtitleLines[0]}`.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 65);
      if (autoTitle) desiredName = `${autoTitle}.docx`;
    }
    let outPath = path.join(targetDir, desiredName);
    if (fs.existsSync(outPath)) {
      const baseNoExt = path.basename(desiredName, '.docx');
      let idx = 2;
      while (fs.existsSync(outPath)) {
        outPath = path.join(targetDir, `${baseNoExt}_${idx}.docx`);
        idx++;
      }
    }
    const jsonPath = path.join(os.tmpdir(), `qlvb_nd30_${Date.now()}.json`);
    fs.writeFileSync(jsonPath, JSON.stringify(parsed), 'utf8');

    const ps = `
      $ErrorActionPreference = 'Stop'
      $outP = $env:QLVB_OUT
      $parentOrg = $env:QLVB_PARENT
      $orgName = $env:QLVB_ORG
      $placeDate = $env:QLVB_DATE
      $data = [System.IO.File]::ReadAllText($env:QLVB_JSON, [System.Text.Encoding]::UTF8) | ConvertFrom-Json

      $word = $null; $doc = $null
      try {
        $word = New-Object -ComObject Word.Application
        $word.Visible = $false
        $word.DisplayAlerts = 0
        $doc = $word.Documents.Add()
        $ps = $doc.PageSetup
        $ps.PaperSize = 7
        $ps.TopMargin = $word.MillimetersToPoints(20)
        $ps.BottomMargin = $word.MillimetersToPoints(20)
        $ps.LeftMargin = $word.MillimetersToPoints(30)
        $ps.RightMargin = $word.MillimetersToPoints(15)

        $doc.Content.Font.Name = 'Times New Roman'
        $doc.Content.Font.Size = 14

        $rng = $doc.Range(0, 0)
        $tbl = $doc.Tables.Add($rng, 2, 2)
        $tbl.Borders.Enable = 0
        $tbl.Columns.Item(1).Width = $word.MillimetersToPoints(72)
        $tbl.Columns.Item(2).Width = $word.MillimetersToPoints(93)

        $c11 = $tbl.Cell(1, 1).Range
        $c11.Text = "$parentOrg\`n$orgName"
        $c11.ParagraphFormat.Alignment = 1
        $c11.Font.Size = 12
        $c11.Paragraphs.Item(2).Range.Font.Bold = 1

        $c12 = $tbl.Cell(1, 2).Range
        $c12.Text = "CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM\`nĐộc lập - Tự do - Hạnh phúc"
        $c12.ParagraphFormat.Alignment = 1
        $c12.Font.Bold = 1
        $c12.Paragraphs.Item(1).Range.Font.Size = 12
        $c12.Paragraphs.Item(2).Range.Font.Size = 13
        $c12.Paragraphs.Item(2).Range.Font.Underline = 1

        $c21 = $tbl.Cell(2, 1).Range
        $c21.Text = "Số: " + $data.finalNum
        $c21.ParagraphFormat.Alignment = 1
        $c21.Font.Size = 13

        $c22 = $tbl.Cell(2, 2).Range
        $c22.Text = "$placeDate"
        $c22.ParagraphFormat.Alignment = 1
        $c22.Font.Size = 13
        $c22.Font.Italic = 1

        # Tên loại văn bản & Trích yếu
        $endRng = $doc.Range($doc.Content.End - 1, $doc.Content.End - 1)
        $endRng.InsertParagraphAfter()
        $endRng.Collapse(0)
        $endRng.Text = $data.finalKind
        $endRng.ParagraphFormat.Alignment = 1
        $endRng.ParagraphFormat.SpaceBefore = 8
        $endRng.ParagraphFormat.SpaceAfter = 2
        $endRng.Font.Bold = 1
        $endRng.Font.Size = 14

        foreach ($sub in $data.subtitleLines) {
          $subRng = $doc.Range($doc.Content.End - 1, $doc.Content.End - 1)
          $subRng.InsertParagraphAfter()
          $subRng.Collapse(0)
          $subRng.Text = $sub
          $subRng.ParagraphFormat.Alignment = 1
          $subRng.ParagraphFormat.SpaceBefore = 0
          $subRng.ParagraphFormat.SpaceAfter = 4
          $subRng.Font.Bold = 1
          $subRng.Font.Italic = $(if ($sub -match '^Chủ đề:') { 1 } else { 0 })
          $subRng.Font.Size = 14
        }

        if ($data.blocks.Count -eq 0) {
          $bodyRng = $doc.Range($doc.Content.End - 1, $doc.Content.End - 1)
          $bodyRng.InsertParagraphAfter()
          $bodyRng.Collapse(0)
          $bodyRng.Text = "Kính gửi: ....................................................\`n\`nNội dung văn bản..."
          $bodyRng.ParagraphFormat.Alignment = 3
          $bodyRng.Font.Bold = 0
          $bodyRng.Font.Size = 14
        } else {
          foreach ($blk in $data.blocks) {
            if ($blk.type -eq 'table') {
              $rCount = $blk.rows.Count
              $cCount = $blk.rows[0].Count
              $tRng = $doc.Range($doc.Content.End - 1, $doc.Content.End - 1)
              $tRng.InsertParagraphAfter()
              $tRng.Collapse(0)
              $wt = $doc.Tables.Add($tRng, $rCount, $cCount)
              $wt.Borders.Enable = 1
              for ($ri = 0; $ri -lt $rCount; $ri++) {
                for ($ci = 0; $ci -lt $cCount; $ci++) {
                  $cellRng = $wt.Cell($ri + 1, $ci + 1).Range
                  $cellRng.Text = $blk.rows[$ri][$ci]
                  $cellRng.Font.Name = 'Times New Roman'
                  $cellRng.Font.Size = 13
                  $cellRng.Font.Bold = $(if ($ri -eq 0) { 1 } else { 0 })
                  $cellRng.ParagraphFormat.Alignment = $(if ($ri -eq 0) { 1 } else { 0 })
                }
              }
              try {
                $wt.AutoFitBehavior(2)
                $wt.Rows.Item(1).Shading.BackgroundPatternColor = 15987699
              } catch {}
              continue
            }

            $pRng = $doc.Range($doc.Content.End - 1, $doc.Content.End - 1)
            $pRng.InsertParagraphAfter()
            $pRng.Collapse(0)
            $pRng.Font.Name = 'Times New Roman'
            $pRng.Font.Size = 14
            $pRng.Font.Italic = 0
            $pRng.ParagraphFormat.LineSpacingRule = 5
            $pRng.ParagraphFormat.LineSpacing = $word.LinesToPoints(1.15)

            if ($blk.type -eq 'h1') {
              $pRng.Text = $blk.text
              $pRng.Font.Bold = 1
              $pRng.ParagraphFormat.Alignment = 0
              $pRng.ParagraphFormat.FirstLineIndent = 0
              $pRng.ParagraphFormat.SpaceBefore = 8
              $pRng.ParagraphFormat.SpaceAfter = 4
            } elseif ($blk.type -eq 'h2') {
              $pRng.Text = $blk.text
              $pRng.Font.Bold = 1
              $pRng.ParagraphFormat.Alignment = 0
              $pRng.ParagraphFormat.FirstLineIndent = $word.CentimetersToPoints(1.27)
              $pRng.ParagraphFormat.SpaceBefore = 4
              $pRng.ParagraphFormat.SpaceAfter = 4
            } elseif ($blk.type -eq 'quote') {
              $pRng.Text = $blk.text
              $pRng.Font.Bold = 0
              $pRng.Font.Italic = 1
              $pRng.ParagraphFormat.Alignment = 3
              $pRng.ParagraphFormat.FirstLineIndent = $word.CentimetersToPoints(1.27)
              $pRng.ParagraphFormat.SpaceBefore = 0
              $pRng.ParagraphFormat.SpaceAfter = 6
            } elseif ($blk.type -eq 'lead_p') {
              $pRng.Text = $blk.lead + $blk.rest
              $pRng.Font.Bold = 0
              $pRng.ParagraphFormat.Alignment = 3
              $pRng.ParagraphFormat.FirstLineIndent = $word.CentimetersToPoints(1.27)
              $pRng.ParagraphFormat.SpaceBefore = 0
              $pRng.ParagraphFormat.SpaceAfter = 6
              $leadEnd = $pRng.Start + $blk.lead.Length
              $doc.Range($pRng.Start, $leadEnd).Font.Bold = 1
              if ($blk.spans) {
                foreach ($sp in $blk.spans) {
                  $doc.Range($pRng.Start + $sp[0], $pRng.Start + $sp[0] + $sp[1]).Font.Bold = 1
                }
              }
            } else {
              $pRng.Text = $blk.text
              $pRng.Font.Bold = 0
              $pRng.ParagraphFormat.Alignment = 3
              $pRng.ParagraphFormat.FirstLineIndent = $word.CentimetersToPoints(1.27)
              $pRng.ParagraphFormat.SpaceBefore = 0
              $pRng.ParagraphFormat.SpaceAfter = 6
              if ($blk.spans) {
                foreach ($sp in $blk.spans) {
                  $doc.Range($pRng.Start + $sp[0], $pRng.Start + $sp[0] + $sp[1]).Font.Bold = 1
                }
              }
            }
          }

          # Nơi nhận & Chữ ký chuẩn NĐ 30 (bảng 2 cột không viền)
          if ($data.recipients.Count -gt 0 -or -not [string]::IsNullOrWhiteSpace($data.signerTitle)) {
            $fRng = $doc.Range($doc.Content.End - 1, $doc.Content.End - 1)
            $fRng.InsertParagraphAfter()
            $fRng.Collapse(0)
            $ft = $doc.Tables.Add($fRng, 1, 2)
            $ft.Borders.Enable = 0
            $ft.Columns.Item(1).Width = $word.MillimetersToPoints(82)
            $ft.Columns.Item(2).Width = $word.MillimetersToPoints(83)

            $fc1 = $ft.Cell(1, 1).Range
            $recText = "Nơi nhận:\`n" + ($data.recipients -join "\`n")
            $fc1.Text = $recText
            $fc1.Font.Name = 'Times New Roman'
            $fc1.Font.Size = 11
            $fc1.ParagraphFormat.Alignment = 0
            $fc1.Paragraphs.Item(1).Range.Font.Size = 12
            $fc1.Paragraphs.Item(1).Range.Font.Bold = 1
            $fc1.Paragraphs.Item(1).Range.Font.Italic = 1

            $fc2 = $ft.Cell(1, 2).Range
            $sTitle = if ($data.signerTitle) { $data.signerTitle } else { 'THỦ TRƯỞNG ĐƠN VỊ' }
            $sNote = if ($data.signerNote) { $data.signerNote } else { '(Ký tên, đóng dấu)' }
            $sName = if ($data.signerName) { $data.signerName } else { '' }
            $fc2.Text = "$sTitle\`n$sNote\`n\`n\`n$sName"
            $fc2.Font.Name = 'Times New Roman'
            $fc2.Font.Size = 13
            $fc2.Font.Bold = 1
            $fc2.ParagraphFormat.Alignment = 1
            $fc2.Paragraphs.Item(2).Range.Font.Bold = 0
            $fc2.Paragraphs.Item(2).Range.Font.Italic = 1
            $fc2.Paragraphs.Item(2).Range.Font.Size = 12
          }
        }

        $doc.SaveAs2($outP, 16)
      } finally {
        if ($doc) { try { $doc.Close($false) } catch {} }
        if ($word) { try { $word.Quit() } catch {} }
      }
    `;
    try {
      await runWordPs(ps, {
        QLVB_OUT: outPath,
        QLVB_PARENT: parentOrg || 'CƠ QUAN CHỦ QUẢN',
        QLVB_ORG: orgName || 'CƠ QUAN BAN HÀNH',
        QLVB_DATE: placeDate || '..., ngày ... tháng ... năm 2026',
        QLVB_JSON: jsonPath
      }, 45000);
    } finally {
      try { fs.unlinkSync(jsonPath); } catch {}
    }

    await shell.openPath(outPath);
    return { ok: true, outPath };
  } catch (err) {
    return { ok: false, error: 'Không tạo được mẫu NĐ 30: ' + err.message };
  }
});

// 3. Chuyển đổi hàng loạt .doc -> .docx an toàn (dùng 1 phiên Word duy nhất cho tốc độ cao, sao lưu bản .doc cũ vào _Backup_DOC)
ipcMain.handle('batch-convert-doc-to-docx', async (_e, items) => {
  const results = [];
  if (!Array.isArray(items) || items.length === 0) return results;

  const jobs = [];
  for (const item of items) {
    const fullPath = item.fullPath;
    if (!fullPath || !fs.existsSync(fullPath) || !fullPath.toLowerCase().endsWith('.doc') || fullPath.includes(`${path.sep}_Backup_DOC${path.sep}`)) {
      results.push({ id: item.id, ok: false, error: 'File không hợp lệ hoặc đang nằm trong _Backup_DOC' });
      continue;
    }
    const dir = path.dirname(fullPath);
    const base = path.basename(fullPath, path.extname(fullPath));
    const newPath = path.join(dir, `${base}.docx`);
    const backupDir = path.join(item.rootFolder || dir, '_Backup_DOC');
    fs.mkdirSync(backupDir, { recursive: true });
    let backupPath = path.join(backupDir, path.basename(fullPath));
    if (fs.existsSync(backupPath)) {
      backupPath = path.join(backupDir, `${base}_${Date.now()}.doc`);
    }
    jobs.push({ id: item.id, fullPath, newPath, newName: `${base}.docx`, backupPath });
  }

  if (jobs.length === 0) return results;

  const jsonPath = path.join(os.tmpdir(), `qlvb_d2d_${Date.now()}.json`);
  const outJsonPath = path.join(os.tmpdir(), `qlvb_d2d_res_${Date.now()}.json`);
  fs.writeFileSync(jsonPath, JSON.stringify(jobs), 'utf8');

  const ps = `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $jobs = [System.IO.File]::ReadAllText($env:QLVB_D2D_IN, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
    $outList = @()
    $word = $null
    $total = $jobs.Count
    $idx = 0
    try {
      $word = New-Object -ComObject Word.Application
      $word.Visible = $false
      $word.DisplayAlerts = 0
      $word.AutomationSecurity = 3
      foreach ($j in $jobs) {
        $idx++
        $fName = [System.IO.Path]::GetFileName($j.fullPath)
        Write-Output ("PROGRESS:" + $idx + "|" + $total + "|" + $fName)
        $doc = $null
        try {
          $doc = $word.Documents.Open($j.fullPath, $false, $true)
          $doc.SaveAs2($j.newPath, 16)
          $doc.Close($false)
          $doc = $null
          $outList += @{ id = $j.id; ok = $true; error = '' }
        } catch {
          if ($doc) { try { $doc.Close($false) } catch {} }
          $outList += @{ id = $j.id; ok = $false; error = $_.Exception.Message }
        }
      }
    } finally {
      if ($word) { try { $word.Quit() } catch {} }
    }
    $jsonOut = $outList | ConvertTo-Json -Compress
    if ($outList.Count -eq 1) { $jsonOut = '[' + $jsonOut + ']' }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($env:QLVB_D2D_OUT, $jsonOut, $utf8NoBom)
  `;

  try {
    const timeoutMs = Math.max(45000, jobs.length * 8000);
    await new Promise((resolve, reject) => {
      const { spawn } = require('child_process');
      const psPath = path.join(os.tmpdir(), `qlvb_d2d_ps_${Date.now()}.ps1`);
      fs.writeFileSync(psPath, '\uFEFF' + ps, 'utf8');
      const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psPath], {
        env: { ...process.env, QLVB_D2D_IN: jsonPath, QLVB_D2D_OUT: outJsonPath },
        windowsHide: true
      });
      let errBuf = '';
      let lineBuf = '';
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        reject(new Error('Quá thời gian xử lý Word.'));
      }, timeoutMs);
      child.stdout.on('data', (chunk) => {
        lineBuf += chunk.toString('utf8');
        const parts = lineBuf.split(/\r?\n/);
        lineBuf = parts.pop() || '';
        for (const line of parts) {
          if (line.startsWith('PROGRESS:')) {
            const segs = line.slice(9).split('|');
            const cur = parseInt(segs[0], 10) || 0;
            const tot = parseInt(segs[1], 10) || 1;
            const fName = segs.slice(2).join('|');
            const pct = Math.min(100, Math.round((cur / tot) * 100));
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('doc2docx-progress', { current: cur, total: tot, percent: pct, fileName: fName });
            }
          }
        }
      });
      child.stderr.on('data', (c) => { errBuf += c.toString('utf8'); });
      child.on('close', (code) => {
        clearTimeout(timer);
        try { fs.unlinkSync(psPath); } catch {}
        if (code !== 0 && !fs.existsSync(outJsonPath)) reject(new Error(errBuf || `PowerShell exited ${code}`));
        else resolve();
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        try { fs.unlinkSync(psPath); } catch {}
        reject(e);
      });
    });
    const rawOut = fs.existsSync(outJsonPath) ? fs.readFileSync(outJsonPath, 'utf8').replace(/^\uFEFF/, '').trim() : '[]';
    const psResults = rawOut ? JSON.parse(rawOut) : [];
    const map = new Map(psResults.map(r => [r.id, r]));

    for (const j of jobs) {
      const r = map.get(j.id);
      if (r && r.ok && fs.existsSync(j.newPath)) {
        try {
          fs.renameSync(j.fullPath, j.backupPath);
        } catch (mvErr) {
          try {
            fs.copyFileSync(j.fullPath, j.backupPath);
            fs.unlinkSync(j.fullPath);
          } catch (e2) {}
        }
        results.push({ id: j.id, ok: true, newPath: j.newPath, newName: j.newName, backupPath: j.backupPath });
      } else {
        results.push({ id: j.id, ok: false, error: (r && r.error) || 'Không xuất được .docx' });
      }
    }
  } catch (err) {
    for (const j of jobs) {
      results.push({ id: j.id, ok: false, error: err.message });
    }
  } finally {
    try { fs.unlinkSync(jsonPath); } catch {}
    try { fs.unlinkSync(outJsonPath); } catch {}
  }

  return results;
});

// 4. Tạo tự động bài trình chiếu PowerPoint (.pptx) từ nội dung file Word (hỗ trợ Tóm tắt ý chính 10-15 slide, Đầy đủ hoặc Dán dàn ý AI)
ipcMain.handle('word-to-pptx', async (_e, opts) => {
  const { fullPath, rootPath, theme = 'red-gold', transition = 'fade', animate = true, mode = 'summary', aiOutlineText = '' } = opts || {};
  const hasAiOutline = String(aiOutlineText || '').trim().length > 10;
  if (!hasAiOutline && (!fullPath || !fs.existsSync(fullPath))) {
    return { ok: false, error: 'Không tìm thấy file Word gốc.' };
  }

  const dir = hasAiOutline ? (rootPath || app.getPath('documents')) : path.dirname(fullPath);
  const base = hasAiOutline ? 'TrinhChieu_Tu_AI' : path.basename(fullPath, path.extname(fullPath));
  let outPath = path.join(dir, `${base}_TrinhChieu.pptx`);
  let idx = 2;
  while (fs.existsSync(outPath)) {
    outPath = path.join(dir, `${base}_TrinhChieu_${idx}.pptx`);
    idx++;
  }

  const extractJson = path.join(os.tmpdir(), `qlvb_w2p_in_${Date.now()}.json`);
  const slidesJson = path.join(os.tmpdir(), `qlvb_w2p_sl_${Date.now()}.json`);

  const condenseText = (raw, maxLen = 155) => {
    const clean = String(raw || '').replace(/^[-+•*]\s+/, '').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length < 8 || /^[\d\.\-\)\s]+$/.test(clean)) return '';
    // Tách câu thông minh: KHÔNG cắt sau số thứ tự (1., 2., 3.) hay chữ viết tắt (đ/c., TP., QĐ., NĐ.)
    const sentences = clean
      .split(/(?<=[a-zàáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵ\)\]][\.\!\?])\s+(?=[A-ZĐÀÁẢÃẠĂẮẰẲẴẶÂẤẦẨẪẬÈÉẺẼẸÊẾỀỂỄỆÌÍỈĨỊÒÓỎÕỌÔỐỒỔỖỘƠỚỜỞỠỢÙÚỦŨỤƯỨỪỬỮỰỲÝỶỸỴ“"0-9])/)
      .map(s => s.trim())
      .filter(s => s.length >= 12);
    let picked = sentences[0] || clean;
    if (sentences.length > 1) {
      const important = sentences.find(s => /(\d+%|\d+\/\d+|nhằm|mục tiêu|yêu cầu|trọng tâm|kết quả|tập trung|đảm bảo|thực hiện|nghiêm|quyết tâm)/i.test(s));
      if (important) picked = important;
    }
    if (picked.length <= maxLen) return picked;
    const cut = picked.slice(0, maxLen);
    const sp = cut.lastIndexOf(' ');
    return (sp > 65 ? cut.slice(0, sp) : cut).trim() + '...';
  };

  try {
    let paras = [];
    let tables = [];
    if (hasAiOutline) {
      paras = String(aiOutlineText).replace(/\r\n/g, '\n').split('\n').map(l => l.replace(/^#{1,6}\s*/, '').replace(/\*\*/g, '').trim()).filter(Boolean).map(t => ({ text: t, bold: false }));
    } else {
      // Bước 1: Dùng Word COM trích xuất đoạn văn & bảng biểu chuẩn xác
      const psExtract = `
        $ErrorActionPreference = 'Stop'
        $inP = $env:QLVB_IN
        $outJ = $env:QLVB_JSON
        $word = $null; $doc = $null
        $paras = @()
        $tables = @()
        try {
          $word = New-Object -ComObject Word.Application
          $word.Visible = $false
          $word.DisplayAlerts = 0
          $doc = $word.Documents.Open($inP, $false, $true)
          foreach ($p in $doc.Paragraphs) {
            if ($p.Range.Tables.Count -eq 0) {
              $t = $p.Range.Text.Trim()
              if (-not [string]::IsNullOrWhiteSpace($t)) {
                $paras += @{ text = $t; bold = ($p.Range.Font.Bold -eq -1 -or $p.Range.Font.Bold -eq 1) }
              }
            }
          }
          foreach ($tbl in $doc.Tables) {
            if ($tbl.Borders.Enable -eq 0 -and $tbl.Rows.Count -le 2 -and $tbl.Columns.Count -eq 2) { continue }
            $rows = @()
            $maxR = [Math]::Min($tbl.Rows.Count, 8)
            $maxC = [Math]::Min($tbl.Columns.Count, 6)
            for ($r = 1; $r -le $maxR; $r++) {
              $rowArr = @()
              for ($c = 1; $c -le $maxC; $c++) {
                try {
                  $cellTxt = ($tbl.Cell($r, $c).Range.Text -replace "[\\r\\a]+", " ").Trim()
                  $rowArr += $cellTxt
                } catch { $rowArr += "" }
              }
              $rows += ,$rowArr
            }
            if ($rows.Count -ge 2) { $tables += ,@{ rows = $rows } }
          }
        } finally {
          if ($doc) { try { $doc.Close($false) } catch {} }
          if ($word) { try { $word.Quit() } catch {} }
        }
        $res = @{ paras = $paras; tables = $tables } | ConvertTo-Json -Depth 6 -Compress
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($outJ, $res, $utf8NoBom)
      `;
      await runWordPs(psExtract, { QLVB_IN: fullPath, QLVB_JSON: extractJson }, 45000);
      const rawEx = fs.readFileSync(extractJson, 'utf8').replace(/^\uFEFF/, '').trim();
      const extracted = JSON.parse(rawEx || '{"paras":[],"tables":[]}');
      paras = Array.isArray(extracted.paras) ? extracted.paras : [];
      tables = Array.isArray(extracted.tables) ? extracted.tables : [];
    }

    // Bước 2: Chia Slide thông minh (Bìa + Mục lục + các mục rút gọn ý chính / đầy đủ + bảng + Kết thúc)
    let docTitle = base.replace(/_/g, ' ');
    let docSubtitle = '';
    const contentParas = [];
    for (let i = 0; i < paras.length; i++) {
      const t = String(paras[i].text || '').trim();
      if (!t) continue;
      if (/^(CỘNG HÒA XÃ HỘI|Độc lập\s*[–-]\s*Tự do|Số:|Nơi nhận:|THỦ TRƯỞNG|\(Ký|\[Họ)/i.test(t)) continue;
      if (i < 6 && /^(BÁO CÁO|KẾ HOẠCH|CÔNG VĂN|TỜ TRÌNH|QUYẾT ĐỊNH|CHƯƠNG TRÌNH)/i.test(t)) {
        docTitle = t;
        continue;
      }
      if (i < 8 && !docSubtitle && !/^(I|II|III|IV|V|1)\.\s/.test(t) && t.length < 140 && contentParas.length === 0) {
        docSubtitle = t;
        continue;
      }
      contentParas.push(paras[i]);
    }

    const isSummary = mode !== 'full';
    const contentSlides = [];
    const tocTitles = [];
    let curTitle = 'NỘI DUNG CHÍNH';
    let curBullets = [];
    const flushBullets = () => {
      if (curBullets.length === 0) return;
      const maxPerSlide = isSummary ? 5 : 7;
      const maxChars = isSummary ? 580 : 700;
      let chunk = [];
      let charCnt = 0;
      let part = 1;
      let slidesForSection = 0;
      for (let bi = 0; bi < curBullets.length; bi++) {
        const b = curBullets[bi];
        if ((chunk.length >= maxPerSlide || charCnt + b.text.length > maxChars) && chunk.length > 0) {
          if (isSummary && slidesForSection >= 2) break;
          // Không để mục con (sub) đứng mồ côi ở cuối slide
          let carry = null;
          if (chunk.length > 1 && chunk[chunk.length - 1].kind === 'sub') {
            carry = chunk.pop();
          }
          contentSlides.push({ type: 'bullets', title: part === 1 ? curTitle : `${curTitle} (tiếp)`, items: chunk });
          slidesForSection++;
          chunk = carry ? [carry] : [];
          charCnt = carry ? carry.text.length : 0;
          part++;
        }
        chunk.push(b);
        charCnt += b.text.length;
      }
      if (chunk.length > 0 && !(isSummary && slidesForSection >= 2)) {
        // Nếu trang cuối chỉ có 1-2 ý rất ngắn thì gộp ngược vào trang trước cùng mục
        const prev = contentSlides[contentSlides.length - 1];
        const chunkChars = chunk.reduce((a, x) => a + x.text.length, 0);
        if (prev && prev.title.startsWith(curTitle) && prev.items.length + chunk.length <= 7 && chunkChars < 240) {
          prev.items.push(...chunk);
        } else if (chunk.some(x => x.kind === 'bullet' || x.text.length > 10)) {
          contentSlides.push({ type: 'bullets', title: part === 1 ? curTitle : `${curTitle} (tiếp)`, items: chunk });
        }
      }
      curBullets = [];
    };

    for (const p of contentParas) {
      const t = String(p.text || '').replace(/\s+:/g, ':').trim();
      if (!t || t.length < 6 || /^[\d\.\-\)\s]+$/.test(t)) continue;
      if (/^(I|II|III|IV|V|VI|VII|VIII|IX|X)+\.\s+/.test(t)) {
        flushBullets();
        curTitle = t;
        if (!tocTitles.includes(t)) tocTitles.push(t);
      } else if (/^\d+\.\s+/.test(t) && t.length < 110) {
        if (curBullets.length >= (isSummary ? 5 : 6)) flushBullets();
        curBullets.push({ kind: 'sub', text: t });
      } else {
        const clean = isSummary ? condenseText(t, 155) : (t.replace(/^[-+•*]\s+/, '').trim().slice(0, 260));
        if (clean && clean.length >= 8) curBullets.push({ kind: 'bullet', text: `• ${clean}` });
      }
    }
    flushBullets();

    // Giới hạn tổng số slide nội dung ở chế độ Tóm tắt (~12-14 slide) để bài trình chiếu luôn gọn
    const finalContentSlides = isSummary && contentSlides.length > 13
      ? contentSlides.filter(s => !s.title.endsWith('(tiếp)')).slice(0, 13)
      : contentSlides;

    const slides = [];
    slides.push({ type: 'cover', title: docTitle, subtitle: docSubtitle || (isSummary ? 'Tóm tắt nội dung trọng tâm' : 'Báo cáo trình chiếu từ văn bản Word') });
    if (tocTitles.length >= 2) {
      slides.push({
        type: 'bullets',
        title: 'NỘI DUNG TRÌNH CHIẾU',
        items: tocTitles.slice(0, 7).map(t => ({ kind: 'sub', text: t }))
      });
    }
    slides.push(...finalContentSlides);

    for (let ti = 0; ti < tables.length; ti++) {
      if (tables[ti].rows && tables[ti].rows.length >= 2) {
        slides.push({ type: 'table', title: `Bảng số liệu tổng hợp ${tables.length > 1 ? `(${ti + 1})` : ''}`.trim(), rows: tables[ti].rows });
      }
    }

    slides.push({ type: 'end', title: 'TRÂN TRỌNG CẢM ƠN!', subtitle: docTitle });

    fs.writeFileSync(slidesJson, JSON.stringify({ theme, transition, animate: !!animate, docTitle, slides }), 'utf8');

    // Bước 3: Dùng PowerPoint COM dựng file .pptx hoàn chỉnh có chuyển cảnh & hiệu ứng
    const psPpt = `
      $ErrorActionPreference = 'Stop'
      $cfg = [System.IO.File]::ReadAllText($env:QLVB_SLIDES, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
      $outP = $env:QLVB_OUT

      # Bảng màu RGB (PowerPoint dùng BGR integer: R + G*256 + B*65536)
      function Rgb([int]$r, [int]$g, [int]$b) { return ($r + ($g * 256) + ($b * 65536)) }
      if ($cfg.theme -eq 'green') {
        $cPrimary = Rgb 20 83 45; $cAccent = Rgb 22 163 74; $cBg = Rgb 248 250 252; $cText = Rgb 15 23 42; $cMuted = Rgb 100 116 139
      } elseif ($cfg.theme -eq 'navy') {
        $cPrimary = Rgb 15 23 42; $cAccent = Rgb 37 99 235; $cBg = Rgb 248 250 252; $cText = Rgb 15 23 42; $cMuted = Rgb 100 116 139
      } else {
        $cPrimary = Rgb 153 27 27; $cAccent = Rgb 217 119 6; $cBg = Rgb 255 251 235; $cText = Rgb 30 41 59; $cMuted = Rgb 120 113 108
      }
      $cWhite = Rgb 255 255 255

      $transCode = 3849 # ppEffectFade
      if ($cfg.transition -eq 'push') { $transCode = 3853 }
      elseif ($cfg.transition -eq 'wipe') { $transCode = 3846 }

      $ppt = $null; $pres = $null
      try {
        $ppt = New-Object -ComObject PowerPoint.Application
        $pres = $ppt.Presentations.Add(-1)
        $pres.PageSetup.SlideWidth = 960
        $pres.PageSetup.SlideHeight = 540

        $totalSlides = $cfg.slides.Count
        $sNum = 0
        foreach ($sd in $cfg.slides) {
          $sNum++
          $sl = $pres.Slides.Add($sNum, 12) # ppLayoutBlank = 12
          $sl.FollowMasterBackground = 0
          $sl.SlideShowTransition.EntryEffect = $transCode
          $sl.SlideShowTransition.Duration = 0.6

          if ($sd.type -eq 'cover' -or $sd.type -eq 'end') {
            $sl.Background.Fill.ForeColor.RGB = $cPrimary
            $bar = $sl.Shapes.AddShape(1, 0, 215, 960, 7)
            $bar.Fill.ForeColor.RGB = $cAccent; $bar.Line.Visible = 0

            $tbTitle = $sl.Shapes.AddTextbox(1, 70, 120, 820, 170)
            $tbTitle.TextFrame.WordWrap = -1
            $tbTitle.TextFrame.TextRange.Text = $sd.title
            $tbTitle.TextFrame.TextRange.Font.Name = 'Times New Roman'
            $tbTitle.TextFrame.TextRange.Font.Size = 36
            $tbTitle.TextFrame.TextRange.Font.Bold = -1
            $tbTitle.TextFrame.TextRange.Font.Color.RGB = $cWhite
            $tbTitle.TextFrame.TextRange.ParagraphFormat.Alignment = 2

            $tbSub = $sl.Shapes.AddTextbox(1, 90, 295, 780, 130)
            $tbSub.TextFrame.WordWrap = -1
            $tbSub.TextFrame.TextRange.Text = $sd.subtitle
            $tbSub.TextFrame.TextRange.Font.Name = 'Times New Roman'
            $tbSub.TextFrame.TextRange.Font.Size = 20
            $tbSub.TextFrame.TextRange.Font.Italic = -1
            $tbSub.TextFrame.TextRange.Font.Color.RGB = $cWhite
            $tbSub.TextFrame.TextRange.ParagraphFormat.Alignment = 2
          } else {
            $sl.Background.Fill.ForeColor.RGB = $cBg
            $hdr = $sl.Shapes.AddShape(1, 0, 0, 960, 76)
            $hdr.Fill.ForeColor.RGB = $cPrimary; $hdr.Line.Visible = 0
            $line = $sl.Shapes.AddShape(1, 0, 76, 960, 5)
            $line.Fill.ForeColor.RGB = $cAccent; $line.Line.Visible = 0

            $tbH = $sl.Shapes.AddTextbox(1, 36, 14, 888, 54)
            $tbH.TextFrame.WordWrap = -1
            $tbH.TextFrame.TextRange.Text = $sd.title
            $tbH.TextFrame.TextRange.Font.Name = 'Times New Roman'
            $tbH.TextFrame.TextRange.Font.Size = 24
            $tbH.TextFrame.TextRange.Font.Bold = -1
            $tbH.TextFrame.TextRange.Font.Color.RGB = $cWhite

            if ($sd.type -eq 'table') {
              $rCnt = $sd.rows.Count
              $cCnt = $sd.rows[0].Count
              $tSh = $sl.Shapes.AddTable($rCnt, $cCnt, 36, 100, 888, 390)
              $tbl = $tSh.Table
              for ($ri = 0; $ri -lt $rCnt; $ri++) {
                for ($ci = 0; $ci -lt $cCnt; $ci++) {
                  $cell = $tbl.Cell($ri + 1, $ci + 1)
                  $cell.Shape.TextFrame.TextRange.Text = $sd.rows[$ri][$ci]
                  $cell.Shape.TextFrame.TextRange.Font.Name = 'Times New Roman'
                  $cell.Shape.TextFrame.TextRange.Font.Size = 14
                  if ($ri -eq 0) {
                    $cell.Shape.Fill.ForeColor.RGB = $cPrimary
                    $cell.Shape.TextFrame.TextRange.Font.Color.RGB = $cWhite
                    $cell.Shape.TextFrame.TextRange.Font.Bold = -1
                  } else {
                    $cell.Shape.Fill.ForeColor.RGB = $cWhite
                    $cell.Shape.TextFrame.TextRange.Font.Color.RGB = $cText
                  }
                }
              }
              if ($cfg.animate) {
                try { $sl.TimeLine.MainSequence.AddEffect($tSh, 10, 0, 1) | Out-Null } catch {}
              }
            } else {
              $card = $sl.Shapes.AddShape(5, 36, 94, 888, 398) # msoShapeRoundedRectangle = 5
              $card.Fill.ForeColor.RGB = $cWhite
              $card.Line.ForeColor.RGB = Rgb 226 232 240
              $card.Adjustments.Item(1) = 0.03
              $tbB = $sl.Shapes.AddTextbox(1, 56, 108, 848, 372)
              $tbB.TextFrame.WordWrap = -1
              $linesArr = @()
              foreach ($it in $sd.items) { $linesArr += $it.text }
              $tbB.TextFrame.TextRange.Text = ($linesArr -join "\`r")
              $tbB.TextFrame.TextRange.ParagraphFormat.Bullet.Visible = 0
              $tbB.TextFrame.TextRange.Font.Name = 'Times New Roman'

              $pi = 0
              foreach ($it in $sd.items) {
                $pi++
                try {
                  $pr = $tbB.TextFrame.TextRange.Paragraphs($pi)
                  $pr.ParagraphFormat.Bullet.Visible = 0
                  if ($it.kind -eq 'sub') {
                    $pr.Font.Size = 21
                    $pr.Font.Bold = -1
                    $pr.Font.Color.RGB = $cPrimary
                    $pr.ParagraphFormat.SpaceBefore = 8
                    $pr.ParagraphFormat.SpaceAfter = 4
                  } else {
                    $pr.Font.Size = 18
                    $pr.Font.Bold = 0
                    $pr.Font.Color.RGB = $cText
                    $pr.ParagraphFormat.SpaceBefore = 0
                    $pr.ParagraphFormat.SpaceAfter = 8
                  }
                } catch {}
              }

              if ($cfg.animate) {
                try { $sl.TimeLine.MainSequence.AddEffect($tbB, 10, 0, 1) | Out-Null } catch {}
              }
            }

            $tbF = $sl.Shapes.AddTextbox(1, 36, 504, 760, 24)
            $tbF.TextFrame.TextRange.Text = $cfg.docTitle
            $tbF.TextFrame.TextRange.Font.Name = 'Times New Roman'
            $tbF.TextFrame.TextRange.Font.Size = 11
            $tbF.TextFrame.TextRange.Font.Italic = -1
            $tbF.TextFrame.TextRange.Font.Color.RGB = $cMuted

            $tbP = $sl.Shapes.AddTextbox(1, 820, 504, 104, 24)
            $tbP.TextFrame.TextRange.Text = "Trang $sNum / $totalSlides"
            $tbP.TextFrame.TextRange.Font.Name = 'Times New Roman'
            $tbP.TextFrame.TextRange.Font.Size = 11
            $tbP.TextFrame.TextRange.Font.Bold = -1
            $tbP.TextFrame.TextRange.Font.Color.RGB = $cPrimary
            $tbP.TextFrame.TextRange.ParagraphFormat.Alignment = 3
          }
        }
        $pres.SaveAs($outP)
      } finally {
        if ($pres) { try { $pres.Close() } catch {} }
        if ($ppt) { try { $ppt.Quit() } catch {} }
      }
    `;
    await runWordPs(psPpt, { QLVB_SLIDES: slidesJson, QLVB_OUT: outPath }, 60000);
    await shell.openPath(outPath);
    return { ok: true, outPath, slideCount: slides.length };
  } catch (err) {
    return { ok: false, error: 'Không tạo được PowerPoint: ' + err.message };
  } finally {
    try { fs.unlinkSync(extractJson); } catch {}
    try { fs.unlinkSync(slidesJson); } catch {}
  }
});

// 5. Tìm & Thay thế chữ hàng loạt trong nhiều file Word (sao lưu vào _Backup_Replace)
ipcMain.handle('batch-replace-word', async (_e, opts) => {
  const { items = [], findText = '', replaceText = '', matchCase = false, backup = true } = opts || {};
  if (!findText) return { ok: false, error: 'Chưa nhập từ cần tìm.' };
  if (!Array.isArray(items) || items.length === 0) return { ok: false, error: 'Chưa chọn file Word nào.' };

  const jobs = [];
  for (const it of items) {
    const fp = it.fullPath;
    if (!fp || !fs.existsSync(fp) || !/\.(docx|doc)$/i.test(fp)) continue;
    let backupPath = '';
    if (backup) {
      const bDir = path.join(it.rootFolder || path.dirname(fp), '_Backup_Replace');
      fs.mkdirSync(bDir, { recursive: true });
      backupPath = path.join(bDir, path.basename(fp));
      if (fs.existsSync(backupPath)) {
        const ext = path.extname(fp);
        backupPath = path.join(bDir, `${path.basename(fp, ext)}_${Date.now()}${ext}`);
      }
    }
    jobs.push({ id: it.id, fullPath: fp, backupPath });
  }
  if (jobs.length === 0) return { ok: false, error: 'Không có file Word hợp lệ.' };

  const inJson = path.join(os.tmpdir(), `qlvb_rep_in_${Date.now()}.json`);
  const outJson = path.join(os.tmpdir(), `qlvb_rep_out_${Date.now()}.json`);
  fs.writeFileSync(inJson, JSON.stringify({ jobs, findText, replaceText, matchCase: !!matchCase, backup: !!backup }), 'utf8');

  const ps = `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $cfg = [System.IO.File]::ReadAllText($env:QLVB_REP_IN, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
    $results = @()
    $word = $null
    $total = $cfg.jobs.Count
    $idx = 0
    try {
      $word = New-Object -ComObject Word.Application
      $word.Visible = $false
      $word.DisplayAlerts = 0
      $word.AutomationSecurity = 3
      foreach ($j in $cfg.jobs) {
        $idx++
        $fName = [System.IO.Path]::GetFileName($j.fullPath)
        Write-Output ("PROGRESS:" + $idx + "|" + $total + "|" + $fName)
        $doc = $null
        try {
          if ($cfg.backup -and $j.backupPath) {
            Copy-Item -LiteralPath $j.fullPath -Destination $j.backupPath -Force
          }
          $doc = $word.Documents.Open($j.fullPath, $false, $false)
          $changed = $false
          $fnd = $doc.Content.Find
          $fnd.ClearFormatting()
          $fnd.Replacement.ClearFormatting()
          if ($fnd.Execute($cfg.findText, $cfg.matchCase, $false, $false, $false, $false, $true, 1, $false, $cfg.replaceText, 2)) {
            $changed = $true
          }
          foreach ($sec in $doc.Sections) {
            foreach ($hf in @($sec.Headers, $sec.Footers)) {
              for ($hi = 1; $hi -le 3; $hi++) {
                try {
                  $r = $hf.Item($hi).Range
                  if ($r.Find.Execute($cfg.findText, $cfg.matchCase, $false, $false, $false, $false, $true, 1, $false, $cfg.replaceText, 2)) {
                    $changed = $true
                  }
                } catch {}
              }
            }
          }
          if ($changed) { $doc.Save() }
          $doc.Close($false)
          $doc = $null
          $results += @{ id = $j.id; ok = $true; changed = $changed; error = '' }
        } catch {
          if ($doc) { try { $doc.Close($false) } catch {} }
          $results += @{ id = $j.id; ok = $false; changed = $false; error = $_.Exception.Message }
        }
      }
    } finally {
      if ($word) { try { $word.Quit() } catch {} }
    }
    $jsonOut = $results | ConvertTo-Json -Compress
    if ($results.Count -eq 1) { $jsonOut = '[' + $jsonOut + ']' }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($env:QLVB_REP_OUT, $jsonOut, $utf8NoBom)
  `;

  try {
    const timeoutMs = Math.max(45000, jobs.length * 8000);
    await new Promise((resolve, reject) => {
      const { spawn } = require('child_process');
      const psPath = path.join(os.tmpdir(), `qlvb_rep_ps_${Date.now()}.ps1`);
      fs.writeFileSync(psPath, '\uFEFF' + ps, 'utf8');
      const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psPath], {
        env: { ...process.env, QLVB_REP_IN: inJson, QLVB_REP_OUT: outJson },
        windowsHide: true
      });
      let errBuf = '';
      let lineBuf = '';
      const timer = setTimeout(() => { try { child.kill(); } catch {}; reject(new Error('Quá thời gian xử lý Word.')); }, timeoutMs);
      child.stdout.on('data', (chunk) => {
        lineBuf += chunk.toString('utf8');
        const parts = lineBuf.split(/\r?\n/);
        lineBuf = parts.pop() || '';
        for (const line of parts) {
          if (line.startsWith('PROGRESS:')) {
            const segs = line.slice(9).split('|');
            const cur = parseInt(segs[0], 10) || 0;
            const tot = parseInt(segs[1], 10) || 1;
            const fName = segs.slice(2).join('|');
            const pct = Math.min(100, Math.round((cur / tot) * 100));
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('word-replace-progress', { current: cur, total: tot, percent: pct, fileName: fName });
            }
          }
        }
      });
      child.stderr.on('data', (c) => { errBuf += c.toString('utf8'); });
      child.on('close', (code) => {
        clearTimeout(timer);
        try { fs.unlinkSync(psPath); } catch {}
        if (code !== 0 && !fs.existsSync(outJson)) reject(new Error(errBuf || `PowerShell exited ${code}`));
        else resolve();
      });
    });
    const rawOut = fs.existsSync(outJson) ? fs.readFileSync(outJson, 'utf8').replace(/^\uFEFF/, '').trim() : '[]';
    const list = rawOut ? JSON.parse(rawOut) : [];
    const okCnt = list.filter(x => x.ok).length;
    const changedCnt = list.filter(x => x.changed).length;
    const errItem = list.find(x => !x.ok);
    return { ok: true, total: jobs.length, okCnt, changedCnt, firstError: errItem ? errItem.error : '' };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    try { fs.unlinkSync(inJson); } catch {}
    try { fs.unlinkSync(outJson); } catch {}
  }
});

// 6. Gộp nhiều file Word / PDF / Ảnh thành 1 file PDF tổng hợp
ipcMain.handle('merge-to-pdf', async (_e, opts) => {
  const { items = [], defaultDir = '' } = opts || {};
  if (!Array.isArray(items) || items.length === 0) return { ok: false, error: 'Chưa chọn file nào để gộp.' };

  const d = new Date();
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  const pick = await dialog.showSaveDialog(mainWindow, {
    title: 'Lưu file PDF tổng hợp',
    defaultPath: path.join(defaultDir || app.getPath('documents'), `TongHop_${dd}${mm}${yyyy}.pdf`),
    filters: [{ name: 'PDF Document', extensions: ['pdf'] }]
  });
  if (pick.canceled || !pick.filePath) return { ok: false, canceled: true };
  const outPdfPath = pick.filePath;

  const tempPdfs = [];
  const wordJobs = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it.fullPath || !fs.existsSync(it.fullPath)) continue;
    const ext = path.extname(it.fullPath).toLowerCase();
    if (ext === '.doc' || ext === '.docx') {
      const tmpPdf = path.join(os.tmpdir(), `qlvb_mp_${Date.now()}_${i}.pdf`);
      tempPdfs.push(tmpPdf);
      wordJobs.push({ idx: i, inPath: it.fullPath, outPath: tmpPdf });
    }
  }

  try {
    if (wordJobs.length > 0) {
      const wInJson = path.join(os.tmpdir(), `qlvb_mp_in_${Date.now()}.json`);
      fs.writeFileSync(wInJson, JSON.stringify(wordJobs), 'utf8');
      const psWord = `
        $ErrorActionPreference = 'Stop'
        $jobs = [System.IO.File]::ReadAllText($env:QLVB_MP_IN, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
        $word = $null
        try {
          $word = New-Object -ComObject Word.Application
          $word.Visible = $false
          $word.DisplayAlerts = 0
          foreach ($j in $jobs) {
            $doc = $word.Documents.Open($j.inPath, $false, $true)
            $doc.SaveAs2($j.outPath, 17)
            $doc.Close($false)
          }
        } finally {
          if ($word) { try { $word.Quit() } catch {} }
        }
      `;
      try {
        await runWordPs(psWord, { QLVB_MP_IN: wInJson }, Math.max(45000, wordJobs.length * 10000));
      } finally {
        try { fs.unlinkSync(wInJson); } catch {}
      }
    }

    const { PDFDocument } = require(path.join(__dirname, 'assets', 'pdf-lib.min.js'));
    const mergedPdf = await PDFDocument.create();
    const wordOutMap = new Map(wordJobs.map(w => [w.idx, w.outPath]));

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it.fullPath || !fs.existsSync(it.fullPath)) continue;
      const ext = path.extname(it.fullPath).toLowerCase();
      if (ext === '.pdf' || ext === '.doc' || ext === '.docx') {
        const pdfFile = ext === '.pdf' ? it.fullPath : wordOutMap.get(i);
        if (!pdfFile || !fs.existsSync(pdfFile)) continue;
        const srcDoc = await PDFDocument.load(fs.readFileSync(pdfFile), { ignoreEncryption: true });
        const copied = await mergedPdf.copyPages(srcDoc, srcDoc.getPageIndices());
        copied.forEach(p => mergedPdf.addPage(p));
      } else if (['.png', '.jpg', '.jpeg'].includes(ext)) {
        const imgBytes = fs.readFileSync(it.fullPath);
        const img = ext === '.png' ? await mergedPdf.embedPng(imgBytes) : await mergedPdf.embedJpg(imgBytes);
        const page = mergedPdf.addPage([595.28, 841.89]); // A4
        const maxW = 555, maxH = 800;
        const scale = Math.min(maxW / img.width, maxH / img.height, 1);
        const w = img.width * scale;
        const h = img.height * scale;
        page.drawImage(img, {
          x: (595.28 - w) / 2,
          y: (841.89 - h) / 2,
          width: w,
          height: h
        });
      }
    }

    const outBytes = await mergedPdf.save();
    fs.writeFileSync(outPdfPath, outBytes);
    await shell.openPath(outPdfPath);
    return { ok: true, outPath: outPdfPath, pageCount: mergedPdf.getPageCount() };
  } catch (err) {
    return { ok: false, error: 'Lỗi gộp PDF: ' + err.message };
  } finally {
    tempPdfs.forEach(p => { try { fs.unlinkSync(p); } catch {} });
  }
});

ipcMain.handle('pick-external-files', async (_e, opts) => {
  try {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: (opts && opts.title) || 'Chọn file từ máy tính',
      properties: ['openFile', 'multiSelections'],
      filters: (opts && opts.filters) || [
        { name: 'Ảnh, PDF, Word', extensions: ['jpg', 'jpeg', 'png', 'pdf', 'doc', 'docx'] },
        { name: 'Ảnh (JPG, PNG)', extensions: ['jpg', 'jpeg', 'png'] },
        { name: 'Văn bản (PDF, Word)', extensions: ['pdf', 'doc', 'docx'] },
        { name: 'Tất cả file', extensions: ['*'] }
      ]
    });
    if (res.canceled || !res.filePaths || res.filePaths.length === 0) return { canceled: true, files: [] };
    return {
      canceled: false,
      files: res.filePaths.map(fp => ({
        fullPath: fp,
        name: path.basename(fp),
        ext: path.extname(fp).replace(/^\./, '').toLowerCase()
      }))
    };
  } catch (err) {
    return { canceled: false, files: [], error: err.message };
  }
});

ipcMain.handle('pdf-to-docx', async (_e, opts) => {
  let tempPdf = '';
  let tempJson = '';
  try {
    const { pdfPath, pdfBytes, scannedText, defaultName, defaultDir } = opts || {};
    const useTextRebuild = typeof scannedText === 'string' && scannedText.trim().length > 0;
    let srcPdf = pdfPath;
    if (!useTextRebuild) {
      if ((!srcPdf || !fs.existsSync(srcPdf)) && pdfBytes) {
        tempPdf = path.join(os.tmpdir(), `qlvb_pdf2doc_${Date.now()}.pdf`);
        fs.writeFileSync(tempPdf, Buffer.from(pdfBytes));
        srcPdf = tempPdf;
      }
      if (!srcPdf || !fs.existsSync(srcPdf)) {
        return { ok: false, error: 'Không tìm thấy file PDF nguồn để chuyển đổi.' };
      }
    }

    const baseName = (defaultName || (srcPdf ? path.basename(srcPdf, path.extname(srcPdf)) : '') || 'VanBan').replace(/[\\/:*?"<>|]+/g, ' ').trim();
    const saveRes = await dialog.showSaveDialog(mainWindow, {
      title: 'Lưu file Word (.docx) chuyển từ PDF',
      defaultPath: path.join(defaultDir || (srcPdf ? path.dirname(srcPdf) : '') || app.getPath('documents'), `${baseName}.docx`),
      filters: [{ name: 'Word Document (*.docx)', extensions: ['docx'] }]
    });
    if (saveRes.canceled || !saveRes.filePath) return { canceled: true };
    const outPath = saveRes.filePath;

    if (useTextRebuild) {
      const blocks = [];
      let tbl = [];
      const flushTbl = () => {
        if (tbl.length > 0) { blocks.push({ type: 'table', rows: tbl }); tbl = []; }
      };
      const cleanedScan = scannedText
        .replace(/```[a-zA-Z]*\r?\n?/g, '')
        .replace(/```/g, '')
        .replace(/\r\n/g, '\n');
      for (const rawLine of cleanedScan.split('\n')) {
        const t = rawLine.trim();
        if (/^---\s*TRANG\s+\d+\s*---$/i.test(t)) { flushTbl(); blocks.push({ type: 'pagebreak' }); continue; }
        if (/^\|.*\|$/.test(t)) {
          const cells = t.slice(1, -1).split('|').map(x => x.trim());
          if (cells.every(c => /^[-:\s]*$/.test(c))) continue;
          tbl.push(cells);
          continue;
        }
        flushTbl();
        if (t) blocks.push({ type: 'p', text: t.replace(/\*\*(.*?)\*\*/g, '$1').replace(/^#{1,6}\s*/, '') });
      }
      flushTbl();
      if (blocks.length === 0) return { ok: false, error: 'Chưa có nội dung chữ hoặc bảng để xuất Word.' };
      tempJson = path.join(os.tmpdir(), `qlvb_scandocx_${Date.now()}.json`);
      fs.writeFileSync(tempJson, JSON.stringify({ blocks }), 'utf8');

      const psBuild = `
        $ErrorActionPreference = 'Stop'
        $payload = [System.IO.File]::ReadAllText($env:QLVB_JSON, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
        $blocks = @($payload.blocks)
        $word = $null; $doc = $null
        try {
          $word = New-Object -ComObject Word.Application
          $word.Visible = $false
          $word.DisplayAlerts = 0
          $doc = $word.Documents.Add()
          $ps = $doc.PageSetup
          $ps.PaperSize = 7
          $ps.TopMargin = $word.MillimetersToPoints(12)
          $ps.BottomMargin = $word.MillimetersToPoints(12)
          $ps.LeftMargin = $word.MillimetersToPoints(15)
          $ps.RightMargin = $word.MillimetersToPoints(12)

          $maxCols = 0
          foreach ($b in $blocks) {
            if ($b.type -eq 'table') {
              foreach ($r in @($b.rows)) { if (@($r).Count -gt $maxCols) { $maxCols = @($r).Count } }
            }
          }
          if ($maxCols -ge 5) { $ps.Orientation = 1 }

          $hasWritten = $false
          foreach ($b in $blocks) {
            if ($b.type -eq 'pagebreak') {
              if ($hasWritten) {
                $pbRng = $doc.Range($doc.Content.End - 1, $doc.Content.End - 1)
                $pbRng.InsertBreak(7)
              }
            } elseif ($b.type -eq 'p') {
              $hasWritten = $true
              $rng = $doc.Range($doc.Content.End - 1, $doc.Content.End - 1)
              $rng.Text = [string]$b.text
              $rng.Font.Name = 'Times New Roman'
              $rng.Font.Size = 13
              $rng.Font.Bold = if ($b.text -match '^(I|II|III|IV|V|A|B|C)\\.\\s' -or $b.text -eq $b.text.ToUpper()) { 1 } else { 0 }
              $rng.InsertParagraphAfter()
            } elseif ($b.type -eq 'table' -and @($b.rows).Count -gt 0) {
              $hasWritten = $true
              $rowsList = @($b.rows)
              $rCount = $rowsList.Count
              $cCount = 0
              foreach ($r in $rowsList) { if (@($r).Count -gt $cCount) { $cCount = @($r).Count } }
              if ($cCount -gt 0) {
                $tRng = $doc.Range($doc.Content.End - 1, $doc.Content.End - 1)
                $tblObj = $doc.Tables.Add($tRng, $rCount, $cCount)
                $tblObj.Borders.Enable = 1
                $tblObj.TopPadding = 3
                $tblObj.BottomPadding = 3
                $tblObj.LeftPadding = 4
                $tblObj.RightPadding = 4
                $tblObj.Range.Font.Name = 'Times New Roman'
                $tblObj.Range.Font.Size = 11

                try {
                  $tblObj.AllowAutoFit = $false
                  $usableMm = if ($ps.Orientation -eq 1) { 268.0 } else { 181.0 }
                  $weights = @()
                  $sumW = 0.0
                  for ($ci = 0; $ci -lt $cCount; $ci++) {
                    $maxLen = 3
                    for ($ri = 0; $ri -lt $rCount; $ri++) {
                      $rArr = @($rowsList[$ri])
                      if ($ci -lt $rArr.Count) {
                        $l = ([string]$rArr[$ci]).Trim().Length
                        if ($l -gt $maxLen) { $maxLen = $l }
                      }
                    }
                    $w = if ($maxLen -le 4) { 10.0 } elseif ($maxLen -le 10) { 15.0 } elseif ($maxLen -le 22) { 28.0 } elseif ($maxLen -le 45) { 48.0 } else { 85.0 }
                    $weights += $w
                    $sumW += $w
                  }
                  for ($ci = 0; $ci -lt $cCount; $ci++) {
                    $colMm = [Math]::Max(9.0, ($weights[$ci] / $sumW) * $usableMm)
                    $tblObj.Columns.Item($ci + 1).Width = $word.MillimetersToPoints($colMm)
                  }
                } catch {}

                for ($ri = 0; $ri -lt $rCount; $ri++) {
                  $rowArr = @($rowsList[$ri])
                  $nonEmptyCnt = 0
                  foreach ($x in $rowArr) { if (-not [string]::IsNullOrWhiteSpace([string]$x)) { $nonEmptyCnt++ } }
                  $isSubHeader = ($ri -gt 0 -and $nonEmptyCnt -le 2)
                  for ($ci = 0; $ci -lt $cCount; $ci++) {
                    $val = if ($ci -lt $rowArr.Count) { [string]$rowArr[$ci] } else { '' }
                    $cellObj = $tblObj.Cell($ri + 1, $ci + 1)
                    $cell = $cellObj.Range
                    $cell.Text = $val
                    $cellObj.VerticalAlignment = 1
                    if ($ri -eq 0) {
                      $cell.Font.Bold = 1
                      $cell.ParagraphFormat.Alignment = 1
                      $cellObj.Shading.BackgroundPatternColor = 15921906
                    } elseif ($isSubHeader) {
                      $cell.Font.Bold = 1
                      if ($ci -eq 0) { $cell.ParagraphFormat.Alignment = 1 }
                    } elseif ($val -match '^\\d{1,3}$' -or $val -eq 'nt' -or $val -eq '*' -or $ci -eq 0) {
                      $cell.ParagraphFormat.Alignment = 1
                    }
                  }
                }
                try { $tblObj.Rows.Item(1).HeadingFormat = -1 } catch {}
                $after = $doc.Range($doc.Content.End - 1, $doc.Content.End - 1)
                $after.InsertParagraphAfter()
              }
            }
          }
          $doc.SaveAs2($env:QLVB_OUT_DOCX, 16)
        } finally {
          if ($doc) { try { $doc.Close($false) } catch {} }
          if ($word) { try { $word.Quit() } catch {} }
        }
      `;
      await runWordPs(psBuild, { QLVB_JSON: tempJson, QLVB_OUT_DOCX: outPath });
      await shell.openPath(outPath);
      return { ok: true, outPath };
    }

    const ps = `
      $ErrorActionPreference = 'Stop'
      $word = $null; $doc = $null
      try {
        $word = New-Object -ComObject Word.Application
        $word.Visible = $false
        $word.DisplayAlerts = 0
        $doc = $word.Documents.Open($env:QLVB_SRC_PDF, $false, $true)
        $doc.SaveAs2($env:QLVB_OUT_DOCX, 16)
      } finally {
        if ($doc) { try { $doc.Close($false) } catch {} }
        if ($word) { try { $word.Quit() } catch {} }
      }
    `;
    await runWordPs(ps, { QLVB_SRC_PDF: srcPdf, QLVB_OUT_DOCX: outPath });
    await shell.openPath(outPath);
    return { ok: true, outPath };
  } catch (err) {
    return { ok: false, error: 'Lỗi chuyển PDF sang Word (.docx): ' + err.message };
  } finally {
    if (tempPdf) { try { fs.unlinkSync(tempPdf); } catch {} }
    if (tempJson) { try { fs.unlinkSync(tempJson); } catch {} }
  }
});

ipcMain.handle('ai-ocr-image', async (_e, opts) => {
  const { apiKey, imageBase64, mimeType = 'image/jpeg', prompt } = opts || {};
  const key = String(apiKey || '').trim();
  if (!key) return { ok: false, error: 'Chưa nhập Gemini API Key.' };
  if (!imageBase64) return { ok: false, error: 'Thiếu dữ liệu ảnh trang PDF.' };

  const bodyObj = {
    contents: [{
      parts: [
        { text: prompt || 'Trích xuất chính xác 100% văn bản Tiếng Việt và bảng biểu dạng Markdown | col1 | col2 |.' },
        { inline_data: { mime_type: mimeType, data: imageBase64 } }
      ]
    }],
    generationConfig: { temperature: 0.05 }
  };
  const bodyStr = JSON.stringify(bodyObj);

  const listActiveFlashModels = () => new Promise((resolve) => {
    const req = https.request({
      hostname: 'generativelanguage.googleapis.com',
      path: `/v1beta/models?key=${encodeURIComponent(key)}&pageSize=100`,
      method: 'GET',
      timeout: 15000
    }, (res) => {
      const chunks = [];
      res.on('data', c => { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); });
      res.on('end', () => {
        const data = Buffer.concat(chunks).toString('utf8');
        try {
          const json = JSON.parse(data || '{}');
          const list = Array.isArray(json.models) ? json.models : [];
          const flashModels = list
            .filter(m =>
              Array.isArray(m.supportedGenerationMethods) &&
              m.supportedGenerationMethods.includes('generateContent') &&
              /gemini-.*flash/i.test(m.name || '') &&
              !/(tts|audio|live|image|embedding|2\.0|2\.5|1\.5)/i.test(m.name || '')
            )
            .map(m => String(m.name).replace(/^models\//, ''))
            .sort((a, b) => b.localeCompare(a));
          resolve(flashModels);
        } catch { resolve([]); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve([]); });
    req.on('error', () => resolve([]));
    req.end();
  });

  const postGemini = (model) => new Promise((resolve) => {
    const req = https.request({
      hostname: 'generativelanguage.googleapis.com',
      path: `/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(bodyStr)
      },
      timeout: 45000
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
      res.on('end', () => {
        const data = Buffer.concat(chunks).toString('utf8');
        try {
          const json = JSON.parse(data || '{}');
          if (res.statusCode >= 200 && res.statusCode < 300 && !json.error) {
            const text = (json.candidates && json.candidates[0] && json.candidates[0].content && json.candidates[0].content.parts)
              ? json.candidates[0].content.parts.map(p => p.text || '').join('\n').trim()
              : '';
            resolve({ ok: true, text, model });
          } else {
            const msg = (json.error && json.error.message) || `HTTP ${res.statusCode}`;
            resolve({ ok: false, status: res.statusCode, error: msg });
          }
        } catch (err) {
          resolve({ ok: false, status: res.statusCode, error: 'Phản hồi API không hợp lệ.' });
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'Quá thời gian chờ phản hồi từ Gemini (45s).' }); });
    req.on('error', (err) => resolve({ ok: false, error: 'Lỗi kết nối mạng tới Gemini: ' + err.message }));
    req.write(bodyStr);
    req.end();
  });

  const discovered = await listActiveFlashModels();
  const preferred = ['gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-3-flash-preview'];
  const models = [...new Set([...preferred, ...discovered])];

  let lastErr = 'Không gọi được Gemini API.';
  for (const m of models) {
    const r = await postGemini(m);
    if (r.ok) return r;
    lastErr = r.error || lastErr;
    if (r.status === 401 || r.status === 403 || /API_KEY_INVALID|API key not valid/i.test(lastErr)) {
      return { ok: false, error: 'API Key không hợp lệ hoặc chưa bật quyền Gemini (' + lastErr + ')' };
    }
  }
  return { ok: false, error: lastErr };
});
