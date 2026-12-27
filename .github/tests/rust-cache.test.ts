// SPDX-License-Identifier: AGPL-3.0-or-later
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

// These archives share space with Gradle. Saving target and the extracted
// build trees in both debug and release displaced the dependencies.
const downloads = ["~/.cargo/registry/cache", "~/.cargo/registry/index", "~/.cargo/git/db", "anki/out/download"];
const prefix = "rust-inputs-v1-${{ runner.os }}-";
const key = prefix + "${{ hashFiles('Cargo.lock', 'anki/Cargo.lock', 'anki/yarn.lock') }}";

for (const [file, readers, writers] of [
    ["build-quick", 2, 2],
    ["build-release", 1, 1],
    ["codeql", 1, 0],
]) {
    test(`${file} caches only Rust downloads under the shared platform key`, () => {
        const workflow = fs.readFileSync(path.join(__dirname, "../workflows", file + ".yml"), "utf8")
            .replaceAll("\r\n", "\n");
        const steps = workflow.split(/^ +- name: /m).filter(step => /^(Restore|Save) Rust Cache/.test(step));
        assert.equal(steps.filter(step => step.startsWith("Restore")).length, readers);
        assert.equal(steps.filter(step => step.startsWith("Save")).length, writers);

        for (const step of steps) {
            const block = step.match(/^ +path: \|\n([\s\S]*?)^ +key: (.+)$/m);
            assert.ok(block, "explicit cache paths and key");
            assert.deepEqual(block[1].trim().split(/\s+/), downloads);

            if (step.startsWith("Restore")) {
                assert.equal(block[2], key);
                assert.equal(step.match(/^ +restore-keys: (.+)$/m)?.[1], prefix);
            } else {
                assert.match(step, /^ +if: .*github\.ref == 'refs\/heads\/master'/m);
                assert.match(block[2], /^\$\{\{ steps\.rust-cache(?:-windows|-unix)?\.outputs\.cache-primary-key \}\}$/);
            }
        }
    });
}
