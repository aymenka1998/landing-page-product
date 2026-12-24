const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function uniqueTempPath(filePath) {
  return `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
}

function writeBufferAtomic(filePath, buffer) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = uniqueTempPath(filePath);
  try {
    fs.writeFileSync(tempPath, buffer, { flag: 'wx' });
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {}
    throw err;
  }
}

function writeJsonAtomic(filePath, data, { backupPath = null, pretty = true } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const serialized = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);

  if (backupPath && fs.existsSync(filePath)) {
    try {
      const currentRaw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(currentRaw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        writeBufferAtomic(backupPath, Buffer.from(currentRaw, 'utf8'));
      }
    } catch {
      // Do not overwrite a valid backup with a corrupted primary file.
    }
  }

  writeBufferAtomic(filePath, Buffer.from(serialized, 'utf8'));
}

function readJsonWithFallback(filePath, { backupPath = null, logger = console } = {}) {
  let primaryError = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { data: parsed, recoveredFromBackup: false, warning: null };
    }
    primaryError = new Error('Primary JSON root is not an object.');
  } catch (err) {
    primaryError = err;
  }

  if (backupPath && fs.existsSync(backupPath)) {
    try {
      const backupParsed = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
      if (backupParsed && typeof backupParsed === 'object' && !Array.isArray(backupParsed)) {
        logger.warn('[atomic-fs] Primary config unreadable/corrupt; fell back to backup.');
        return {
          data: backupParsed,
          recoveredFromBackup: true,
          warning: 'تمت قراءة النسخة الاحتياطية لأن ملف الإعدادات الأساسي تالف أو مفقود. احفظ أو استعد النسخة لإصلاحه.',
        };
      }
    } catch {}
  }

  throw primaryError || new Error('Unable to read JSON file.');
}

function rollbackFromBackup(filePath, backupPath) {
  if (!backupPath || !fs.existsSync(backupPath)) {
    const err = new Error('لا توجد نسخة احتياطية متاحة للاستعادة.');
    err.code = 'NO_BACKUP';
    throw err;
  }
  const raw = fs.readFileSync(backupPath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const err = new Error('النسخة الاحتياطية تالفة ولا يمكن استعادتها.');
    err.code = 'CORRUPT_BACKUP';
    throw err;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('النسخة الاحتياطية غير صالحة.');
    err.code = 'CORRUPT_BACKUP';
    throw err;
  }
  writeBufferAtomic(filePath, Buffer.from(JSON.stringify(parsed, null, 2), 'utf8'));
  return parsed;
}

function cleanupStaleTempFiles(dirPath, { maxAgeMs = 0 } = {}) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  const removed = [];
  const now = Date.now();
  for (const name of fs.readdirSync(dirPath)) {
    if (!name.endsWith('.tmp')) continue;
    const full = path.join(dirPath, name);
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile()) continue;
      if (maxAgeMs > 0 && now - stat.mtimeMs < maxAgeMs) continue;
      fs.unlinkSync(full);
      removed.push(name);
    } catch {}
  }
  return removed;
}

module.exports = {
  cleanupStaleTempFiles,
  readJsonWithFallback,
  rollbackFromBackup,
  uniqueTempPath,
  writeBufferAtomic,
  writeJsonAtomic,
};
