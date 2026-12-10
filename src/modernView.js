"use strict";
const { STRINGS, t, normalizeLang, jsonForScript } = require("./i18n");
const { loadWebviewAsset } = require("./webviewTemplate");
const sidebarCss =
    loadWebviewAsset("", "notice.css") +
    loadWebviewAsset("", "rangeInput.css") +
    loadWebviewAsset("sidebar", "app.css");
const sidebarRenderer = loadWebviewAsset("sidebar", "renderer.js");
function esc(v) {
    return String(v == null ? "" : v).replace(
        /[&<>"']/g,
        (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
    );
}
const icon = {
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
    refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>'
};
// Official VS Code Codicons (microsoft/vscode-codicons, MIT), 16x16 filled paths.
const codicons = {
    wand: '<path d="M13.5 1C13.7761 1 14 1.22386 14 1.5V2H14.5C14.7761 2 15 2.22386 15 2.5C15 2.77614 14.7761 3 14.5 3H14V3.5C14 3.77614 13.7761 4 13.5 4C13.2239 4 13 3.77614 13 3.5V3H12.5C12.2239 3 12 2.77614 12 2.5C12 2.22386 12.2239 2 12.5 2H13V1.5C13 1.22386 13.2239 1 13.5 1ZM3.5 3C3.77615 3 4 3.22386 4 3.5V4H4.5C4.77615 4 5 4.22386 5 4.5C5 4.77614 4.77615 5 4.5 5H4V5.5C4 5.77614 3.77615 6 3.5 6C3.22386 6 3 5.77614 3 5.5V5H2.5C2.22386 5 2 4.77614 2 4.5C2 4.22386 2.22386 4 2.5 4H3V3.5C3 3.22386 3.22386 3 3.5 3ZM12.5 12C12.7761 12 13 11.7761 13 11.5C13 11.2239 12.7761 11 12.5 11H12V10.5C12 10.2239 11.7761 10 11.5 10C11.2239 10 11 10.2239 11 10.5V11H10.5C10.2239 11 10 11.2239 10 11.5C10 11.7761 10.2239 12 10.5 12H11V12.5C11 12.7761 11.2239 13 11.5 13C11.7761 13 12 12.7761 12 12.5V12H12.5ZM8.72956 4.56346C9.4771 3.81592 10.6891 3.81592 11.4367 4.56347C12.1842 5.31102 12.1842 6.52303 11.4367 7.27058L4.26679 14.4404C3.51924 15.1879 2.30723 15.1879 1.55968 14.4404C0.812134 13.6928 0.812138 12.4808 1.55969 11.7333L8.72956 4.56346ZM8.25002 6.4572L2.26679 12.4404C1.90977 12.7974 1.90977 13.3763 2.26679 13.7333C2.62381 14.0903 3.20266 14.0903 3.55968 13.7333L9.54292 7.75009L8.25002 6.4572ZM10.25 7.04299L10.7295 6.56347C11.0866 6.20645 11.0866 5.6276 10.7296 5.27057C10.3725 4.91355 9.79368 4.91355 9.43666 5.27057L8.95713 5.7501L10.25 7.04299Z"/>',
    layers: '<path d="M8 8.99993C7.819 8.99993 7.643 8.95093 7.486 8.85793L2.486 5.85693C2.186 5.67793 2 5.34893 2 4.99993C2 4.65093 2.187 4.32093 2.486 4.14193L7.486 1.14293C7.789 0.95693 8.207 0.95493 8.517 1.14493L13.513 4.14293C13.813 4.32293 13.999 4.65093 13.999 4.99993C13.999 5.34893 13.812 5.67893 13.513 5.85793L8.513 8.85693C8.357 8.95093 8.181 8.99993 8 8.99993ZM8 1.99993L3 4.99993L8 7.99993L13 4.99993L8 1.99993Z"/><path d="M2.146 6.9873L8 10.5003L13.854 6.9873C13.946 7.1413 14 7.3173 14 7.5003C14 7.8493 13.814 8.1783 13.514 8.3583L8.514 11.3573C8.357 11.4513 8.181 11.5003 8 11.5003C7.819 11.5003 7.642 11.4513 7.486 11.3583L2.486 8.35731C2.187 8.17931 2 7.8503 2 7.5003C2 7.3163 2.054 7.1403 2.146 6.9873Z"/><path d="M2.146 9.4873L8 13.0003L13.854 9.4873C13.946 9.6413 14 9.8173 14 10.0003C14 10.3493 13.814 10.6783 13.514 10.8583L8.514 13.8573C8.357 13.9513 8.181 14.0003 8 14.0003C7.819 14.0003 7.642 13.9513 7.486 13.8583L2.486 10.8573C2.187 10.6793 2 10.3503 2 10.0003C2 9.8163 2.054 9.6403 2.146 9.4873Z"/>',
    "file-binary":
        '<path d="M5 1C3.895 1 3 1.895 3 3V13C3 14.105 3.895 15 5 15H11C12.105 15 13 14.105 13 13V5.414C13 5.016 12.842 4.635 12.561 4.353L9.647 1.439C9.366 1.158 8.984 1 8.586 1H5ZM4 3C4 2.448 4.448 2 5 2H8V4.5C8 5.328 8.672 6 9.5 6H12V13C12 13.552 11.552 14 11 14H5C4.448 14 4 13.552 4 13V3ZM11.793 5H9.5C9.224 5 9 4.776 9 4.5V2.207L11.793 5Z"/><path d="M10.801 8.204C10.901 8.298 11 8.451 11 8.655V12.501C11 12.777 10.776 13.001 10.5 13.001C10.224 13.001 10 12.777 10 12.501V9.459C9.781 9.641 9.519 9.814 9.207 9.956C8.956 10.07 8.659 9.959 8.545 9.708C8.431 9.457 8.542 9.16 8.793 9.046C9.26 8.833 9.573 8.522 9.77 8.262C9.993 7.967 10.343 7.996 10.495 8.037C10.593 8.064 10.705 8.114 10.801 8.204ZM6.5 8C5.672 8 5 8.672 5 9.5V11.5C5 12.328 5.672 13 6.5 13C7.328 13 8 12.328 8 11.5V9.5C8 8.672 7.328 8 6.5 8ZM6 9.5C6 9.224 6.224 9 6.5 9C6.776 9 7 9.224 7 9.5V11.5C7 11.776 6.776 12 6.5 12C6.224 12 6 11.776 6 11.5V9.5Z"/>',
    plug: '<path d="M10.723 4H10V1.5C10 1.224 9.776 1 9.5 1C9.224 1 9 1.224 9 1.5V4H7V1.5C7 1.224 6.776 1 6.5 1C6.224 1 6 1.224 6 1.5V4H5.277C4.573 4 4 4.573 4 5.278V8C4 10.036 5.529 11.722 7.5 11.969V14.5C7.5 14.776 7.724 15 8 15C8.276 15 8.5 14.776 8.5 14.5V11.969C10.471 11.722 12 10.037 12 8V5.278C12 4.573 11.427 4 10.723 4ZM11 8C11 9.654 9.654 11 8 11C6.346 11 5 9.654 5 8V5.278C5 5.125 5.124 5 5.277 5H10.722C10.875 5 10.999 5.125 10.999 5.278V8H11Z"/>',
    "circuit-board":
        '<path d="M12.5 1H3.5C2.121 1 1 2.121 1 3.5V12.5C1 13.879 2.121 15 3.5 15H12.5C13.879 15 15 13.879 15 12.5V3.5C15 2.121 13.879 1 12.5 1ZM6 6.5C6 6.775 5.775 7 5.5 7C5.225 7 5 6.775 5 6.5C5 6.225 5.225 6 5.5 6C5.775 6 6 6.225 6 6.5ZM12.5 14H6V11.5C6 11.225 6.225 11 6.5 11H9.092C9.299 11.581 9.849 12 10.5 12C11.327 12 12 11.327 12 10.5C12 9.673 11.327 9 10.5 9C9.849 9 9.299 9.419 9.092 10H6.5C5.673 10 5 10.673 5 11.5V14H3.5C2.673 14 2 13.327 2 12.5V3.5C2 2.673 2.673 2 3.5 2H5V5.092C4.419 5.299 4 5.849 4 6.5C4 7.327 4.673 8 5.5 8C6.327 8 7 7.327 7 6.5C7 5.849 6.581 5.299 6 5.092V2H12.5C13.327 2 14 2.673 14 3.5V6H10.908C10.701 5.419 10.151 5 9.5 5C8.673 5 8 5.673 8 6.5C8 7.327 8.673 8 9.5 8C10.151 8 10.701 7.581 10.908 7H14V12.5C14 13.327 13.327 14 12.5 14ZM10 10.5C10 10.225 10.225 10 10.5 10C10.775 10 11 10.225 11 10.5C11 10.775 10.775 11 10.5 11C10.225 11 10 10.775 10 10.5ZM10 6.5C10 6.775 9.775 7 9.5 7C9.225 7 9 6.775 9 6.5C9 6.225 9.225 6 9.5 6C9.775 6 10 6.225 10 6.5Z"/>',
    chip: '<path d="M14.5 8.5C14.633 8.5 14.76 8.447 14.854 8.354C14.948 8.26 15 8.133 15 8C15 7.867 14.947 7.74 14.854 7.646C14.76 7.552 14.633 7.5 14.5 7.5H13V6H14.5C14.633 6 14.76 5.947 14.854 5.854C14.948 5.76 15 5.633 15 5.5C15 5.367 14.947 5.24 14.854 5.146C14.76 5.052 14.633 5 14.5 5H13C13 4.47 12.789 3.961 12.414 3.586C12.039 3.211 11.53 3 11 3V1.5C11 1.367 10.947 1.24 10.854 1.146C10.76 1.052 10.633 1 10.5 1C10.367 1 10.24 1.053 10.146 1.146C10.052 1.24 10 1.367 10 1.5V3H8.5V1.5C8.5 1.367 8.447 1.24 8.354 1.146C8.26 1.052 8.133 1 8 1C7.867 1 7.74 1.053 7.646 1.146C7.552 1.24 7.5 1.367 7.5 1.5V3H6V1.5C6 1.367 5.947 1.24 5.854 1.146C5.76 1.052 5.633 1 5.5 1C5.367 1 5.24 1.053 5.146 1.146C5.052 1.24 5 1.367 5 1.5V3C4.47 3 3.961 3.211 3.586 3.586C3.211 3.961 3 4.47 3 5H1.5C1.367 5 1.24 5.053 1.146 5.146C1.052 5.24 1 5.367 1 5.5C1 5.633 1.053 5.76 1.146 5.854C1.24 5.948 1.367 6 1.5 6H3V7.5H1.5C1.367 7.5 1.24 7.553 1.146 7.646C1.052 7.74 1 7.867 1 8C1 8.133 1.053 8.26 1.146 8.354C1.24 8.448 1.367 8.5 1.5 8.5H3V10H1.5C1.367 10 1.24 10.053 1.146 10.146C1.052 10.24 1 10.367 1 10.5C1 10.633 1.053 10.76 1.146 10.854C1.24 10.948 1.367 11 1.5 11H3C3 11.53 3.211 12.039 3.586 12.414C3.961 12.789 4.47 13 5 13V14.5C5 14.633 5.053 14.76 5.146 14.854C5.24 14.948 5.367 15 5.5 15C5.633 15 5.76 14.947 5.854 14.854C5.948 14.76 6 14.633 6 14.5V13H7.5V14.5C7.5 14.633 7.553 14.76 7.646 14.854C7.74 14.948 7.867 15 8 15C8.133 15 8.26 14.947 8.354 14.854C8.448 14.76 8.5 14.633 8.5 14.5V13H10V14.5C10 14.633 10.053 14.76 10.146 14.854C10.24 14.948 10.367 15 10.5 15C10.633 15 10.76 14.947 10.854 14.854C10.948 14.76 11 14.633 11 14.5V13C11.53 13 12.039 12.789 12.414 12.414C12.789 12.039 13 11.53 13 11H14.5C14.633 11 14.76 10.947 14.854 10.854C14.948 10.76 15 10.633 15 10.5C15 10.367 14.947 10.24 14.854 10.146C14.76 10.052 14.633 10 14.5 10H13V8.5H14.5ZM12 11C12 11.265 11.895 11.52 11.707 11.707C11.519 11.894 11.265 12 11 12H5C4.735 12 4.48 11.895 4.293 11.707C4.105 11.519 4 11.265 4 11V5C4 4.735 4.105 4.48 4.293 4.293C4.481 4.105 4.735 4 5 4H11C11.265 4 11.52 4.105 11.707 4.293C11.895 4.481 12 4.735 12 5V11ZM8 10.5C6.621 10.5 5.5 9.379 5.5 8C5.5 6.621 6.621 5.5 8 5.5C9.379 5.5 10.5 6.621 10.5 8C10.5 9.379 9.379 10.5 8 10.5ZM8 6.5C7.173 6.5 6.5 7.173 6.5 8C6.5 8.827 7.173 9.5 8 9.5C8.827 9.5 9.5 8.827 9.5 8C9.5 7.173 8.827 6.5 8 6.5Z"/>',
    "file-code":
        '<path d="M13.56 4.35L10.65 1.44C10.368 1.16009 9.98732 1.00208 9.58998 1H5.99998C5.47003 1.00158 4.96224 1.2128 4.58751 1.58753C4.21278 1.96227 4.00156 2.47005 3.99998 3V8.83C4.28127 8.9031 4.53719 9.05181 4.73998 9.26C4.84686 9.3602 4.93492 9.47874 4.99998 9.61V3C4.99998 2.73478 5.10534 2.48043 5.29287 2.29289C5.48041 2.10536 5.73476 2 5.99998 2H8.99998V4.5C8.99998 4.89782 9.15801 5.27936 9.43932 5.56066C9.72062 5.84196 10.1022 6 10.5 6H13V13C13 13.2652 12.8946 13.5196 12.7071 13.7071C12.5195 13.8946 12.2652 14 12 14H10.48L9.46998 15H12C12.5299 14.9984 13.0377 14.7872 13.4124 14.4125C13.7872 14.0377 13.9984 13.5299 14 13V5.41C13.9979 5.01266 13.8399 4.63202 13.56 4.35ZM10.5 5C10.3674 5 10.2402 4.94732 10.1464 4.85355C10.0527 4.75979 9.99998 4.63261 9.99998 4.5V2.21L12.79 5H10.5Z"/><path d="M3.47798 14.978C3.34548 14.9777 3.21852 14.9248 3.12498 14.831L1.14598 12.854C1.09942 12.8076 1.06247 12.7524 1.03727 12.6916C1.01206 12.6309 0.999084 12.5658 0.999084 12.5C0.999084 12.4342 1.01206 12.3691 1.03727 12.3084C1.06247 12.2476 1.09942 12.1924 1.14598 12.146L3.14598 10.146C3.23986 10.0521 3.3672 9.99937 3.49998 9.99937C3.63275 9.99937 3.76009 10.0521 3.85398 10.146C3.94787 10.2399 4.00061 10.3672 4.00061 10.5C4.00061 10.6328 3.94787 10.7601 3.85398 10.854L2.20698 12.5L3.83198 14.124C3.90209 14.1939 3.94985 14.2831 3.96922 14.3802C3.98858 14.4773 3.97868 14.578 3.94076 14.6695C3.90284 14.7609 3.83862 14.8391 3.75623 14.894C3.67384 14.9489 3.577 14.9782 3.47798 14.978Z"/><path d="M7.52198 14.978C7.42296 14.9782 7.32611 14.9489 7.24372 14.894C7.16134 14.8391 7.09711 14.7609 7.05919 14.6695C7.02128 14.578 7.01137 14.4773 7.03074 14.3802C7.05011 14.2831 7.09787 14.1939 7.16798 14.124L8.79298 12.5L7.14598 10.854C7.05209 10.7601 6.99935 10.6328 6.99935 10.5C6.99935 10.3672 7.05209 10.2399 7.14598 10.146C7.23986 10.0521 7.3672 9.99937 7.49998 9.99937C7.63275 9.99937 7.76009 10.0521 7.85398 10.146L9.85398 12.146C9.90054 12.1924 9.93748 12.2476 9.96269 12.3084C9.9879 12.3691 10.0009 12.4342 10.0009 12.5C10.0009 12.5658 9.9879 12.6309 9.96269 12.6916C9.93748 12.7524 9.90054 12.8076 9.85398 12.854L7.87498 14.831C7.78144 14.9248 7.65447 14.9777 7.52198 14.978Z"/>',
    settings:
        '<path d="M6 9.5C6.93191 9.5 7.71496 10.1374 7.93699 11L13.5 11C13.7761 11 14 11.2239 14 11.5C14 11.7455 13.8231 11.9496 13.5899 11.9919L13.5 12L7.93673 12.001C7.71435 12.8631 6.93155 13.5 6 13.5C5.06845 13.5 4.28565 12.8631 4.06327 12.001L2.5 12C2.22386 12 2 11.7761 2 11.5C2 11.2545 2.17688 11.0504 2.41012 11.0081L2.5 11L4.06301 11C4.28504 10.1374 5.06809 9.5 6 9.5ZM6 10.5C5.44772 10.5 5 10.9477 5 11.5C5 12.0523 5.44772 12.5 6 12.5C6.55228 12.5 7 12.0523 7 11.5C7 10.9477 6.55228 10.5 6 10.5ZM10 2.5C10.9319 2.5 11.715 3.13738 11.937 3.99998L13.5 4C13.7761 4 14 4.22386 14 4.5C14 4.74546 13.8231 4.94961 13.5899 4.99194L13.5 5L11.9367 5.00102C11.7144 5.86312 10.9316 6.5 10 6.5C9.06845 6.5 8.28565 5.86312 8.06327 5.00102L2.5 5C2.22386 5 2 4.77614 2 4.5C2 4.25454 2.17688 4.05039 2.41012 4.00806L2.5 4L8.06301 3.99998C8.28504 3.13738 9.06809 2.5 10 2.5ZM10 3.5C9.44772 3.5 9 3.94772 9 4.5C9 5.05228 9.44772 5.5 10 5.5C10.5523 5.5 11 5.05228 11 4.5C11 3.94772 10.5523 3.5 10 3.5Z"/>',
    package:
        '<path d="M6 8.63998C5.934 8.63998 5.867 8.62698 5.803 8.59898L3.303 7.52898C3.049 7.42098 2.931 7.12698 3.04 6.87298C3.149 6.61998 3.444 6.50098 3.696 6.60998L6.196 7.67998C6.45 7.78798 6.568 8.08198 6.459 8.33598C6.378 8.52498 6.193 8.63898 6 8.63898V8.63998Z"/><path d="M4.80397 10.17C4.86797 10.197 4.93397 10.21 4.99997 10.21C5.19397 10.21 5.37897 10.096 5.45997 9.90599C5.56797 9.65199 5.44997 9.35799 5.19597 9.24999L3.69597 8.60999C3.44397 8.50199 3.14797 8.61999 3.03997 8.87399C2.93197 9.12799 3.04997 9.42199 3.30397 9.52999L4.80397 10.17Z"/><path fill-rule="evenodd" clip-rule="evenodd" d="M14.039 3.28598L9.077 1.37798C8.384 1.11098 7.616 1.11098 6.923 1.37798L1.962 3.28598C1.383 3.50898 1 4.06498 1 4.68598V11.312C1 11.933 1.382 12.489 1.962 12.712L6.923 14.62C7.616 14.887 8.384 14.887 9.077 14.62L14.039 12.712C14.618 12.489 15 11.933 15 11.312V4.68598C15 4.06498 14.618 3.50898 14.039 3.28598ZM7.5 13.757C7.426 13.738 7.354 13.715 7.282 13.687L2.32 11.779C2.127 11.705 2 11.519 2 11.312V4.97098L7.5 7.32798V13.757ZM2.564 4.12598L7.282 2.31098C7.744 2.13298 8.256 2.13298 8.718 2.31098L13.436 4.12598L8 6.45598L2.564 4.12598ZM14 11.313C14 11.52 13.873 11.705 13.68 11.78L8.718 13.688C8.646 13.716 8.574 13.739 8.5 13.758V7.32998L14 4.97298V11.313Z"/>'
};
const githubIcon =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>';
function svg(name) {
    return `<svg viewBox="0 0 24 24" aria-hidden="true">${icon[name]}</svg>`;
}
function codicon(name) {
    return `<svg class="codicon-svg" viewBox="0 0 16 16" aria-hidden="true">${codicons[name]}</svg>`;
}
function getModernWebviewContent(v, lang) {
    const L = normalizeLang(lang),
        tr = (k, p) => t(L, k, p),
        notSel = tr("common.notSelected"),
        i18nJson = jsonForScript(STRINGS);
    const appVersion = String(v.version || v.versionLabel || "")
        .trim()
        .replace(/^v/i, "")
        .replace(/\s+beta$/i, "")
        .trim();
    const nearDapWifiHost = typeof v.nearDapWifiHost === "string" ? v.nearDapWifiHost.trim() : "";
    const nearDapPort = typeof v.nearDapPort === "string" ? v.nearDapPort.trim() : "";
    const nearDapLabelRaw = typeof v.nearDapLabel === "string" ? v.nearDapLabel.trim() : "";
    const rawNearDapMode = typeof v.nearDapMode === "string" ? v.nearDapMode.trim().toLowerCase() : "";
    const nearDapMode =
        rawNearDapMode === "wired" || rawNearDapMode === "wifi" || rawNearDapMode === "sle"
            ? rawNearDapMode
            : nearDapWifiHost || /^wi-?fi\b/i.test(nearDapLabelRaw)
              ? "wifi"
              : nearDapPort || nearDapLabelRaw
                ? "sle"
                : "";
    const initialNearDap =
        nearDapMode && (nearDapWifiHost || nearDapPort || nearDapLabelRaw)
            ? {
                  nearDapMode,
                  nearDapPort,
                  nearDapWifiHost,
                  nearDapLabel: nearDapLabelRaw
              }
            : null;
    const backendLabel = initialNearDap
        ? [
              "Near-DAP",
              tr(`neardap.mode.${nearDapMode}`),
              nearDapMode === "wifi"
                  ? nearDapWifiHost || nearDapLabelRaw.replace(/^wi-?fi\s+/i, "")
                  : nearDapPort.toLowerCase() === "auto"
                    ? tr("neardap.portAutoShort")
                    : nearDapPort || nearDapLabelRaw
          ]
              .filter(Boolean)
              .join(" · ")
        : v.backend === "probe-rs"
          ? "probe-rs"
          : "OpenOCD";
    function rowVal(titleKey, value, cmd, name, optional = "", extraClass = "", hidden = false) {
        const val = value
            ? '<small title="' + esc(value) + '">' + esc(value) + "</small>"
            : '<small data-i18n="common.notSelected">' + notSel + "</small>";
        return `<button class="tree-row ${extraClass}" data-command="${cmd}"${hidden ? " hidden" : ""}>${codicon(name)}<span class="row-copy"><span data-i18n="${titleKey}">${tr(titleKey)}</span>${val}</span>${optional}</button>`;
    }
    function rowDesc(titleKey, descKey, cmd, name, extraClass = "", tail = "") {
        return `<button class="tree-row ${extraClass}" data-command="${cmd}">${codicon(name)}<span class="row-copy"><span data-i18n="${titleKey}">${tr(titleKey)}</span><small data-i18n="${descKey}">${tr(descKey)}</small></span>${tail}</button>`;
    }
    function debuggerRow() {
        const val = v.debugger
            ? '<small title="' + esc(v.debugger) + '">' + esc(v.debugger) + "</small>"
            : '<small data-i18n="common.notSelected">' + notSel + "</small>";
        return `<div class="tree-row debugger-config-row"><button class="debugger-card-select" type="button" data-command="mcu-vscode.selectDebugger">${codicon("plug")}<span class="row-copy"><span data-i18n="sb.selectDebugger">${tr("sb.selectDebugger")}</span>${val}</span></button></div>`;
    }
    function probeConfigBlock() {
        return `<details class="chip-more config-more probe-more" id="probeConfig"><summary><span data-i18n="probe.connected">${tr("probe.connected")}</span><span class="probe-more-actions"><button id="connectedProbeAuto" class="probe-more-button" type="button" data-i18n="probe.autoSelect" aria-pressed="false" title="${tr("probe.resetAutomatic")}" hidden>${tr("probe.autoSelect")}</button><button id="connectedProbeRefresh" class="probe-more-button connected-probe-refresh" type="button" data-i18n-title="probe.refresh" title="${tr("probe.refresh")}" aria-label="${tr("probe.refresh")}">${svg("refresh")}</button></span></summary><div class="tree"><div id="connectedProbeList" class="probe-device-list" role="group" aria-label="${tr("probe.connected")}"><div class="tree-row probe-card probe-info-card"><span class="probe-card-main">${svg("info")}<span class="row-copy"><span data-i18n="probe.scanning">${tr("probe.scanning")}</span></span></span></div></div><span id="probeDriverHome" hidden><select id="jlinkDriverChoice" class="jlink-driver-choice" aria-label="${tr("probe.usbDriver")}" data-i18n-title="probe.usbDriver" title="${tr("probe.usbDriver")}" hidden><option value="winusb">WinUSB</option><option value="segger">SEGGER</option></select><span id="jlinkDriverState" class="jlink-driver-state" hidden></span><span id="jlinkDriverBusy" class="jlink-driver-busy" role="status" aria-label="${tr("probe.driverInstalling")}" hidden></span></span></div></details>`;
    }
    function sidebarRefresh(id, key, className, attributes = "") {
        return `<button class="sidebar-refresh ${className}" id="${id}" type="button" ${attributes}
        data-i18n-title="${key}" title="${tr(key)}" aria-labelledby="${id}Label">${svg("refresh")}
        <span id="${id}Label" hidden data-i18n="${key}">${tr(key)}</span></button>`;
    }
    function agentBlock() {
        return `<details id="agentConfigSection" class="config-card"><summary><span class="config-title" data-i18n="sb.agentConfig">${tr("sb.agentConfig")}</span><span class="tag" data-i18n="common.optional">${tr("common.optional")}</span></summary><section class="other-block agent-block"><div class="other-block-head agent-row"><strong id="agentWorkspaceAccessLabel" data-i18n="agent.workspaceAccess">${tr("agent.workspaceAccess")}</strong><button type="button" role="switch" aria-checked="false" aria-labelledby="agentWorkspaceAccessLabel" class="agent-toggle" id="agentWorkspaceAccess" disabled><span></span></button></div><details id="mcpClientsSection" class="agent-row mcp-clients"><summary><strong id="mcpLabel" data-i18n="sb.mcpServer">${tr("sb.mcpServer")}</strong>${sidebarRefresh("mcpCheckConnection", "mcp.checkConnection", "mcp-refresh")}</summary><div id="noticeMcp" class="notice-area" hidden></div><div id="mcpClientList" class="mcp-client-list" role="group" aria-labelledby="mcpLabel"></div></details><p class="agent-error" id="mcpClientError" role="status" hidden></p><div class="other-block-head agent-row"><strong id="agentFullAccessLabel" data-i18n="agent.fullAccess">${tr("agent.fullAccess")}</strong><button type="button" role="switch" aria-checked="false" aria-labelledby="agentFullAccessLabel" class="agent-toggle status-ready" id="agentFullAccess" disabled><span></span></button></div><p class="agent-error" id="agentPermissionError" role="status" hidden></p></section></details>`;
    }
    const fw = v.cubemxFirmware;
    const packs = fw?.packs || (fw ? [{ ...fw, name: "STM32Cube " + fw.family }] : []);
    const firmwareMismatches = packs
        .filter((pack) => pack.state === "version-mismatch")
        .map((pack) => ({
            key: "cubemx.firmwareMismatchVersions",
            params: { name: pack.name, required: pack.requiredVersion, installed: pack.versions.join(", ") }
        }));
    const firmwareNotice = firmwareMismatches.length
        ? {
              level: "warning",
              title: { key: "cubemx.firmwareMismatch" },
              items: firmwareMismatches,
              dismissible: false
          }
        : null;
    function firmwareRow() {
        const isMx2 = fw?.generator === "cubemx2" || /\.ioc2$/i.test(v.iocPath || "");
        const titleKey = isMx2 ? "cubemx2.firmwareTitle" : "cubemx.firmwareTitle";
        const ready = Object.keys(STRINGS).some(
            (lang) => v.cubemxStatus === t(lang, "cubemx.ready") || v.cubemxStatus === t(lang, "cubemx2.ready")
        );
        const error = v.cubemxFirmwareError || (ready ? "" : v.cubemxStatus) || "";
        const status = v.cubemxFirmwareError ? tr("cubemx.firmwareUnknown") : error;
        const packages = packs.map((pack) => {
            const versions = pack.versions?.join(", ") || "—";
            const name = (pack.vendor ? pack.vendor + "::" : "") + pack.name;
            return `<div class="cubemx-package" title="${esc(name)}">
            <span class="cubemx-package-name">${esc(pack.name)}</span>
            <span><span data-i18n="cubemx.currentVersion">${tr("cubemx.currentVersion")}</span>
                <span class="cubemx-current-version">${esc(versions)}</span></span></div>`;
        });
        return `<div class="tree-row cubemx-config-row">${codicon("package")}
        <div class="row-copy cubemx-firmware">
            <span class="cubemx-firmware-label" data-i18n="${titleKey}" data-i18n-title="${titleKey}"
                title="${tr(titleKey)}">${tr(titleKey)}</span>
            <small class="cubemx-status" title="${esc(error)}"${error ? "" : " hidden"}>${esc(status)}</small>
            ${packages.join("")}
        </div>
        <span class="tag" data-i18n="common.optional">${tr("common.optional")}</span>
        ${sidebarRefresh(
            "cubemxRefresh",
            "cubemx.refreshFirmware",
            "cubemx-refresh",
            'data-command="mcu-vscode.refreshCubeMxFirmware"'
        )}
    </div>`;
    }
    function svdRow() {
        return `<div class="tree-row svd-config-row"><button class="svd-card-select" id="svdSelect" type="button">${codicon("file-code")}<span class="row-copy"><span data-i18n="svd.selectConfig">${tr("svd.selectConfig")}</span><small class="svd-status" id="svdStatus" data-i18n="svd.notConfigured">${tr("svd.notConfigured")}</small></span></button><span class="svd-row-actions"><span class="tag" data-i18n="common.optional">${tr("common.optional")}</span><button class="mini primary" id="svdDownload" type="button" data-i18n="svd.downloadOfficial">${tr("svd.downloadOfficial")}</button></span></div>`;
    }
    return `<!doctype html><html lang="${L === "zh" ? "zh-CN" : "en"}"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'unsafe-inline';style-src 'unsafe-inline';"><title>MCU Tools</title><style>
${sidebarCss}
</style></head><body><header class="toolbar"><span class="mark">EP</span><strong>EmberProbe</strong><span class="build-version">${esc(v.versionLabel)}</span><button class="github-link" id="githubLink" type="button" data-i18n-title="sb.githubRepo" title="${tr("sb.githubRepo")}" aria-label="${tr("sb.githubRepo")}">${githubIcon}</button><button class="lang-toggle" id="langToggle" type="button" data-i18n-title="common.langTitle" title="${tr("common.langTitle")}" aria-label="${tr("common.langTitle")}"></button><i class="status-dot" id="statusDot" data-i18n-title="sb.connecting" title="${tr("sb.connecting")}"></i></header>
<div id="noticeGlobal" class="notice-area" hidden></div>
<details id="mcuConfigSection" class="config-card"><summary><span class="config-title" data-i18n="sb.mcuConfig">${tr("sb.mcuConfig")}</span><span class="config-summary" id="mcuConfigSummary"></span></summary><div id="noticeConfig" class="notice-area" hidden></div><div class="tree">${rowDesc("sb.autoDetectTitle", v.backend === "probe-rs" ? "sb.autoDetectProbeRsDesc" : "sb.autoDetectDesc", "mcu-vscode.autoDetect", "wand", "auto-row")}<div data-i18n="sb.manualConfig" class="tree-divider">${tr("sb.manualConfig")}</div>${rowVal("native.backend", backendLabel, "mcu-vscode.selectBackend", "layers")}${rowVal("sb.selectElf", v.elf, "mcu-vscode.selectElf", "file-binary")}${debuggerRow()}${rowVal("sb.selectMcu", v.mcu, "mcu-vscode.selectMcuCore", "circuit-board", "", "", v.backend === "probe-rs")}${rowVal("native.chip", v.probeRsChip, "mcu-vscode.selectProbeRsChip", "chip", "", "", v.backend !== "probe-rs")}</div><div class="config-more-wrap">${probeConfigBlock()}<details class="chip-more config-more" id="otherConfig"><summary data-i18n="sb.otherConfig">${tr("sb.otherConfig")}</summary><div class="tree">${svdRow()}${rowVal("cubemx.ioc", v.iocPath, "mcu-vscode.selectIoc", "settings", '<span class="tag" data-i18n="common.optional">' + tr("common.optional") + "</span>")}${firmwareRow()}</div><div id="noticeFirmware" class="notice-area" hidden></div></details></div></details>${agentBlock()}<section class="flash-debug-card" id="flashDebugSection"><div class="primary-actions"><button class="action flash-action" data-command="mcu-vscode.download" data-i18n="sb.download">${tr("sb.download")}</button><button class="action secondary" data-command="mcu-vscode.debug" data-i18n="sb.debug">${tr("sb.debug")}</button><button class="action secondary attach-debug" data-command="mcu-vscode.attachDebug" data-i18n="sb.attachDebug" data-i18n-title="sb.attachDebugTitle" title="${tr("sb.attachDebugTitle")}">${tr("sb.attachDebug")}</button></div><div class="flash-notice-box"><div class="notice flash-status" id="flashStatus" role="status"><div class="notice-head"><i class="flash-status-dot" aria-hidden="true"></i><span class="notice-text" id="statusText">${tr("sb.footConnecting")}</span></div></div><div id="noticeFlash" class="notice-area" hidden></div></div><details class="memory-inline" id="memoryAnalysisSection" open><summary class="memory-label"><span data-i18n="sb.memoryRegions">${tr("sb.memoryRegions")}</span></summary><section class="other-block" id="memoryUsageBlock" aria-labelledby="memoryUsageTitle"><div class="other-block-head"><strong id="memoryUsageTitle" data-i18n="memory.title">${tr("memory.title")}</strong><button class="mini memory-refresh" id="memoryRefresh" type="button" data-i18n-title="memory.refresh" title="${tr("memory.refresh")}" aria-label="${tr("memory.refresh")}">↻</button></div><div class="memory-actions" hidden><button class="mini" id="memorySelectSource" data-i18n="memory.chooseSource">${tr("memory.chooseSource")}</button></div><div id="memoryBody" class="memory-body"></div></section></details></section><details id="chipInfoSection" open><summary data-i18n="sb.chipInfo">${tr("sb.chipInfo")}</summary><div class="chip-box"><div class="chip-head"><i class="chip-state" id="chipState"></i><span class="chip-label" id="chipLabel">${tr("sb.notConnected")}</span><span class="live-actions"><button class="mini primary" id="chipRead">${tr("sb.read")}</button></span></div><div id="noticeChip" class="notice-area" hidden></div><div class="chip-body" id="chipBody"><div class="empty" data-i18n="sb.chipEmpty">${tr("sb.chipEmpty")}</div></div></div></details><details id="liveValuesSection" open><summary data-i18n="sb.liveValues">${tr("sb.liveValues")}</summary><div class="live-box"><div class="live-head"><i class="live-state" id="liveState"></i><span class="live-label" id="liveLabel">${tr("sb.waiting")}</span><span class="live-actions"><button class="mini primary" id="liveToggle">${tr("sb.start")}</button><button class="mini" data-command="mcu-vscode.openLiveWatch" data-i18n="sb.chart">${tr("sb.chart")}</button></span></div><div id="noticeLive" class="notice-area" hidden></div><div class="section-label"><button class="list-fold" id="watchFold" type="button" data-i18n-title="sb.foldList" title="${tr("sb.foldList")}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="2.7"/></svg></button><span data-i18n="sb.watchList">${tr("sb.watchList")}</span> <span class="count" id="watchCount">0</span></div><div class="values" id="liveValues"><div class="empty" data-i18n="sb.watchEmpty">${tr("sb.watchEmpty")}</div></div><div class="section-label"><button class="list-fold" id="writeFold" type="button" data-i18n-title="sb.foldList" title="${tr("sb.foldList")}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="2.7"/></svg></button><span data-i18n="sb.writeList">${tr("sb.writeList")}</span> <span class="count" id="writeCount">0</span></div><div id="noticeWrite" class="notice-area" hidden></div><div class="values" id="writeValues"><div class="empty" data-i18n="sb.writeEmpty">${tr("sb.writeEmpty")}</div></div><details id="variableBrowser" class="variable-browser" open><summary><span data-i18n="sb.allVars">${tr("sb.allVars")}</span> <span class="count" id="allCount">0</span><button class="mini var-refresh" id="varRefresh" type="button" data-i18n-title="sb.refreshVars" title="${tr("sb.refreshVars")}" aria-label="${tr("sb.refreshVars")}">↻</button></summary><div class="browser-body"><div class="var-filter-row"><div class="filter-wrap"><input class="var-search" id="varSearch" data-i18n-ph="sb.varSearch" placeholder="${tr("sb.varSearch")}"><button class="filter-clear" id="varSearchClear" type="button" data-i18n-title="lw.clearFilter" title="${tr("lw.clearFilter")}" aria-label="${tr("lw.clearFilter")}">×</button></div><button class="mini var-origin-toggle" id="varUserOnly" type="button" aria-pressed="false" data-i18n="sb.userVarsOnly" data-i18n-title="sb.userVarsOnlyTitle" title="${tr("sb.userVarsOnlyTitle")}">${tr("sb.userVarsOnly")}</button></div><div class="available-head"><span data-i18n="common.variable">${tr("common.variable")}</span><span data-i18n="common.type">${tr("common.type")}</span></div><div id="availableDiagnostics" class="notice-area" hidden></div><div class="available" id="availableVars"><div class="empty" data-i18n="sb.varsLoading">${tr("sb.varsLoading")}</div></div><div class="resize-handle" id="varResizeHandle" data-i18n-title="sb.resizeHint" title="${tr("sb.resizeHint")}"></div></div></details></div></details><details id="rttSection"><summary data-i18n="rtt.title">${tr("rtt.title")}</summary><div class="live-box"><div class="live-head"><i class="live-state" id="rttState"></i><span class="live-label" id="rttLabel" data-i18n="rtt.stopped">${tr("rtt.stopped")}</span><span class="live-actions"><button class="mini primary" id="rttToggle" data-i18n="sb.start">${tr("sb.start")}</button><button class="mini" id="rttTerminals" disabled data-command="mcu-vscode.showRttTerminals" data-i18n="rtt.terminals" data-i18n-title="rtt.terminalsTitle" title="${tr("rtt.terminalsTitle")}">${tr("rtt.terminals")}</button></span></div><div class="rtt-options"><button class="mini" id="rttChannelPick" data-command="mcu-vscode.rttSelectChannels" data-i18n-title="rtt.channelsButtonTitle" title="${tr("rtt.channelsButtonTitle")}">${tr("rtt.channels", { list: 0 })}</button><button class="mini" id="rttSaveLog" aria-pressed="false" data-command="mcu-vscode.rttSaveLog" data-i18n="rtt.saveLog" title="${tr("rtt.saveLogTitle")}">${tr("rtt.saveLog")}</button><button class="mini" id="rttTimestamps" aria-pressed="false" data-command="mcu-vscode.rttToggleTimestamps" data-i18n="rtt.timestamps" data-i18n-title="rtt.timestampsTitle" title="${tr("rtt.timestampsTitle")}">${tr("rtt.timestamps")}</button></div><div id="noticeRtt" class="notice-area" hidden></div><div class="rtt-channels" id="rttChannels"><div class="empty" data-i18n="rtt.empty">${tr("rtt.empty")}</div></div></div></details><details id="peripheralSection"><summary data-i18n="peripheral.title">${tr("peripheral.title")}</summary><div class="peripheral-panel"><div class="peripheral-controls"><input id="peripheralFilter" data-i18n-ph="peripheral.filter" placeholder="${tr("peripheral.filter")}" aria-label="${tr("peripheral.filter")}"><button id="peripheralRefresh" class="mini" type="button" data-i18n-title="peripheral.refresh" title="${tr("peripheral.refresh")}" aria-label="${tr("peripheral.refresh")}">↻</button><button id="peripheralFormat" class="mini" type="button" data-i18n-title="peripheral.format" title="${tr("peripheral.format")}">HEX</button></div><div id="noticePeripherals" class="notice-area" hidden></div><div id="peripheralStatus" class="peripheral-status"></div><div id="peripheralTree" class="peripheral-tree" role="tree"></div><div class="resize-handle" id="peripheralResizeHandle" data-i18n-title="sb.resizePeripheralHint" title="${tr("sb.resizePeripheralHint")}"></div></div></details><details id="rtosSection"><summary data-i18n="rtos.title">${tr("rtos.title")}</summary><div class="peripheral-panel"><select id="rtosSession" class="rtos-session" hidden aria-label="${tr("rtos.chooseSession")}"></select><div class="peripheral-controls"><input id="rtosFilter" data-i18n-ph="rtos.filter" placeholder="${tr("rtos.filter")}" aria-label="${tr("rtos.filter")}"><select id="rtosSort" aria-label="${tr("rtos.priority")}"><option value="name" data-i18n="rtos.name">${tr("rtos.name")}</option><option value="priority" data-i18n="rtos.priority">${tr("rtos.priority")}</option><option value="state" data-i18n="rtos.state">${tr("rtos.state")}</option></select><button id="rtosRefresh" class="mini" type="button" data-i18n-title="rtos.refresh" title="${tr("rtos.refresh")}" aria-label="${tr("rtos.refresh")}">↻</button></div><div id="noticeRtos" class="notice-area" hidden></div><div class="rtos-table-wrap" id="rtosTableWrap"><table class="rtos-table"><thead><tr><th></th><th data-i18n="rtos.name">${tr("rtos.name")}</th><th data-i18n="rtos.state">${tr("rtos.state")}</th><th data-i18n="rtos.priority">${tr("rtos.priority")}</th><th data-i18n="rtos.stack">${tr("rtos.stack")}</th></tr></thead><tbody id="rtosTasks"></tbody></table></div><div class="resize-handle" id="rtosResizeHandle" data-i18n-title="rtos.resizeHint" title="${tr("rtos.resizeHint")}"></div></div></details>


<script>window.__LANG__=${jsonForScript(L)};window.__I18N__=${i18nJson};window.__FIRMWARE_NOTICE__=${jsonForScript(firmwareNotice)};window.__APP_VERSION__=${jsonForScript(appVersion)};window.__BACKEND__=${jsonForScript(v.backend === "probe-rs" ? "probe-rs" : "openocd")};window.__NEAR_DAP__=${jsonForScript(initialNearDap)};</script>
<script>
${sidebarRenderer}
</script></body></html>`;
}
module.exports = { getModernWebviewContent };
