"use strict";
const fs = require("fs");

// Simulate a build publishing by rename with a reproducible timestamp.
function publishFile(file, bytes) {
    fs.writeFileSync(file + ".new", bytes);
    fs.utimesSync(file + ".new", 1700000000, 1700000000);
    fs.renameSync(file + ".new", file);
}

module.exports = { publishFile };
