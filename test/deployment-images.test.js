"use strict";
const assert = require("assert");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { scenario } = require("./helpers/scenario");
const { deploymentFixture } = require("./helpers/deployment-fixture");
const { readImage, boundedFile, bytesAt, integer, nonoverlapping } = require("../src/services/deploymentImages");
const { combinedHex } = require("../src/services/deploymentTransaction");

(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "deployment-images-"));
    try {
        const fixture = await deploymentFixture(root);
        await scenario("Separate issue #57 PT_LOAD header bytes from runtime sections and LMA", async () => {
            const image = await readImage(path.join(root, "runtime.elf"));
            assert.strictEqual(image.spans.length, 3);
            assert.strictEqual(image.spans[0].size, 0xb4);
            assert.strictEqual(image.spans[0].data.readUInt32BE(), 0x7f454c46);
            assert.deepStrictEqual(
                image.sections.map((section) => section.name),
                [".isr_vector", ".text", ".data"]
            );
            assert.strictEqual(image.sections[2].address, 0x20000000);
            assert.strictEqual(image.sections[2].loadAddress, 0x24000020);
            assert(bytesAt(image.sections, 0x24000000, 32).equals(fixture.code));
        });
        await scenario("Round-trip noncontiguous image bytes through normalized Intel HEX", async () => {
            const bin = await readImage(path.join(root, "application.bin"), { address: "0x9000fff0" });
            const file = path.join(root, "roundtrip.hex");
            await fs.writeFile(file, combinedHex([bin]));
            const image = await readImage(file);
            assert(bytesAt(image.spans, 0x9000fff0, 40).equals(bin.bytes));
            await fs.writeFile(file, ":00\n");
            await assert.rejects(readImage(file), { code: "DEPLOYMENT_INVALID" });
            await fs.writeFile(file, ":00000001FE\n");
            await assert.rejects(readImage(file), /checksum/);
        });
        await scenario("Reject bounded reads, missing BIN addresses, overflow and overlapping ranges", async () => {
            await assert.rejects(boundedFile(path.join(root, "application.bin"), 4), /budget/);
            await assert.rejects(readImage(path.join(root, "application.bin")), /requires address/);
            await assert.rejects(readImage(path.join(root, "application.bin"), { address: "0xfffffff0" }), /ARM32/);
            for (const value of ["[exit]", "0x1; exit", 1.5, null, "0x100000000"])
                assert.throws(() => integer(value, "address"));
            assert.strictEqual(integer("-0x10", "offset", true), -16);
            assert.throws(
                () =>
                    nonoverlapping([
                        { address: 0, size: 8 },
                        { address: 4, size: 8 }
                    ]),
                /overlap/
            );
            assert.throws(() => bytesAt([], 0, 4), /absent/);
        });
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
    console.log("Deployment image byte and address validation passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
