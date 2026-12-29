"use strict";
const Styles = require("../webview/liveWatch/seriesStyles");
const KEY = "emberprobe.seriesStyles.v2";
class SeriesStyleStore {
    constructor(state) {
        this.state = state;
        // v1 auto assignments and intentional edits are indistinguishable. Preserve both
        // until explicitly reset, and leave the v1 record intact for downgrades.
        const saved = state.get(KEY) ?? state.get("emberprobe.seriesStyles.v1");
        this.styles = Styles.clean([1, 2].includes(saved?.version) ? saved.styles : null);
        this.pending = Promise.resolve();
    }
    async update(name, style, field) {
        if (
            !Styles.validName(name) ||
            !Styles.valid(style) ||
            (field !== undefined && !["color", "line"].includes(field))
        )
            throw new Error("Invalid series style");
        const edit = field ? { [field]: style[field] } : { color: style.color, line: style.line };
        return this.save((styles) => {
            if (!Object.hasOwn(styles, name) && Object.keys(styles).length >= 4096)
                throw Object.assign(new Error("Series style limit reached"), { i18nKey: "lw.styleLimit" });
            styles[name] = { ...styles[name], ...edit };
        });
    }
    reset(names, snapshot) {
        return this.save((styles) => {
            for (const name of names) {
                if (!Styles.validName(name)) throw new Error("Invalid series name");
                // A selection dialog can outlive an edit in another panel.
                if (!snapshot || snapshot[name] === styles[name]) delete styles[name];
            }
        });
    }
    save(apply) {
        const write = this.pending.then(async () => {
            const styles = Object.assign(Object.create(null), this.styles);
            apply(styles);
            await this.state.update(KEY, { version: 2, styles });
            this.styles = styles;
            return styles;
        });
        this.pending = write.catch(() => {});
        return write;
    }
}
module.exports = { SeriesStyleStore };
