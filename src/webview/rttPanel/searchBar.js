"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.EmberProbeRttSearchBar = factory();
})(globalThis, function () {
    function create({
        bar,
        input,
        count,
        caseBtn,
        wordBtn,
        regexBtn,
        prevBtn,
        nextBtn,
        closeBtn,
        t,
        getChannel,
        getDecorations,
        onClose = () => {}
    }) {
        const searchState = {
            open: false,
            query: "",
            caseSensitive: false,
            wholeWord: false,
            regex: false,
            resultIndex: -1,
            resultCount: 0
        };

        function updateCount(resultIndex, resultCount, truncated = false) {
            searchState.resultIndex = resultIndex;
            searchState.resultCount = resultCount;
            if (!searchState.query) {
                count.textContent = "";
                count.classList.remove("empty");
                return;
            }
            if (!resultCount) {
                count.textContent = t("rtt.search.noResults");
                count.classList.add("empty");
                return;
            }
            const current = resultIndex >= 0 ? String(resultIndex + 1) : "?";
            const total = truncated ? resultCount + "+" : resultCount;
            count.textContent = t("rtt.search.count", { current, total });
            count.classList.remove("empty");
        }

        function options(incremental) {
            return {
                caseSensitive: searchState.caseSensitive,
                wholeWord: searchState.wholeWord,
                regex: searchState.regex,
                incremental,
                decorations: getDecorations()
            };
        }

        function runSearch(direction = "next", incremental = false) {
            const channel = getChannel();
            const term = searchState.query;
            if (!channel || !term) {
                channel?.clearSearch();
                updateCount(-1, 0);
                return false;
            }
            let matched = false;
            try {
                matched =
                    direction === "prev"
                        ? channel.findPrevious(term, options(false))
                        : channel.findNext(term, options(incremental));
            } catch {
                // Invalid regular expression while typing should not break the search bar.
                channel.clearSearch();
                updateCount(-1, 0);
                return false;
            }
            if (!matched) updateCount(-1, 0);
            return matched;
        }

        function syncToggleButtons() {
            caseBtn.setAttribute("aria-pressed", String(searchState.caseSensitive));
            caseBtn.classList.toggle("active", searchState.caseSensitive);
            wordBtn.setAttribute("aria-pressed", String(searchState.wholeWord));
            wordBtn.classList.toggle("active", searchState.wholeWord);
            regexBtn.setAttribute("aria-pressed", String(searchState.regex));
            regexBtn.classList.toggle("active", searchState.regex);
        }

        function open(initialQuery = "") {
            const wasOpen = searchState.open;
            const nextQuery = initialQuery && !/[\r\n]/.test(initialQuery) ? initialQuery : "";
            const queryChanged = !!nextQuery && nextQuery !== searchState.query;
            searchState.open = true;
            bar.hidden = false;
            if (nextQuery) {
                searchState.query = nextQuery;
                input.value = nextQuery;
            }
            input.focus();
            input.select?.();
            if (searchState.query && (!wasOpen || queryChanged)) runSearch("next", false);
        }

        function close() {
            if (!searchState.open) return;
            searchState.open = false;
            bar.hidden = true;
            getChannel()?.clearSearch();
            updateCount(-1, 0);
            onClose();
        }

        function toggleOption(key) {
            searchState[key] = !searchState[key];
            syncToggleButtons();
            // @xterm/addon-search updates lastSearchOptions before checking didOptionsChange,
            // so clear cached search state explicitly when options toggle on an unchanged query.
            getChannel()?.clearSearch();
            if (searchState.query) runSearch("next", false);
            input.focus();
        }

        function onChannelChanged(previousChannel, nextChannel) {
            previousChannel?.clearSearch();
            if (searchState.open && searchState.query && nextChannel) runSearch("next", false);
            else updateCount(-1, 0);
        }

        function refreshDecorations() {
            if (!searchState.open || !searchState.query) return;
            getChannel()?.clearSearch();
            runSearch("next", false);
        }

        function onCleared() {
            getChannel()?.clearSearch();
            if (searchState.open) updateCount(-1, 0);
        }

        function handleResults(results) {
            if (!searchState.open || !searchState.query) return;
            updateCount(results?.resultIndex ?? -1, results?.resultCount ?? 0, results?.truncated);
        }

        input.addEventListener("input", () => {
            searchState.query = input.value;
            runSearch("next", true);
        });
        input.addEventListener("keydown", (event) => {
            if (event.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter") {
                event.preventDefault();
                runSearch(event.shiftKey ? "prev" : "next", false);
            }
        });
        bar.addEventListener("keydown", (event) => {
            if (event.isComposing || event.keyCode === 229) return;
            if (event.key === "Escape") {
                event.preventDefault();
                close();
            }
        });
        caseBtn.addEventListener("click", () => toggleOption("caseSensitive"));
        wordBtn.addEventListener("click", () => toggleOption("wholeWord"));
        regexBtn.addEventListener("click", () => toggleOption("regex"));
        prevBtn.addEventListener("click", () => runSearch("prev", false));
        nextBtn.addEventListener("click", () => runSearch("next", false));
        closeBtn.addEventListener("click", () => close());

        syncToggleButtons();

        return {
            state: searchState,
            open,
            close,
            findNext: () => runSearch("next", false),
            findPrevious: () => runSearch("prev", false),
            onChannelChanged,
            onCleared,
            refreshDecorations,
            handleResults
        };
    }

    return { create };
});
