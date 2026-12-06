// Safe atomic store for tri-agent-bridge's standalone `bridge-settings.json`
// (lives alongside `projects.json`, e.g. ~/.config/GptClaudeBridge/bridge-settings.json).
// Manages `auto_start_cards` independently from legacy Local Card Bridge Desktop (`LocalCardBridge/config.json`)
// without polluting KeeVeeG v2 `projects.json` or migrating `allow_all_git`.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRegularConfigFile } from './policy-core.mjs';

const MAX_BRIDGE_SETTINGS_BYTES = 64 * 1024;

function defaultLegacyCardConfigPath() {
  if (process.platform !== 'win32') return null;
  const home = os.userInfo().homedir;
  return path.join(home, 'AppData', 'Local', 'LocalCardBridge', 'config.json');
}

function writeFileExclusiveSynced(filePath, contentBuffer) {
  const fd = fs.openSync(filePath, 'wx', 0o600);
  try {
    let offset = 0;
    while (offset < contentBuffer.length) {
      const written = fs.writeSync(fd, contentBuffer, offset, contentBuffer.length - offset, offset);
      if (!(written > 0)) throw new Error('Failed to write complete bridge-settings bytes');
      offset += written;
    }
    fs.fsyncSync(fd);
    const stat = fs.fstatSync(fd, { bigint: true });
    if (stat.size !== BigInt(contentBuffer.length) || stat.nlink !== 1n) {
      throw new Error('Written temporary bridge-settings file failed integrity check');
    }
  } finally {
    fs.closeSync(fd);
  }
}

export class BridgeSettingsStore {
  constructor(policyFile, { legacyConfigFile = undefined } = {}) {
    if (typeof policyFile !== 'string' || !path.isAbsolute(policyFile)) {
      throw new Error('Policy file path must be an absolute path');
    }
    this.policyDir = path.dirname(path.resolve(policyFile));
    this.settingsFile = path.join(this.policyDir, 'bridge-settings.json');
    this.legacyConfigFile =
      legacyConfigFile === undefined ? defaultLegacyCardConfigPath() : legacyConfigFile ? path.resolve(legacyConfigFile) : null;
  }

  _readLegacy() {
    if (!this.legacyConfigFile) {
      return { file: null, exists: false, auto_start_cards: null };
    }
    try {
      const raw = readRegularConfigFile(this.legacyConfigFile, {
        maxBytes: MAX_BRIDGE_SETTINGS_BYTES,
        missing: true,
        label: 'Legacy LocalCardBridge config',
      });
      if (raw === null) return { file: this.legacyConfigFile, exists: false, auto_start_cards: null };
      const parsed = JSON.parse(raw);
      return {
        file: this.legacyConfigFile,
        exists: true,
        auto_start_cards: parsed?.auto_start_cards === true,
      };
    } catch {
      return { file: this.legacyConfigFile, exists: false, auto_start_cards: null };
    }
  }

  read() {
    const legacy = this._readLegacy();
    const raw = readRegularConfigFile(this.settingsFile, {
      maxBytes: MAX_BRIDGE_SETTINGS_BYTES,
      missing: true,
      label: 'Bridge settings',
    });

    if (raw === null) {
      const source = legacy.exists ? 'legacy-local-card-bridge' : 'none';
      return {
        file: this.settingsFile,
        exists: false,
        source,
        auto_start_cards: legacy.exists ? legacy.auto_start_cards === true : false,
        updated_at: null,
        legacy,
      };
    }

    const parsed = JSON.parse(raw);
    return {
      file: this.settingsFile,
      exists: true,
      source: 'bridge-settings',
      auto_start_cards: parsed?.auto_start_cards === true,
      updated_at: typeof parsed?.updated_at === 'string' ? parsed.updated_at : null,
      legacy,
    };
  }

  write({ auto_start_cards }) {
    if (typeof auto_start_cards !== 'boolean') {
      throw Object.assign(new Error('auto_start_cards must be a boolean'), { statusCode: 400 });
    }

    fs.mkdirSync(this.policyDir, { recursive: true });
    const dirStat = fs.lstatSync(this.policyDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw new Error('Settings parent directory is not a regular directory');
    }

    try {
      const stat = fs.lstatSync(this.settingsFile, { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) {
        throw new Error('Refusing to overwrite symlink, hardlinked, or non-regular bridge-settings.json');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    const payload = {
      version: 1,
      auto_start_cards,
      updated_at: new Date().toISOString(),
    };
    const bytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    const tmpPath = path.join(this.policyDir, `.bridge-settings.${process.pid}.${crypto.randomUUID()}.tmp`);
    let committed = false;
    try {
      writeFileExclusiveSynced(tmpPath, bytes);
      fs.renameSync(tmpPath, this.settingsFile);
      committed = true;
    } finally {
      if (!committed) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
      }
    }

    return this.read();
  }
}
