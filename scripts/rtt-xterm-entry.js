"use strict";

const { Terminal } = require("@xterm/xterm");
const { FitAddon } = require("@xterm/addon-fit");
const { SearchAddon } = require("@xterm/addon-search");
const { WebglAddon } = require("@xterm/addon-webgl");
const { WebLinksAddon } = require("@xterm/addon-web-links");

globalThis.EmberProbeXterm = Object.freeze({
    Terminal,
    FitAddon,
    SearchAddon,
    WebglAddon,
    WebLinksAddon
});
