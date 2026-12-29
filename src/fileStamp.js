"use strict";

// Build tools often publish by rename and may preserve mtime and length.
function fileStamp(stat) {
    return [stat.dev, stat.ino, stat.ctimeMs, stat.mtimeMs, stat.size].join(":");
}

module.exports = { fileStamp };
