'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');

// Pure location selection. This module never migrates a profile, creates a
// directory or falls back to the real user's profile in an isolated process.
function physicalLocation(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) {
    throw Object.assign(new Error('Office component storage requires an absolute path.'), { code: 'OFFICE_RUNTIME_STORAGE' });
  }
  const location = path.resolve(value);
  let existing = location;
  while (true) {
    try {
      const info = fs.lstatSync(existing);
      if (!info.isDirectory() || info.isSymbolicLink() || fs.realpathSync(existing) !== existing) {
        throw Object.assign(new Error('Office component storage must use physical directories.'), { code: 'OFFICE_RUNTIME_STORAGE' });
      }
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(existing);
      if (parent === existing) throw error;
      existing = parent;
    }
  }
  // APFS is commonly case-insensitive. The native realpath returns the stored
  // spelling; hashing the caller's spelling would split one profile into two
  // component stores. Preserve the missing suffix after a verified ancestor.
  return path.join(fs.realpathSync.native(existing), path.relative(existing, location));
}

function componentRootForProfile(profile) {
  const selected = physicalLocation(profile);
  const key = createHash('sha256').update(selected).digest('hex').slice(0, 32);
  // A sibling survives App replacement and does not enter profile archives.
  return path.join(path.dirname(selected), '.openbot-components', key, 'office');
}

function defaultProfile(env = process.env, home = os.homedir()) {
  const selected = env.OPENBOT_USERDATA || env.GROKBOT_USERDATA;
  return selected ? physicalLocation(path.resolve(selected)) : physicalLocation(path.join(home, 'Library', 'Application Support', 'openbot'));
}

function explicitOrDefaultRoot(env = process.env) {
  return env.OPENBOT_OFFICE_RUNTIME_HOME ? physicalLocation(env.OPENBOT_OFFICE_RUNTIME_HOME) : componentRootForProfile(defaultProfile(env));
}

module.exports = { physicalLocation, componentRootForProfile, defaultProfile, explicitOrDefaultRoot };
