const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ElectronBridge', {
  isElectron: true,
  getAppInfo: () => ipcRenderer.invoke('get-app-info'),
  selectFolder: () => ipcRenderer.invoke('select-folder'),
  scanFolder: (rootPath, indexFileName) => ipcRenderer.invoke('scan-folder', rootPath, indexFileName),
  readFileBuffer: (fullPath) => ipcRenderer.invoke('read-file-buffer', fullPath),
  writeFileBuffer: (rootPath, relParts, fileName, uint8Array) => ipcRenderer.invoke('write-file-buffer', rootPath, relParts, fileName, uint8Array),
  deleteFile: (fullPath) => ipcRenderer.invoke('delete-file', fullPath),
  moveFile: (oldPath, rootPath, newRelParts, fileName) => ipcRenderer.invoke('move-file', oldPath, rootPath, newRelParts, fileName),
  readIndex: (rootPath, indexFileName) => ipcRenderer.invoke('read-index', rootPath, indexFileName),
  writeIndex: (rootPath, indexFileName, jsonStr) => ipcRenderer.invoke('write-index', rootPath, indexFileName, jsonStr),
  openOriginalPath: (fullPath) => ipcRenderer.invoke('open-original-path', fullPath),
  showItemInFolder: (fullPath) => ipcRenderer.invoke('show-item-in-folder', fullPath),
  convertDocForPreview: (fullPath) => ipcRenderer.invoke('convert-doc-for-preview', fullPath),
  convertPptForPreview: (fullPath) => ipcRenderer.invoke('convert-ppt-for-preview', fullPath),
  wordToPptx: (opts) => ipcRenderer.invoke('word-to-pptx', opts),
  batchReplaceWord: (opts) => ipcRenderer.invoke('batch-replace-word', opts),
  onWordReplaceProgress: (cb) => ipcRenderer.on('word-replace-progress', (_e, data) => cb(data)),
  mergeToPdf: (opts) => ipcRenderer.invoke('merge-to-pdf', opts),
  pickExternalFiles: (opts) => ipcRenderer.invoke('pick-external-files', opts),
  pdfToDocx: (opts) => ipcRenderer.invoke('pdf-to-docx', opts),
  aiOcrImage: (opts) => ipcRenderer.invoke('ai-ocr-image', opts),
  watchFolder: (rootPath) => ipcRenderer.invoke('watch-folder', rootPath),
  onFolderChanged: (cb) => ipcRenderer.on('folder-changed', (_e, data) => cb(data)),
  // GitHub OTA
  getOtaConfig: () => ipcRenderer.invoke('get-ota-config'),
  saveOtaConfig: (cfg) => ipcRenderer.invoke('save-ota-config', cfg),
  checkOtaUpdate: (repoOrUrl) => ipcRenderer.invoke('check-ota-update', repoOrUrl),
  applyOtaUpdate: (zipUrl, newVersion) => ipcRenderer.invoke('apply-ota-update', zipUrl, newVersion),
  onOtaProgress: (cb) => ipcRenderer.on('ota-progress', (_e, info) => cb(info)),
  // Bản quyền theo máy (khớp delicate-blini-4949e6.netlify.app)
  getLicenseStatus: () => ipcRenderer.invoke('get-license-status'),
  activateLicense: (key) => ipcRenderer.invoke('activate-license', key),
  // 4 tính năng NĐ 30 & Word COM
  formatNd30Word: (fullPath, overwrite) => ipcRenderer.invoke('format-nd30-word', fullPath, overwrite),
  createNd30Template: (opts) => ipcRenderer.invoke('create-nd30-template', opts),
  batchConvertDocToDocx: (items) => ipcRenderer.invoke('batch-convert-doc-to-docx', items),
  onDoc2DocxProgress: (cb) => ipcRenderer.on('doc2docx-progress', (_e, data) => cb(data)),
  invalidatePreviewCache: (fullPath) => ipcRenderer.invoke('invalidate-preview-cache', fullPath)
});
