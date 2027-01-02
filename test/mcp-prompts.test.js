"use strict";

const assert = require("assert");
const { PROMPTS, promptText, listing } = require("../src/mcp/prompts");
const { TOOLS } = require("../src/mcp/tools");
const { scenario } = require("./helpers/scenario");
const toolNames = new Set(TOOLS.map((tool) => tool.name));

scenario("Reference real MCP tools and apply the shared confirmation and failure rules", () => {
    for (const prompt of PROMPTS) {
        const text = promptText(prompt, "Work on the selected target");
        assert.ok(text.startsWith("Task: Work on the selected target"));
        assert.ok(text.includes("wait for explicit approval"));
        assert.ok(text.includes("never auto-retry state-changing calls"));
        assert.ok(prompt.toolset, `${prompt.name} must declare a toolset`);
        const referenced = [...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)];
        assert.ok(referenced.length >= 2, prompt.name);
        for (const [, name] of referenced) assert.ok(toolNames.has(name), `${prompt.name} references ${name}`);
        assert.deepStrictEqual(Object.keys(listing(prompt)), ["name", "title", "description", "arguments"]);
        assert.ok(promptText(prompt).startsWith(`Task: ${prompt.description}`));
    }
});

scenario("Expose all six workflow prompts", () => {
    assert.deepStrictEqual(
        PROMPTS.map((prompt) => prompt.name),
        ["flash", "fault_triage", "variable_debug", "rtt_logging", "rtos_inspect", "cubemx_generate"]
    );
});
