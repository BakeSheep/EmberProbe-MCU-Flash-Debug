"use strict";
const Styles = require("../webview/liveWatch/seriesStyles");
const KEY = "emberprobe.seriesStyles.v2";
class SeriesStyleStore {
    constructor(state) {
        this.state = state;
        // Start a fresh v2 workspace style cache from 0.9.9+ without importing legacy v1 records.
        const saved = state.get(KEY);
        this.styles = Styles.clean(saved?.version === 2 ? saved.styles : null);
        this.pending = Promise.resolve();
    }
    async update(name, style, field) {
        if (!Styles.validName(name)) throw new Error("Invalid series name");
        const edit = Styles.styleEdit(style, field);
        return this.save((styles) => {
            if (!Object.hasOwn(styles, name) && Object.keys(styles).length >= 4096)
                throw Object.assign(new Error("Series style limit reached"), { i18nKey: "lw.styleLimit" });
            styles[name] = { ...styles[name], ...edit };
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
