'use strict';

const fs = require('node:fs');

/**
 * Writes a file through a temporary neighbour and a rename: a crash or a full
 * disk in the middle leaves the previous version intact, not half of the new one.
 */
function writeFileAtomic(file, text) {
  const temporary = `${file}.tmp`;
  try {
    fs.writeFileSync(temporary, text, 'utf8');
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

module.exports = { writeFileAtomic };
