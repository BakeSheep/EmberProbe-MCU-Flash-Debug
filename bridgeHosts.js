"use strict";

// Statically linked host integrations only. Never load discovery code from workspace settings or registry files.
module.exports = [require("./clion/host/registry-dirs")];
