"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.EmberProbeRttLinks = factory();
})(globalThis, function () {
    const MAX_LINE = 10000000;
    const MAX_COLUMN = 100000;
    const MAX_WRAP_SCAN_ROWS = 32;
    const MAX_LOGICAL_LINE_CHARS = 4096;
    const EXTENSIONS = "c|h|cc|cpp|cxx|hpp|hh|hxx|s|asm|ld|icf|rs|zig|py|js|ts|json|yaml|yml|cmake|txt|md|cfg|ioc";
    const URL_RE = /\bhttps?:\/\/[^\s<>"'`)\]]+/gi;
    // Matches GCC/Clang/Zephyr/FreeRTOS "path/file.c:142(:10)" and Keil/IAR/MSVC "path/file.c(142(,10))".
    // Exclude both "/" and "\" from directory segments so backtracking stays strictly linear.
    const SOURCE_LINK_RE = new RegExp(
        String.raw`(^|[\s(\["'\x60<,;={])((?:[A-Za-z]:[\\/]|\/|\.\.?[\\/])?(?:[^\s:*?"<>|()[\]'\x60,;={}\\/]+[\\/])*[^\s:*?"<>|()[\]'\x60,;={}\\/]+\.(?:${EXTENSIONS}))(?::(\d+)(?::(\d+))?|\((\d+)(?:,\s*(\d+))?\))(?=$|[\s)\]"'\x60>,;:}])`,
        "gi"
    );

    function urlSpans(text) {
        const spans = [];
        URL_RE.lastIndex = 0;
        let match;
        while ((match = URL_RE.exec(text))) spans.push([match.index, match.index + match[0].length]);
        return spans;
    }

    function overlaps(spans, start, end) {
        for (const [left, right] of spans) if (start < right && end > left) return true;
        return false;
    }

    function findSourceLinks(lineText) {
        const text = String(lineText || "");
        if (!text) return [];
        const urls = urlSpans(text);
        const results = [];
        SOURCE_LINK_RE.lastIndex = 0;
        let match;
        while ((match = SOURCE_LINK_RE.exec(text))) {
            const lead = match[1] || "";
            const rawPath = match[2];
            const line = Number(match[3] || match[5]);
            const column = Number(match[4] || match[6] || 1);
            if (!Number.isSafeInteger(line) || line < 1 || line > MAX_LINE) continue;
            if (!Number.isSafeInteger(column) || column < 1 || column > MAX_COLUMN) continue;
            const start = match.index + lead.length;
            const full = match[0].slice(lead.length);
            const end = start + full.length;
            if (overlaps(urls, start, end)) continue;
            results.push({ text: full, path: rawPath, line, column, start, end });
        }
        return results;
    }

    // Collects the wrapped logical line containing 1-based bufferLineNumber and maps string offsets to 1-based cells.
    function readLogicalLine(terminal, bufferLineNumber) {
        const buffer = terminal?.buffer?.active;
        if (!buffer) return null;
        const anchorRow = bufferLineNumber - 1;
        if (anchorRow < 0 || anchorRow >= buffer.length) return null;
        let startRow = anchorRow;
        while (startRow > 0 && anchorRow - startRow < MAX_WRAP_SCAN_ROWS && buffer.getLine(startRow)?.isWrapped)
            startRow--;
        let endRow = anchorRow;
        while (
            endRow + 1 < buffer.length &&
            endRow - anchorRow < MAX_WRAP_SCAN_ROWS &&
            buffer.getLine(endRow + 1)?.isWrapped
        )
            endRow++;

        let text = "";
        const positions = [];
        const cell = buffer.getNullCell();
        const nextCell = buffer.getNullCell();
        for (let row = startRow; row <= endRow && text.length < MAX_LOGICAL_LINE_CHARS; row++) {
            const line = buffer.getLine(row);
            if (!line) continue;
            let col = 0;
            while (col < line.length && text.length < MAX_LOGICAL_LINE_CHARS) {
                line.getCell(col, cell);
                const width = cell.getWidth();
                if (width === 0) {
                    col++;
                    continue;
                }
                const rawChars = cell.getChars();
                const nextCol = col + width;
                // Skip the trailing empty padding cell xterm leaves when a wide character wraps to the next row.
                if (row < endRow && col === line.length - 1 && !rawChars) {
                    const nextLine = buffer.getLine(row + 1);
                    if (nextLine?.isWrapped) {
                        nextLine.getCell(0, nextCell);
                        if (nextCell.getWidth() === 2) {
                            col = nextCol;
                            continue;
                        }
                    }
                }
                const chars = rawChars || " ";
                for (let i = 0; i < chars.length && text.length < MAX_LOGICAL_LINE_CHARS; i++) {
                    positions.push({ startX: col + 1, endX: nextCol, y: row + 1 });
                    text += chars[i];
                }
                col = nextCol;
            }
            if (row === endRow) {
                const trimmed = text.replace(/[ \t]+$/, "");
                if (trimmed.length < text.length) {
                    text = trimmed;
                    positions.length = trimmed.length;
                }
            }
        }
        return { text, positions };
    }

    function createSourceLinkProvider(terminal, { onActivate, onHover, onLeave }) {
        return {
            provideLinks(bufferLineNumber, callback) {
                const logical = readLogicalLine(terminal, bufferLineNumber);
                if (!logical || !logical.text) {
                    callback(undefined);
                    return;
                }
                const matches = findSourceLinks(logical.text);
                if (!matches.length) {
                    callback(undefined);
                    return;
                }
                const links = [];
                for (const match of matches) {
                    const first = logical.positions[match.start];
                    const last = logical.positions[match.end - 1];
                    if (!first || !last) continue;
                    links.push({
                        range: {
                            start: { x: first.startX, y: first.y },
                            end: { x: last.endX, y: last.y }
                        },
                        text: match.text,
                        activate(event) {
                            onActivate?.(event, match);
                        },
                        hover(event) {
                            onHover?.(event, match);
                        },
                        leave(event) {
                            onLeave?.(event, match);
                        }
                    });
                }
                callback(links.length ? links : undefined);
            }
        };
    }

    return { createSourceLinkProvider, findSourceLinks };
});
