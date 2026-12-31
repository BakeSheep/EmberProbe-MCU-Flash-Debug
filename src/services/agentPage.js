"use strict";

// Keep a prefix of complete entries. A single oversized entry is handed to the
// MCP snapshot pager intact so the caller can always advance.
function fitPage(page, key, start, grouped = false) {
    const groups = grouped ? page[key] : null;
    const size = grouped ? groups.reduce((n, p) => n + p.registers.length, 0) : page[key].length;
    const budget = 32000;
    if (size <= 1 || Buffer.byteLength(JSON.stringify(page)) <= budget) return page;

    function prefix(count) {
        let remaining = count;
        const rows = grouped
            ? groups.flatMap((p) => {
                  if (!remaining) return [];
                  const registers = p.registers.slice(0, remaining);
                  remaining -= registers.length;
                  return [{ ...p, registers }];
              })
            : page[key].slice(0, count);
        return { ...page, [key]: rows, ...(page.count !== undefined ? { count } : {}), nextStart: start + count };
    }

    let low = 1,
        high = size;
    while (low + 1 < high) {
        const mid = Math.floor((low + high) / 2);
        if (Buffer.byteLength(JSON.stringify(prefix(mid))) <= budget) low = mid;
        else high = mid;
    }
    return prefix(low);
}

module.exports = { fitPage };
