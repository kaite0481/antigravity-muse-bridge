import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PROJECT_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_GITHUB_REPO = 'kaite0481/antigravity-muse-bridge';
export const INSTALLER_ASSET_NAME = 'antigravity-muse-bridge-installer.exe';
export const CHECKSUMS_ASSET_NAME = 'SHA256SUMS.txt';
export const DEFAULT_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

/**
 * Read current installed application version from package.json.
 */
export function readCurrentAppVersion(projectRoot = DEFAULT_PROJECT_ROOT) {
  try {
    const pkgPath = path.join(projectRoot, 'package.json');
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // fallback below
  }
  return '0.0.0';
}

/**
 * Parse a SemVer string like "v3.3.2" or "3.3.2-rc.1".
 */
export function parseSemver(raw) {
  const s = String(raw || '').trim().replace(/^[vV]/, '');
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] || '',
    normalized: `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}${m[4] ? `-${m[4]}` : ''}`,
  };
}

/**
 * Compare two SemVer strings. Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    const sa = String(a || '').trim().replace(/^[vV]/, '');
    const sb = String(b || '').trim().replace(/^[vV]/, '');
    return sa === sb ? 0 : sa > sb ? 1 : -1;
  }
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.prerelease === pb.prerelease) return 0;
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  return pa.prerelease > pb.prerelease ? 1 : -1;
}

/**
 * Parse SHA256SUMS.txt into a map of filename -> lowercase 64-hex sha256.
 */
export function parseSha256Sums(text) {
  const map = new Map();
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = trimmed.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m) {
      map.set(m[2].trim(), m[1].toLowerCase());
    }
  }
  return map;
}

/**
 * Extract lowercase 64-hex SHA-256 from GitHub asset digest ("sha256:...").
 */
export function parseAssetDigest(digest) {
  const m = String(digest || '').trim().match(/^sha256:([0-9a-fA-F]{64})$/i);
  return m ? m[1].toLowerCase() : null;
}

/**
 * Strictly allow only official GitHub HTTPS URLs for release metadata and binaries.
 */
export function isAllowedDownloadUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return ALLOWED_DOWNLOAD_HOSTS.has(host) || host.endsWith('.githubusercontent.com');
  } catch {
    return false;
  }
}

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, ...options }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

async function fetchTextViaPowerShell(url, timeoutMs = 15000) {
  const timeoutSec = Math.max(5, Math.ceil(timeoutMs / 1000));
  const script = [
    '$ErrorActionPreference = "Stop"',
    '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12',
    '$headers = @{ "Accept" = "application/vnd.github+json"; "User-Agent" = "antigravity-muse-bridge-updater" }',
    `$resp = Invoke-WebRequest -UseBasicParsing -Uri $env:AGY_UPD_URL -Headers $headers -TimeoutSec ${timeoutSec}`,
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Write-Output $resp.Content',
  ].join('; ');
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
    {
      timeout: timeoutMs + 5000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, AGY_UPD_URL: url },
    }
  );
  return stdout;
}

async function downloadFileViaPowerShell(url, destPath, timeoutMs = 120000) {
  const timeoutSec = Math.max(15, Math.ceil(timeoutMs / 1000));
  const script = [
    '$ErrorActionPreference = "Stop"',
    '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12',
    '$headers = @{ "User-Agent" = "antigravity-muse-bridge-updater" }',
    `Invoke-WebRequest -UseBasicParsing -Uri $env:AGY_UPD_URL -OutFile $env:AGY_UPD_DEST -Headers $headers -TimeoutSec ${timeoutSec}`,
  ].join('; ');
  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
    {
      timeout: timeoutMs + 10000,
      env: { ...process.env, AGY_UPD_URL: url, AGY_UPD_DEST: destPath },
    }
  );
}

async function defaultFetchJson(url, { userAgent, timeoutMs = 12000 } = {}) {
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': userAgent || 'antigravity-muse-bridge-updater',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`GitHub API HTTP ${res.status}`);
    }
    return await res.json();
  } catch (err) {
    if (process.platform !== 'win32') throw err;
    // Windows fallback: .NET WebRequest inherits Windows System Proxy / PAC automatically
    const raw = await fetchTextViaPowerShell(url, timeoutMs);
    return JSON.parse(raw);
  }
}

async function defaultFetchText(url, { userAgent, timeoutMs = 15000 } = {}) {
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': userAgent || 'antigravity-muse-bridge-updater',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.text();
  } catch (err) {
    if (process.platform !== 'win32') throw err;
    return await fetchTextViaPowerShell(url, timeoutMs);
  }
}

async function defaultDownloadFile(url, destPath, { userAgent, timeoutMs = 120000, onProgress } = {}) {
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': userAgent || 'antigravity-muse-bridge-updater',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok || !res.body) {
      throw new Error(`Download HTTP ${res.status}`);
    }
    if (res.url && !isAllowedDownloadUrl(res.url)) {
      throw new Error(`Blocked redirect to untrusted host: ${res.url}`);
    }
    const total = Number(res.headers.get('content-length') || 0);
    let received = 0;
    const chunks = [];
    for await (const chunk of res.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buf);
      received += buf.length;
      if (typeof onProgress === 'function' && total > 0) {
        onProgress(Math.min(1, received / total), received, total);
      }
    }
    fs.writeFileSync(destPath, Buffer.concat(chunks));
  } catch (err) {
    if (process.platform !== 'win32') throw err;
    await downloadFileViaPowerShell(url, destPath, timeoutMs);
    if (typeof onProgress === 'function') {
      const sz = fs.existsSync(destPath) ? fs.statSync(destPath).size : 0;
      onProgress(1, sz, sz);
    }
  }
}

function escapeVbsString(value) {
  return String(value || '').replace(/"/g, '""');
}

function defaultLaunchInstaller({ installerPath, installDir, logFile, restartAntigravity }) {
  if (process.platform !== 'win32') {
    throw new Error('In-place .exe upgrade is only supported on Windows.');
  }
  const workDir = path.dirname(installerPath);
  const runnerScript = path.join(workDir, 'run-upgrade.vbs');
  const q = (s) => `"""" & "${escapeVbsString(s)}" & """"`;
  const cmdExpr = [
    q(installerPath),
    '" --install --install-dir "',
    q(installDir),
    '" --no-browser --quiet --log-file "',
    q(logFile),
    restartAntigravity ? '" --restart-antigravity"' : '""',
  ].join(' & ');

  const vbsLines = [
    'Option Explicit',
    'WScript.Sleep 1200',
    'Dim sh, fso, cmd, rc',
    'Set sh = CreateObject("WScript.Shell")',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    `cmd = ${cmdExpr}`,
    'rc = sh.Run(cmd, 0, True)',
    'WScript.Sleep 800',
    'On Error Resume Next',
    `If fso.FileExists("${escapeVbsString(installerPath)}") Then fso.DeleteFile "${escapeVbsString(installerPath)}", True`,
    'WScript.Quit rc',
  ];
  // UTF-16 LE with BOM so wscript.exe natively handles any Unicode / Chinese path
  const vbsBuf = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from(vbsLines.join('\r\n') + '\r\n', 'utf16le'),
  ]);
  fs.writeFileSync(runnerScript, vbsBuf);

  const wscriptExe = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'wscript.exe'
  );
  const child = spawn(wscriptExe, ['//B', '//Nologo', runnerScript], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  return { pid: child.pid || null, runnerScript, logFile };
}

/**
 * Resolve target install directory safely: never overwrite a developer `.git` clone.
 */
export function resolveUpgradeInstallDir(projectRoot = DEFAULT_PROJECT_ROOT) {
  const resolved = path.resolve(projectRoot);
  if (fs.existsSync(path.join(resolved, '.git'))) {
    return path.join(os.homedir(), 'AntigravityMuseBridge');
  }
  return resolved;
}

export class BridgeUpdater {
  constructor({
    repo = DEFAULT_GITHUB_REPO,
    projectRoot = DEFAULT_PROJECT_ROOT,
    currentVersion,
    logsDir,
    logger,
    onChange,
    fetchJson = defaultFetchJson,
    fetchText = defaultFetchText,
    downloadFile = defaultDownloadFile,
    launchInstaller = defaultLaunchInstaller,
    verifyPeHeader = true,
    minInstallerBytes = 100 * 1024,
    cacheTtlMs = DEFAULT_CHECK_INTERVAL_MS,
  } = {}) {
    this.repo = repo;
    this.projectRoot = path.resolve(projectRoot);
    this.currentVersion = currentVersion || readCurrentAppVersion(this.projectRoot);
    this.logsDir = logsDir || path.join(os.homedir(), '.antigravity-muse-bridge', 'logs');
    this.logger = logger || null;
    this.onChange = typeof onChange === 'function' ? onChange : null;
    this.fetchJson = fetchJson;
    this.fetchText = fetchText;
    this.downloadFile = downloadFile;
    this.launchInstaller = launchInstaller;
    this.verifyPeHeader = verifyPeHeader;
    this.minInstallerBytes = minInstallerBytes;
    this.cacheTtlMs = cacheTtlMs;

    this._checkInFlight = null;
    this._checkedAtMs = 0;

    this.state = {
      status: 'idle', // idle | checking | up_to_date | available | downloading | verifying | installing | error
      currentVersion: this.currentVersion,
      latestVersion: null,
      hasUpdate: false,
      releaseTag: null,
      releaseName: null,
      releaseUrl: `https://github.com/${this.repo}/releases`,
      releaseNotes: '',
      publishedAt: null,
      installerAsset: null,
      checksumAsset: null,
      checkedAt: null,
      progress: 0,
      message: '',
      error: null,
      targetInstallDir: resolveUpgradeInstallDir(this.projectRoot),
      upgradeLogFile: null,
    };
  }

  getState() {
    return {
      ...this.state,
      installerAsset: this.state.installerAsset ? { ...this.state.installerAsset } : null,
      checksumAsset: this.state.checksumAsset ? { ...this.state.checksumAsset } : null,
    };
  }

  _emitChange() {
    if (this.onChange) {
      try {
        this.onChange(this.getState());
      } catch {
        // non-fatal
      }
    }
  }

  async checkForUpdates({ force = false } = {}) {
    if (
      this.state.status === 'downloading' ||
      this.state.status === 'verifying' ||
      this.state.status === 'installing'
    ) {
      return this.getState();
    }

    const now = Date.now();
    if (!force && this._checkedAtMs > 0 && now - this._checkedAtMs < this.cacheTtlMs) {
      return this.getState();
    }
    if (this._checkInFlight) {
      return this._checkInFlight;
    }

    this.state.status = 'checking';
    this.state.error = null;
    this.state.message = '正在检查 GitHub 最新版本…';
    this._emitChange();

    const apiUrl = `https://api.github.com/repos/${this.repo}/releases/latest`;
    this._checkInFlight = (async () => {
      try {
        const release = await this.fetchJson(apiUrl, {
          userAgent: `antigravity-muse-bridge/${this.currentVersion}`,
          timeoutMs: 12000,
        });

        const tagName = String(release?.tag_name || '').trim();
        if (!tagName) {
          throw new Error('GitHub Release 响应缺少 tag_name');
        }
        const parsedLatest = parseSemver(tagName);
        const latestVersion = parsedLatest ? parsedLatest.normalized : tagName.replace(/^[vV]/, '');
        const hasUpdate = compareSemver(latestVersion, this.currentVersion) > 0;

        const assets = Array.isArray(release?.assets) ? release.assets : [];
        const rawInstaller = assets.find(
          (a) => String(a?.name || '').toLowerCase() === INSTALLER_ASSET_NAME.toLowerCase()
        );
        const rawChecksum = assets.find(
          (a) => String(a?.name || '').toLowerCase() === CHECKSUMS_ASSET_NAME.toLowerCase()
        );

        const installerAsset =
          rawInstaller && isAllowedDownloadUrl(rawInstaller.browser_download_url)
            ? {
                name: String(rawInstaller.name),
                url: String(rawInstaller.browser_download_url),
                size: Number(rawInstaller.size || 0),
                sha256: parseAssetDigest(rawInstaller.digest),
              }
            : null;

        const checksumAsset =
          rawChecksum && isAllowedDownloadUrl(rawChecksum.browser_download_url)
            ? {
                name: String(rawChecksum.name),
                url: String(rawChecksum.browser_download_url),
              }
            : null;

        const rawNotes = String(release?.body || '').trim();
        const releaseNotes = rawNotes.length > 2400 ? `${rawNotes.slice(0, 2400)}\n…` : rawNotes;

        this._checkedAtMs = Date.now();
        this.state = {
          ...this.state,
          status: hasUpdate ? 'available' : 'up_to_date',
          currentVersion: this.currentVersion,
          latestVersion,
          hasUpdate,
          releaseTag: tagName,
          releaseName: String(release?.name || tagName),
          releaseUrl: isAllowedDownloadUrl(release?.html_url)
            ? String(release.html_url)
            : `https://github.com/${this.repo}/releases/tag/${encodeURIComponent(tagName)}`,
          releaseNotes,
          publishedAt: release?.published_at || null,
          installerAsset,
          checksumAsset,
          checkedAt: new Date().toISOString(),
          progress: 0,
          message: hasUpdate
            ? `发现新版本 v${latestVersion}（当前 v${this.currentVersion}）`
            : `当前已是最新版本 v${this.currentVersion}`,
          error: null,
        };
        this.logger?.info('updater', this.state.message, {
          currentVersion: this.currentVersion,
          latestVersion,
          hasUpdate,
          hasInstaller: Boolean(installerAsset),
        });
      } catch (err) {
        this.state = {
          ...this.state,
          status: 'error',
          checkedAt: new Date().toISOString(),
          error: err.message || '检查更新失败',
          message: `检查更新失败：${err.message || '网络不可达'}`,
        };
        this.logger?.warn('updater', `Update check failed: ${err.message}`);
      } finally {
        this._checkInFlight = null;
        this._emitChange();
      }
      return this.getState();
    })();

    return this._checkInFlight;
  }

  async applyUpdate({ restartAntigravity = true, force = false } = {}) {
    if (
      this.state.status === 'downloading' ||
      this.state.status === 'verifying' ||
      this.state.status === 'installing'
    ) {
      return {
        ok: false,
        error: '升级任务正在进行中，请稍候…',
        update: this.getState(),
      };
    }

    if (!this.state.latestVersion || !this.state.installerAsset) {
      await this.checkForUpdates({ force: true });
    }

    if (!force && !this.state.hasUpdate) {
      return {
        ok: true,
        alreadyUpToDate: true,
        message: `当前已是最新版本 v${this.currentVersion}，无需升级。`,
        update: this.getState(),
      };
    }

    const asset = this.state.installerAsset;
    if (!asset || !isAllowedDownloadUrl(asset.url)) {
      const msg = '该版本未提供受信任的 Windows 安装程序资产，请前往 GitHub Releases 手动下载。';
      this.state.status = 'error';
      this.state.error = msg;
      this.state.message = msg;
      this._emitChange();
      return { ok: false, error: msg, update: this.getState() };
    }

    const targetVer = this.state.latestVersion || 'latest';
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `agy-muse-upd-${targetVer}-`));
    const installerPath = path.join(tempDir, INSTALLER_ASSET_NAME);

    try {
      this.state.status = 'downloading';
      this.state.progress = 8;
      this.state.error = null;
      this.state.message = `正在下载 v${targetVer} 安装包…`;
      this._emitChange();

      // Fetch SHA256SUMS.txt if present for independent checksum verification
      let sumsExpectedSha = null;
      if (this.state.checksumAsset && isAllowedDownloadUrl(this.state.checksumAsset.url)) {
        try {
          const sumsText = await this.fetchText(this.state.checksumAsset.url, {
            userAgent: `antigravity-muse-bridge/${this.currentVersion}`,
            timeoutMs: 15000,
          });
          const sumsMap = parseSha256Sums(sumsText);
          sumsExpectedSha = sumsMap.get(INSTALLER_ASSET_NAME) || null;
        } catch (sumErr) {
          this.logger?.warn('updater', `Failed to fetch SHA256SUMS.txt: ${sumErr.message}`);
        }
      }

      const apiExpectedSha = asset.sha256 || null;
      if (apiExpectedSha && sumsExpectedSha && apiExpectedSha !== sumsExpectedSha) {
        throw new Error('安全校验失败：GitHub Release 摘要与 SHA256SUMS.txt 不一致，已中止升级！');
      }
      const expectedSha256 = apiExpectedSha || sumsExpectedSha;
      if (!expectedSha256) {
        throw new Error('安全校验失败：未获取到该版本的 SHA-256 校验值，拒绝执行未经校验的安装包。');
      }

      let lastBroadcastPct = 8;
      await this.downloadFile(asset.url, installerPath, {
        userAgent: `antigravity-muse-bridge/${this.currentVersion}`,
        timeoutMs: 120000,
        onProgress: (ratio) => {
          const pct = Math.max(10, Math.min(72, Math.round(10 + ratio * 62)));
          if (pct - lastBroadcastPct >= 8 || pct >= 72) {
            lastBroadcastPct = pct;
            this.state.progress = pct;
            this.state.message = `正在下载 v${targetVer} 安装包 (${pct}%)…`;
            this._emitChange();
          }
        },
      });

      this.state.status = 'verifying';
      this.state.progress = 80;
      this.state.message = '正在执行 SHA-256 完整性校验…';
      this._emitChange();

      if (!fs.existsSync(installerPath)) {
        throw new Error('下载完成但未找到安装包文件');
      }
      const fileBuf = fs.readFileSync(installerPath);
      if (fileBuf.length < this.minInstallerBytes) {
        throw new Error(`安装包体积异常过小 (${fileBuf.length} bytes)，已中止执行`);
      }
      if (this.verifyPeHeader && (fileBuf[0] !== 0x4d || fileBuf[1] !== 0x5a)) {
        throw new Error('安装包文件头不是有效的 Windows 可执行文件 (MZ)，已中止执行');
      }

      const actualSha256 = crypto.createHash('sha256').update(fileBuf).digest('hex').toLowerCase();
      if (actualSha256 !== expectedSha256) {
        throw new Error(
          `SHA-256 完整性校验不匹配！预期 ${expectedSha256.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…`
        );
      }

      const installDir = resolveUpgradeInstallDir(this.projectRoot);
      fs.mkdirSync(this.logsDir, { recursive: true });
      const logFile = path.join(this.logsDir, `upgrade-v${targetVer}.log`);

      this.state.status = 'installing';
      this.state.progress = 92;
      this.state.targetInstallDir = installDir;
      this.state.upgradeLogFile = logFile;
      this.state.message = restartAntigravity
        ? `校验通过！正在安装 v${targetVer}，完成后将自动重启守护进程与 Antigravity 桌面端…`
        : `校验通过！正在后台安装 v${targetVer} 并重启守护进程…`;
      this._emitChange();

      this.logger?.info('updater', `SHA-256 verified (${actualSha256.slice(0, 12)}); launching detached installer`, {
        targetVersion: targetVer,
        installDir,
        restartAntigravity: Boolean(restartAntigravity),
        logFile,
      });

      this.launchInstaller({
        installerPath,
        installDir,
        logFile,
        restartAntigravity: Boolean(restartAntigravity),
      });

      return {
        ok: true,
        started: true,
        targetVersion: targetVer,
        sha256: actualSha256,
        installDir,
        logFile,
        restartAntigravity: Boolean(restartAntigravity),
        message: this.state.message,
        update: this.getState(),
      };
    } catch (err) {
      try {
        if (fs.existsSync(installerPath)) fs.unlinkSync(installerPath);
      } catch {
        // ignore cleanup failure
      }
      this.state.status = 'error';
      this.state.progress = 0;
      this.state.error = err.message || '升级失败';
      this.state.message = `升级失败：${this.state.error}`;
      this.logger?.error('updater', `Upgrade failed: ${this.state.error}`);
      this._emitChange();
      return {
        ok: false,
        error: this.state.error,
        update: this.getState(),
      };
    }
  }
}
