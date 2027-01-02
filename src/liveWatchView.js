"use strict";
const { STRINGS, t, normalizeLang, jsonForScript } = require("./i18n");
const { DEFAULT_FREQUENCY_HZ, MIN_FREQUENCY_HZ, MAX_FREQUENCY_HZ, normalizeFrequencyHz } = require("./samplingFrequency");
const { loadWebviewAsset, loadWebviewStyles } = require("./webviewTemplate");
const liveWatchCss = loadWebviewStyles("liveWatch");
const liveWatchViewport = loadWebviewAsset("liveWatch", "viewport.js");
const liveWatchRenderer = loadWebviewAsset("liveWatch", "renderer.js");
const liveWatchI18nJson = jsonForScript(STRINGS);
const chartSettingsIcon = `<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
    <path d="M8.53 2.85 L9.69 0.98 11.77 1.84 11.27 3.98
         A5.18 5.18 0 0 1 12.02 4.73 L14.16 4.23 15.02 6.31 13.15 7.47
         A5.18 5.18 0 0 1 13.15 8.53 L15.02 9.69 14.16 11.77 12.02 11.27
         A5.18 5.18 0 0 1 11.27 12.02 L11.77 14.16 9.69 15.02 8.53 13.15
         A5.18 5.18 0 0 1 7.47 13.15 L6.31 15.02 4.23 14.16 4.73 12.02
         A5.18 5.18 0 0 1 3.98 11.27 L1.84 11.77 0.98 9.69 2.85 8.53
         A5.18 5.18 0 0 1 2.85 7.47 L0.98 6.31 1.84 4.23 3.98 4.73
         A5.18 5.18 0 0 1 4.73 3.98 L4.23 1.84 6.31 0.98 7.47 2.85
         A5.18 5.18 0 0 1 8.53 2.85Z"/>
    <circle cx="8" cy="8" r="2.45"/>
</svg>`;
function getLiveWatchContent(cfg, lang) {
    const raw = cfg || {};
    const rawMax = Number(raw.maxFrequencyHz);
    const maxFrequencyHz = Number.isFinite(rawMax) && rawMax >= MIN_FREQUENCY_HZ ? rawMax : MAX_FREQUENCY_HZ;
    const conf = {
        frequencyHz:
            raw.frequencyHz !== undefined
                ? normalizeFrequencyHz(raw.frequencyHz, DEFAULT_FREQUENCY_HZ, maxFrequencyHz)
                : DEFAULT_FREQUENCY_HZ,
        ...(raw.maxFrequencyHz !== undefined ? { maxFrequencyHz } : {}),
        panelId: Math.max(1, Math.floor(Number(raw.panelId) || 1)),
        watchKey: typeof raw.watchKey === "string" ? raw.watchKey : null
    };
    const L = normalizeLang(lang), tr = (k, p) => t(L, k, p), i18nJson = liveWatchI18nJson;
    const samplingHint = (id) => `<div class="sampling-hint" id="${id}" role="note"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><circle cx="8" cy="8" r="6"/><path d="M8 4.5v4"/><circle class="sampling-hint-dot" cx="8" cy="11.5" r=".6"/></svg><span data-i18n="lw.samplingSelectionHint">${tr('lw.samplingSelectionHint')}</span></div>`;
    return `<!doctype html><html lang="${L==='zh'?'zh-CN':'en'}"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';font-src data:;script-src 'unsafe-inline';style-src 'unsafe-inline';">
<title>${tr('lw.title')}</title><style>
${liveWatchCss}
</style></head><body><div class="top"><span class="sr-only" id="status" role="status">${tr('lw.ready')}</span><div class="toolbar">
<div class="group sampling-tools"><i class="status-dot" id="dot" role="img"></i><button class="ghost side-toggle" id="sideToggle" title="${tr('lw.collapsePane')}">‹ ${tr('lw.valuePane')}</button><button id="run">${tr('lw.startSampling')}</button><button id="fftToggle" type="button" class="ghost fft-toggle" aria-pressed="false" aria-controls="fftPane" data-i18n-title="lw.fftToggle" data-i18n-aria="lw.fftToggle" title="${tr('lw.fftToggle')}" aria-label="${tr('lw.fftToggle')}">FFT</button>
<button id="import" class="secondary" data-i18n="lw.importVars">${tr('lw.importVars')}</button><span class="ac-wrap"><input id="addName" role="combobox" aria-autocomplete="list" aria-controls="acResults" aria-describedby="acSamplingHint acChoiceHint" aria-expanded="false" data-i18n-ph="lw.addByName" placeholder="${tr('lw.addByName')}"><div class="ac-dropdown" id="acDrop">${samplingHint("acSamplingHint")}<div id="acChoiceHint" class="ac-choice-hint notice-area" hidden></div><div id="acResults" role="listbox"></div></div></span></div>
<div class="group frequency-tools"><div class="frequency-picker" id="frequencyPicker"><label for="frequency" id="frequencyLabel" data-i18n="lw.targetFrequency">${tr('lw.targetFrequency')}</label><div class="frequency-field" id="frequencyField"><input id="frequency" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" value="${conf.frequencyHz}"${conf.maxFrequencyHz !== undefined ? ` max="${conf.maxFrequencyHz}"` : ""} aria-labelledby="frequencyLabel"><button id="frequencyToggle" class="frequency-toggle" type="button" aria-expanded="false" aria-controls="frequencyPopup" aria-label="${tr('lw.frequencyPresets')}" data-i18n-title="lw.frequencyPresets" title="${tr('lw.frequencyPresets')}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg></button></div><span class="frequency-unit" aria-hidden="true">Hz</span><div class="frequency-popup" id="frequencyPopup" hidden><div class="frequency-slider" id="frequencySlider"><div class="frequency-fill" aria-hidden="true"><canvas class="frequency-motion" id="frequencyMotion"></canvas></div><div class="frequency-ticks" id="frequencyTicks" aria-hidden="true"></div><span class="frequency-thumb" aria-hidden="true"></span><input id="frequencyPreset" type="range" min="0" max="3" step="1" value="0" aria-labelledby="frequencyLabel"></div></div></div></div>
<div class="group history-tools"><button id="freeze" class="ghost">${tr('lw.freeze')}</button><button id="clear" class="ghost" data-i18n="lw.clear">${tr('lw.clear')}</button>
<div class="chart-settings" id="chartSettings"><button class="chart-settings-toggle" id="chartSettingsToggle" type="button" aria-expanded="false" aria-controls="chartSettingsPopup" data-i18n-title="lw.chartSettings" data-i18n-aria="lw.chartSettings" title="${tr('lw.chartSettings')}" aria-label="${tr('lw.chartSettings')}">${chartSettingsIcon}</button><div class="chart-settings-popup" id="chartSettingsPopup" role="group" aria-labelledby="chartSettingsToggle" hidden><label class="chart-settings-option"><span class="chart-settings-text"><span data-i18n="lw.jitterBands">${tr('lw.jitterBands')}</span><small data-i18n="lw.jitterBandsHint">${tr('lw.jitterBandsHint')}</small></span><input type="checkbox" class="switch" role="switch" id="jitterBands" checked></label><label class="chart-settings-option"><span class="chart-settings-text"><span data-i18n="lw.pointerExpandedOnly">${tr('lw.pointerExpandedOnly')}</span><small data-i18n="lw.pointerExpandedOnlyHint">${tr('lw.pointerExpandedOnlyHint')}</small></span><input type="checkbox" class="switch" role="switch" id="pointerExpandedOnly" checked></label>
<div class="chart-settings-option chart-settings-clock" id="samplingClockOption">
    <span class="chart-settings-text">
        <span id="samplingClockLabel" data-i18n="lw.samplingClock">${tr('lw.samplingClock')}</span>
        <span class="chart-settings-clock-value" id="samplingClockValue">${tr('lw.samplingClockPending')}</span>
        <small id="samplingClockHint" data-i18n="lw.samplingClockHint">${tr('lw.samplingClockHint')}</small>
    </span>
    <input type="checkbox" class="switch" role="switch" id="samplingClockAuto" data-i18n-aria="lw.samplingClockAuto" aria-label="${tr('lw.samplingClockAuto')}" data-i18n-title="lw.samplingClockAuto" title="${tr('lw.samplingClockAuto')}" checked>
    <input type="range" class="write-slider" id="samplingClockSlider" min="1000" max="50000" step="1000" value="2000" aria-labelledby="samplingClockLabel" aria-describedby="samplingClockHint" disabled>
</div>
<div class="chart-settings-option chart-settings-background">
    <div class="chart-settings-text">
        <label for="chartBackgroundEnabled" data-i18n="lw.backgroundOption">${tr('lw.backgroundOption')}</label>
        <small id="chartBackgroundHint" data-i18n="lw.backgroundHint">${tr('lw.backgroundHint')}</small>
    </div>
    <input type="checkbox" class="switch" role="switch" id="chartBackgroundEnabled" aria-describedby="chartBackgroundHint" disabled>
    <div class="chart-settings-background-actions">
        <button type="button" class="secondary" id="chartBackgroundImport" data-i18n="lw.backgroundImport">${tr('lw.backgroundImport')}</button>
        <button type="button" class="secondary" id="chartBackgroundRemove" data-i18n="lw.backgroundRemove" disabled>${tr('lw.backgroundRemove')}</button>
    </div>
</div>
</div></div></div></div></div>
<main class="layout" id="layout"><aside class="side" id="valuePane"><div class="side-head" id="panelHandle"><strong data-i18n="lw.currentValues">${tr('lw.currentValues')}</strong><span id="rate">0.0kb/s | 0.0Hz</span><div class="side-actions"><button type="button" class="panel-icon" id="panelMode" aria-pressed="false" title="${tr('lw.panelFloat')}"><svg class="icon-float" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="2"/><rect class="solid" x="6.5" y="6" width="6" height="5" rx="1"/></svg><svg class="icon-dock" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path class="solid" d="M3.5 2.5h2.5v11H3.5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z"/></svg></button><button type="button" class="panel-icon" id="panelClose" title="${tr('lw.panelClose')}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg></button></div></div><div class="notice-area side-notices" id="sideNotice" hidden></div><div class="var-list" id="vars"><div class="empty" data-i18n="lw.varListEmpty">${tr('lw.varListEmpty')}</div></div><div class="float-resize" data-edge="n"></div><div class="float-resize" data-edge="s"></div><div class="float-resize" data-edge="e"></div><div class="float-resize" data-edge="w"></div><div class="float-resize" data-edge="ne"></div><div class="float-resize" data-edge="nw"></div><div class="float-resize" data-edge="sw"></div><div class="float-resize" data-edge="se" id="panelResize" tabindex="0" aria-controls="valuePane" data-i18n-title="lw.panelResizeHint" title="${tr('lw.panelResizeHint')}"></div></aside><div class="side-splitter" id="sideSplitter" role="separator" tabindex="0" aria-controls="valuePane" aria-orientation="vertical" data-i18n-title="lw.splitterHint" title="${tr('lw.splitterHint')}"></div><section class="chart-pane"><div class="chart-wrap" id="chartWrap"><div class="chart-time-pane" id="chartTimePane"><div class="chart-head"><strong data-i18n="lw.history">${tr('lw.history')}</strong><span id="range">—</span><span class="spacer"></span><span id="points">${tr('lw.points',{n:0})}</span><div class="chart-head-actions"><button id="norm" type="button" class="ghost" aria-pressed="false" data-i18n="lw.normalize" data-i18n-title="lw.normalized" title="${tr('lw.normalized')}">${tr('lw.normalize')}</button><button id="export" type="button" class="ghost" data-i18n="lw.exportCsv" data-i18n-title="lw.exportCsvTitle" title="${tr('lw.exportCsvTitle')}">${tr('lw.exportCsv')}</button></div></div><div class="chart-stage" id="chartStage"><canvas id="chart"></canvas><div class="chart-empty" id="chartEmpty" data-i18n="lw.chartEmpty">${tr('lw.chartEmpty')}</div></div><div class="chart-overview" id="chartOverview"><select id="timeWindow" data-i18n-aria="lw.window" aria-label="${tr('lw.window')}"><option value="10" data-i18n="lw.sec10">${tr('lw.sec10')}</option><option value="30" selected data-i18n="lw.sec30">${tr('lw.sec30')}</option><option value="60" data-i18n="lw.sec60">${tr('lw.sec60')}</option><option value="0" data-i18n="lw.all">${tr('lw.all')}</option><option value="custom" data-i18n="lw.windowCustom" hidden>${tr('lw.windowCustom')}</option></select><div class="range-timeline chart-timeline" id="chartTimeline" data-i18n-title="lw.chartTimelineHint" title="${tr('lw.chartTimelineHint')}"><div class="range-fill chart-range-fill" id="chartRangeFill"></div><div class="chart-timeline-labels"><span id="chartAxisStart">00:00</span><span id="chartAxisEnd">00:00</span></div><input type="range" id="chartFromRange" min="0" max="1" value="0" aria-label="${tr('lw.chartFrom')}"><input type="range" id="chartToRange" min="0" max="1" value="1" aria-label="${tr('lw.chartTo')}"></div></div></div>
<div id="fftSplitter" role="separator" aria-orientation="horizontal" aria-controls="fftPane" tabindex="0" data-i18n-title="lw.fftSplit" data-i18n-aria="lw.fftSplit" hidden></div>
<section id="fftPane" hidden>
<div class="fft-head">
<strong class="fft-title">FFT</strong>
<div class="fft-quick">
<div class="fft-seg" id="fftYMode" role="group" data-i18n-title="lw.fftUnit" data-i18n-aria="lw.fftUnit" title="${tr('lw.fftUnit')}" aria-label="${tr('lw.fftUnit')}"><button type="button" data-value="db" aria-pressed="true">dB</button><button type="button" data-value="dbc" aria-pressed="false">dBc</button><button type="button" data-value="psd" aria-pressed="false">PSD</button><button type="button" data-value="linear" aria-pressed="false" data-i18n="lw.fftPeak">${tr('lw.fftPeak')}</button><button type="button" data-value="rms" aria-pressed="false">RMS</button></div>
<div class="fft-seg" id="fftXScale" role="group" data-i18n-title="lw.fftScale" data-i18n-aria="lw.fftScale" title="${tr('lw.fftScale')}" aria-label="${tr('lw.fftScale')}"><button type="button" data-value="linear" aria-pressed="true" data-i18n="lw.fftLin">${tr('lw.fftLin')}</button><button type="button" data-value="log" aria-pressed="false" data-i18n="lw.fftLog">${tr('lw.fftLog')}</button></div>
</div>
<button type="button" class="fft-focus-btn" id="fftFocusBtn" aria-haspopup="listbox" aria-expanded="false" aria-controls="fftFocusPopup" data-i18n-title="lw.fftFocusChannel" data-i18n-aria="lw.fftFocusChannel" title="${tr('lw.fftFocusChannel')}" aria-label="${tr('lw.fftFocusChannel')}" hidden><span class="fft-focus-dot" aria-hidden="true"></span><span class="fft-focus-name"></span><svg class="fft-focus-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg></button>
<div id="fftActiveChips" class="fft-active-chips" role="group" data-i18n-aria="lw.fftActiveModes" aria-label="${tr('lw.fftActiveModes')}" hidden></div>
<div class="fft-actions">
<button type="button" class="ghost" id="fftExport" data-i18n="lw.exportCsv" data-i18n-title="lw.fftExportTitle" title="${tr('lw.fftExportTitle')}" disabled>${tr('lw.exportCsv')}</button>
<button type="button" class="ghost" id="fftMaximize" aria-pressed="false">${tr('lw.fftMax')}</button>
<button type="button" class="fft-icon-btn fft-settings-btn" id="fftSettingsToggle" aria-expanded="false" aria-controls="fftSettingsPopup" data-i18n-title="lw.fftSettings" data-i18n-aria="lw.fftSettings" title="${tr('lw.fftSettings')}" aria-label="${tr('lw.fftSettings')}">${chartSettingsIcon}</button>
</div>
</div>
<div id="fftStage" class="fft-stage">
<canvas id="fftCanvas" tabindex="0" data-i18n-aria="lw.fftCanvasAria" aria-label="${tr('lw.fftCanvasAria')}"></canvas>
<div id="fftEmpty" role="status"></div>
<div id="fftTooltip" class="fft-tooltip" hidden></div>
</div>
<div class="fft-telemetry">
<div id="fftMarkerHud" class="fft-marker-hud" hidden></div>
<span id="fftSummary" class="fft-summary"></span>
<div id="fftWarnings" class="fft-warnings" role="status" data-i18n-aria="lw.fftWarningsLabel" aria-label="${tr('lw.fftWarningsLabel')}" hidden></div>
</div>
</section></div></section></main>
<div class="fft-focus-popup" id="fftFocusPopup" role="listbox" aria-labelledby="fftFocusBtn" hidden></div>
<div class="fft-settings-popup" id="fftSettingsPopup" role="dialog" aria-labelledby="fftSettingsToggle" hidden>
<div class="fft-settings-section"><div class="fft-settings-heading" data-i18n="lw.fftSectionAnalysis">${tr('lw.fftSectionAnalysis')}</div>
<div class="fft-settings-row"><label for="fftSource" data-i18n="lw.fftSource">${tr('lw.fftSource')}</label><select id="fftSource" data-i18n-aria="lw.fftSource" aria-label="${tr('lw.fftSource')}"><option value="viewport" data-i18n="lw.fftViewport">${tr('lw.fftViewport')}</option><option value="latest" data-i18n="lw.fftLatest">${tr('lw.fftLatest')}</option></select></div>
<div class="fft-settings-row"><label for="fftSize" data-i18n="lw.fftSize">${tr('lw.fftSize')}</label><select id="fftSize" data-i18n-aria="lw.fftSize" aria-label="${tr('lw.fftSize')}"><option value="auto" data-i18n="lw.fftAuto">${tr('lw.fftAuto')}</option><option value="256">256</option><option value="512">512</option><option value="1024">1024</option><option value="2048">2048</option><option value="4096">4096</option><option value="8192">8192</option><option value="16384">16384</option><option value="32768">32768</option><option value="65536">65536</option></select></div>
<div class="fft-settings-row"><label for="fftWindow" data-i18n="lw.fftWindow">${tr('lw.fftWindow')}</label><select id="fftWindow" data-i18n-aria="lw.fftWindow" aria-label="${tr('lw.fftWindow')}"><option value="hann">Hann</option><option value="hamming">Hamming</option><option value="blackman">Blackman</option><option value="blackmanharris">Blackman-Harris</option><option value="flattop">Flat top</option><option value="rect" data-i18n="lw.fftRect">${tr('lw.fftRect')}</option></select></div>
<label class="fft-settings-switch"><span data-i18n="lw.fftDc">${tr('lw.fftDc')}</span><input type="checkbox" class="switch" role="switch" id="fftRemoveDc" checked></label>
</div>
<div class="fft-settings-section"><div class="fft-settings-heading" data-i18n="lw.fftSectionTrace">${tr('lw.fftSectionTrace')}</div>
<div class="fft-settings-row"><label for="fftPeakHold" data-i18n="lw.fftPeakHold">${tr('lw.fftPeakHold')}</label><div class="fft-settings-inline"><select id="fftPeakHold" data-i18n-aria="lw.fftPeakHold" aria-label="${tr('lw.fftPeakHold')}"><option value="off" data-i18n="lw.fftHoldOff">${tr('lw.fftHoldOff')}</option><option value="hold" data-i18n="lw.fftHoldKeep">${tr('lw.fftHoldKeep')}</option><option value="decay" data-i18n="lw.fftHoldDecay">${tr('lw.fftHoldDecay')}</option></select><button type="button" class="secondary fft-clear-hold" id="fftClearHold" data-i18n="lw.fftHoldClear" disabled>${tr('lw.fftHoldClear')}</button></div></div>
<div class="fft-settings-row"><label for="fftAverage" data-i18n="lw.fftAverage">${tr('lw.fftAverage')}</label><select id="fftAverage" data-i18n-aria="lw.fftAverage" aria-label="${tr('lw.fftAverage')}"><option value="1" data-i18n="lw.fftAvgOff">${tr('lw.fftAvgOff')}</option><option value="4">4×</option><option value="8">8×</option><option value="16">16×</option></select></div>
<label class="fft-settings-switch" data-i18n-title="lw.fftWelchHint" title="${tr('lw.fftWelchHint')}"><span data-i18n="lw.fftWelch">${tr('lw.fftWelch')}</span><input type="checkbox" class="switch" role="switch" id="fftWelch"></label>
</div>
<div class="fft-settings-section"><div class="fft-settings-heading" data-i18n="lw.fftSectionOverlay">${tr('lw.fftSectionOverlay')}</div>
<label class="fft-settings-switch"><span data-i18n="lw.fftShowPeaks">${tr('lw.fftShowPeaks')}</span><input type="checkbox" class="switch" role="switch" id="fftShowPeaks" checked></label>
<label class="fft-settings-switch"><span data-i18n="lw.fftSnapPeak">${tr('lw.fftSnapPeak')}</span><input type="checkbox" class="switch" role="switch" id="fftSnapPeak" checked></label>
<label class="fft-settings-switch"><span data-i18n="lw.fftHarmonics">${tr('lw.fftHarmonics')}</span><input type="checkbox" class="switch" role="switch" id="fftHarmonics"></label>
<label class="fft-settings-switch"><span data-i18n="lw.fftShowGate">${tr('lw.fftShowGate')}</span><input type="checkbox" class="switch" role="switch" id="fftShowGate" checked></label>
</div>
</div>
<div class="overlay hidden" id="overlay"><div class="panel"><h3 data-i18n="lw.importTitle">${tr('lw.importTitle')}</h3><div class="import-filter"><div class="filter-wrap"><input id="impFilter" data-i18n-ph="lw.filterVars" placeholder="${tr('lw.filterVars')}"><button class="filter-clear" id="impFilterClear" type="button" data-i18n-title="lw.clearFilter" title="${tr('lw.clearFilter')}" aria-label="${tr('lw.clearFilter')}">×</button></div><button class="secondary" id="impUserOnly" type="button" data-i18n="sb.userVarsOnly" data-i18n-title="sb.userVarsOnlyTitle" title="${tr('sb.userVarsOnlyTitle')}" aria-pressed="false">${tr('sb.userVarsOnly')}</button></div>${samplingHint("impSamplingHint")}<div class="imp-meta" id="impCount"></div><div class="import-notices"><div class="notice-area" id="importDiagnostics" hidden></div><div class="notice-area" id="lwNotice" hidden></div></div><div class="imp-list" id="impList"></div><div class="right"><button class="secondary" id="impCancel" data-i18n="lw.cancel">${tr('lw.cancel')}</button><button id="impAdd" data-i18n="lw.importSelected">${tr('lw.importSelected')}</button></div></div></div>
<div class="overlay hidden" id="exportOverlay" role="dialog" aria-modal="true" aria-labelledby="exportTitle"><div class="panel export-panel"><h3 id="exportTitle" data-i18n="lw.exportTitle">${tr('lw.exportTitle')}</h3><div class="export-filename"><input type="text" id="exportFileName" maxlength="180" aria-label="${tr('lw.exportFileName')}" data-i18n-aria="lw.exportFileName"><span>.csv</span></div><div class="export-series-heading"><div class="export-label" id="exportSeriesLabel" data-i18n="lw.exportSeries">${tr('lw.exportSeries')}</div><div class="export-series-actions" role="group" aria-labelledby="exportSeriesLabel"><button type="button" id="exportFocus" data-i18n="lw.fftOnlyFocus" hidden>${tr('lw.fftOnlyFocus')}</button><button type="button" id="exportSelectAll" data-i18n="lw.exportSelectAll">${tr('lw.exportSelectAll')}</button><button type="button" id="exportInvert" data-i18n="lw.exportInvert">${tr('lw.exportInvert')}</button></div></div><input type="search" id="exportSearch" class="export-search" placeholder="${tr('lw.exportSearch')}" data-i18n-ph="lw.exportSearch" aria-label="${tr('lw.exportSearch')}" data-i18n-aria="lw.exportSearch"><div class="export-series" id="exportSeries"></div><div class="export-custom" id="exportCustom"><div class="export-timeline-title" data-i18n="lw.exportTimeline">${tr('lw.exportTimeline')}</div><div class="export-axis-labels"><span id="exportAxisStart">00:00</span><span id="exportAxisEnd">00:00</span></div><div class="range-timeline export-timeline"><div class="range-fill export-range-fill" id="exportRangeFill"></div><input type="range" id="exportFromRange" min="0" max="1" value="0" aria-label="${tr('lw.exportFrom')}"><input type="range" id="exportToRange" min="0" max="1" value="1" aria-label="${tr('lw.exportTo')}"></div><div class="export-selection" id="exportSelection"></div></div>
<div class="export-custom" id="exportSpectrum" hidden>
<div class="fft-export-row">
<label><span data-i18n="lw.fftExportRange">${tr('lw.fftExportRange')}</span>
<select id="exportFrequency"><option value="all" data-i18n="lw.fftFullBand">${tr('lw.fftFullBand')}</option><option value="visible" data-i18n="lw.fftViewport">${tr('lw.fftViewport')}</option></select></label>
<label><span data-i18n="lw.fftUnit">${tr('lw.fftUnit')}</span>
<select id="exportUnit"><option value="db">dB</option><option value="dbc">dBc</option><option value="psd">PSD (dB/Hz)</option><option value="linear" data-i18n="lw.fftPeak">${tr('lw.fftPeak')}</option><option value="rms">RMS</option></select></label>
</div>
<div class="fft-export-row">
<label><input type="checkbox" id="exportParameters"><span data-i18n="lw.fftParameters">${tr('lw.fftParameters')}</span></label>
<label><input type="checkbox" id="exportHold"><span data-i18n="lw.fftExportHold">${tr('lw.fftExportHold')}</span></label>
</div></div>
<div class="notice-area" id="exportWarn" hidden></div><div class="right"><button class="secondary" id="exportCancel" data-i18n="lw.cancel">${tr('lw.cancel')}</button><button id="exportApply" data-i18n="lw.exportSave">${tr('lw.exportSave')}</button></div></div></div>
<script>window.__CFG__=${jsonForScript(conf)};window.__LANG__=${jsonForScript(L)};window.__I18N__=${i18nJson};</script><script>
${liveWatchViewport}
</script><script>
${liveWatchRenderer}
</script></body></html>`;
}
module.exports = { getLiveWatchContent };
