"use strict";

// Walks every chapter of the guided tour with real mouse and keyboard input, in the built site, in both languages.
// Needs `node website/build.js` first and the same LIB as record.js:
//   LIB=<dir with node_modules/playwright-core> node website/capture/check-tour.js [--lang=zh|en] [chapter...]
const path = require("path");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { withSite } = require("./browser");
const { chapters } = require("../tour-data");

const width = Number(process.env.TOUR_WIDTH || 1440);
const height = Number(process.env.TOUR_HEIGHT || 900);
const STEP_TIMEOUT = 15000;

function frameOf(page, step) {
    if (step.frame === "shell") return page.frames().find((frame) => /\/editor\/\?/.test(frame.url()));
    const name = step.frame === "chart" ? /livewatch/ : /sidebar/;
    return page.frames().find((frame) => name.test(frame.url()));
}

async function spotCenter(page) {
    const spot = page.locator("#tour-spot");
    await spot.waitFor({ state: "attached", timeout: STEP_TIMEOUT });
    await page.waitForFunction(() => !document.getElementById("tour-spot").hidden, null, { timeout: STEP_TIMEOUT });
    // Let the highlight settle on its target: the sidebar may still be scrolling.
    let box = await spot.boundingBox();
    for (let i = 0; i < 30; i++) {
        await page.waitForTimeout(100);
        const next = await spot.boundingBox();
        if (next && box && next.x === box.x && next.y === box.y && next.width === box.width) break;
        box = next;
    }
    return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
}

// Only the thumbs of the history range take input.
async function drag(page, box, frame, step) {
    const y = box.y + box.height / 2;
    const timeline = typeof step.target !== "string";
    const range = frame.locator("#chartFromRange");
    const before = timeline && (await range.inputValue());
    const from = await frame.evaluate(
        (selector) => {
            const range = document.querySelector(selector);
            return (range.value - range.min) / (range.max - range.min);
        },
        typeof step.target === "string" ? step.target : "#chartFromRange"
    );
    await page.mouse.move(box.x + 10 + (box.width - 20) * from, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * (from < 0.5 ? from + 0.5 : from * 0.3), y, { steps: 8 });
    await page.mouse.up();
    if (timeline) {
        const dragged = await range.inputValue();
        assert.notEqual(dragged, before, "Dragging the history thumb did not change the selected time");
        await range.press("ArrowLeft");
        assert.notEqual(await range.inputValue(), dragged, "Keyboard history adjustment failed");
    }
}

async function unfinished(page) {
    assert.equal(await page.locator(".tour-chapter.current.done, .tour-actions .primary").count(), 0);
}

async function inView(page, locator) {
    const box = await locator.boundingBox();
    const stage = await page.locator("#editor-stage").boundingBox();
    assert(box && box.y >= stage.y && box.y + box.height <= stage.y + stage.height, JSON.stringify(box));
    assert(box.x >= stage.x && box.x + box.width <= stage.x + stage.width, JSON.stringify(box));
    await locator.click({ trial: true });
}

async function flash(page, shell) {
    const output = shell.locator("#terminalBody");
    await output.getByText(/开始写入固件|Writing firmware/).waitFor();
    await unfinished(page);
    await output.getByText(/开始校验固件|Verifying firmware/).waitFor();
    await unfinished(page);
    await page.locator(".tour-chapter.current.done").waitFor();
    assert.match(
        await output.innerText(),
        /固件校验通过[\s\S]*正在复位目标芯片|Firmware verified[\s\S]*Resetting target/
    );
    await inView(page, output.getByText(/固件下载并校验成功|Firmware downloaded and verified/));
}

async function write(page, input, sidebar) {
    const readback = sidebar.locator('.value-number[data-value-name="g_target_rpm"]');
    for (const [text, value] of [
        ["abc", "1500"],
        ["", "1500"],
        ["1800", "1800"],
        ["2400", "2400"]
    ]) {
        await input.fill(text);
        await input.press("Enter");
        await sidebar.waitForFunction(
            ([selector, expected]) =>
                document.querySelector(selector).value === expected &&
                document.querySelector('.value-number[data-value-name="g_target_rpm"]').textContent === expected,
            ['.write-row[data-reorder-key="g_target_rpm"] .write-input', value]
        );
        if (value !== "2400") {
            // Give the polling tour a chance to (incorrectly) advance after each invalid attempt.
            await page.waitForTimeout(350);
            await unfinished(page);
        }
    }
    await page.locator(".tour-chapter.current.done").waitFor();
    assert.equal(await readback.innerText(), "2400");
    await inView(page, readback);
}

async function exportSamples(page, shell) {
    const downloads = [];
    page.on("download", (file) => downloads.push(file));
    const confirm = shell.locator("#quickInputOk");
    const chart = frameOf(page, { frame: "chart" });
    const clickSpot = async () => {
        const { x, y } = await spotCenter(page);
        await page.mouse.click(x, y);
    };
    for (const attempt of ["cancel", "failure", "download"]) {
        await confirm.waitFor();
        await spotCenter(page);
        await inView(page, confirm);
        await unfinished(page);
        assert.equal(downloads.length, 0);
        if (attempt === "download") break;
        if (attempt === "cancel") await page.keyboard.press("Escape");
        else {
            // Fail one CSV Blob URL creation at the browser boundary. No simulated success event.
            await shell.evaluate(() => {
                const create = URL.createObjectURL;
                URL.createObjectURL = function (blob) {
                    if (!blob.type.startsWith("text/csv")) return create.call(URL, blob);
                    URL.createObjectURL = create;
                    throw new Error("CSV unavailable");
                };
            });
            await clickSpot();
        }
        await confirm.waitFor({ state: "hidden" });
        await page.waitForFunction(() => document.querySelectorAll(".tour-step.done").length === 4);
        await unfinished(page);
        await clickSpot();
        await chart.locator("#exportApply").waitFor();
        await page.waitForFunction(() => document.querySelectorAll(".tour-step.done").length === 5);
        await clickSpot();
    }
    await shell.locator("#quickInputText").fill("samples");
    const [download] = await Promise.all([page.waitForEvent("download"), clickSpot()]);
    assert.equal(download.suggestedFilename(), "samples.csv");
    const csv = await fs.readFile(await download.path(), "utf8");
    const [header, ...samples] = csv
        .replace(/^\uFEFF/, "")
        .trim()
        .split(/\r?\n/);
    assert.equal(header, "time,g_sensor_temp,g_motor_rpm,g_bus_voltage");
    assert(
        samples.length > 0 &&
            samples.some((line) => {
                const cells = line.split(",");
                return (
                    cells.length === 4 &&
                    cells[0] &&
                    cells.slice(1).every((cell) => cell && Number.isFinite(Number(cell)))
                );
            }),
        samples[0]
    );
    assert.equal(downloads.length, 1);
    console.log("CSV download verified:", samples.length, "samples");
}

async function perform(page, step) {
    if (step.target === "#terminalBody") return flash(page, frameOf(page, step));
    if (step.target === "#quickInputOk") return exportSamples(page, frameOf(page, step));
    const { x, y, box } = await spotCenter(page);
    if (step.done === "read") return page.locator(".tour-button.primary").click();
    if (step.done === "hover") {
        await page.mouse.move(x - 12, y);
        return page.mouse.move(x, y);
    }
    if (step.done === "input") {
        const frame = frameOf(page, step);
        if (typeof step.target === "string" && step.target.endsWith("select"))
            return frame.selectOption(step.target, "winusb");
        return drag(page, box, frame, step);
    }
    await page.mouse.click(x, y);
    if (step.target === "#varSearch") {
        const sidebar = frameOf(page, step);
        await sidebar.locator("#varSearch:focus").waitFor();
        await page.keyboard.type("target", { delay: 20 });
        assert.equal(await sidebar.locator("#varSearch").inputValue(), "target");
    }
    if (String(step.target).endsWith(".write-input")) {
        const sidebar = frameOf(page, step);
        await write(page, sidebar.locator(step.target), sidebar);
    }
}

async function walk(browser, url, lang, wanted) {
    const context = await browser.newContext({ viewport: { width, height }, acceptDownloads: true });
    const page = await context.newPage();
    page.setDefaultTimeout(STEP_TIMEOUT);
    const failures = [];
    page.on("pageerror", (error) => failures.push(error.message));
    page.on("console", (message) => {
        if (message.type() === "error") failures.push(message.text());
    });
    await page.goto(url + (lang === "en" ? "en/" : ""));
    await page.locator(".tour-link").click();
    await page.waitForURL("**/demo/");
    let completed = 0;
    for (const [index, chapter] of chapters.entries()) {
        if (wanted.length && !wanted.includes(chapter.id)) continue;
        if (index > 0) {
            if (wanted.length || failures.length) await page.locator(".tour-chapter > button").nth(index).click();
            else await page.locator(".tour-actions .primary").click();
        }
        await page.locator(".tour-chapter").nth(index).locator('[aria-current="step"]').waitFor();
        await page.waitForFunction(() => !document.body.classList.contains("tour-preparing"), null, { timeout: 30000 });
        await page.waitForSelector(".tour-actions", { timeout: 30000 });
        for (const [position, step] of chapter.steps.entries()) {
            const label = `${lang} ${chapter.id} ${position + 1}`;
            try {
                await perform(page, step);
                await page.waitForFunction(
                    (count) => document.querySelectorAll(".tour-chapter.current .tour-step.done").length >= count,
                    position + 1,
                    { timeout: STEP_TIMEOUT }
                );
            } catch (error) {
                failures.push(`${label}: ${error.message.split("\n")[0]}`);
                if (process.env.TOUR_SHOTS) {
                    const name = `${lang}-${width}x${height}-${chapter.id}-${position + 1}.png`;
                    await page.screenshot({ path: path.join(process.env.TOUR_SHOTS, name) });
                }
                break;
            }
            completed++;
        }
        const finished = await page.locator(".tour-chapter.current.done").count();
        if (!finished) failures.push(`${lang} ${chapter.id}: not marked complete`);
        if (await page.locator(".tour-step.skipped").count()) failures.push(`${lang} ${chapter.id}: skipped a step`);
        console.log(`${lang} ${chapter.id}: ${completed} steps completed so far`);
    }
    if (!wanted.length && (chapters.length !== 11 || completed !== 40))
        failures.push(`${lang}: expected 11 chapters with 40 steps`);
    await context.close();
    return failures;
}

withSite(
    async (browser, url) => {
        const options = process.argv.slice(2);
        const lang = options.find((option) => option.startsWith("--lang="))?.slice(7);
        const wanted = options.filter((option) => !option.startsWith("--"));
        if (wanted.some((id) => !chapters.some((chapter) => chapter.id === id))) throw new Error("Unknown chapter");
        const failures = [];
        for (const language of lang ? [lang] : ["zh", "en"])
            failures.push(...(await walk(browser, url, language, wanted)));
        if (failures.length) {
            console.error(failures.join("\n"));
            process.exitCode = 1;
        } else console.log("Tour walked without failures");
    },
    process.argv.includes("--firefox") ? "firefox" : "chromium"
);
