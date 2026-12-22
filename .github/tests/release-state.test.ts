// SPDX-License-Identifier: AGPL-3.0-or-later
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { spawnSync } = require("node:child_process");

const workflow = fs.readFileSync(
    path.join(__dirname, "../workflows/build-release.yml"), "utf8",
).replaceAll("\r\n", "\n");
const readStep = workflow.match(/^ {6}- id: read\n((?: {8,}.*\n|\n)+)/m)?.[1];
const detector = readStep?.match(/^ {8}run: \|\n((?: {10,}.*\n|\n)+)/m)?.[1]
    .replace(/^ {10}/gm, "");
const VERSION = "0.1.77-anki26.11-ankiquest.99";

// Fake the remote tag listing. No credential, repository, or network is needed.
const gitStub = `#!/bin/sh
set -eu
[ "$*" = "ls-remote --exit-code --tags origin refs/tags/v$VERSION" ] || exit 99
echo tag >> "$CALLS"
case "$TAG" in
    present) echo "0000000000000000000000000000000000000001 refs/tags/v$VERSION" ;;
    absent) exit 2 ;;
    unavailable) exit 128 ;;
    *) exit 99 ;;
esac
`;

function decide(tag, ref = "refs/heads/master") {
    assert.ok(detector, "the version job must have an executable decision step");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backend-release-test-"));
    try {
        const bin = path.join(dir, "bin");
        fs.mkdirSync(bin);
        fs.writeFileSync(path.join(bin, "git"), gitStub, { mode: 0o700 });
        fs.writeFileSync(path.join(dir, "gradle.properties"), `VERSION_NAME=${VERSION}\n`);
        const output = path.join(dir, "output");
        const calls = path.join(dir, "calls");
        fs.writeFileSync(output, "");
        fs.writeFileSync(calls, "");
        const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", detector], {
            cwd: dir,
            env: {
                PATH: bin + path.delimiter + "/usr/bin:/bin",
                REF: ref,
                GITHUB_OUTPUT: output,
                CALLS: calls,
                VERSION,
                TAG: tag,
            },
            encoding: "utf8",
            timeout: 5000,
        });
        assert.ifError(result.error);
        assert.equal(result.signal, null);
        return {
            status: result.status,
            output: fs.readFileSync(output, "utf8"),
            calls: fs.readFileSync(calls, "utf8"),
            diagnostic: result.stdout + result.stderr,
        };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

for (const [tag, release] of [["absent", "true"], ["present", "false"]]) {
    test(`tag ${tag}: release=${release}`, () => {
        const result = decide(tag);
        assert.equal(result.status, 0, result.diagnostic);
        assert.equal(result.output, `version=${VERSION}\nrelease=${release}\n`);
        assert.equal(result.calls, "tag\n");
    });
}

test("tag listing unavailable: fail, never release", () => {
    const result = decide("unavailable");
    assert.notEqual(result.status, 0, result.diagnostic);
    assert.doesNotMatch(result.output, /^release=/m);
});

for (const ref of ["refs/heads/another-branch", "refs/pull/42/merge", "refs/heads/gh-readonly-queue/master/pr-42"]) {
    test(`${ref}: skip without a remote lookup`, () => {
        const result = decide("unavailable", ref);
        assert.equal(result.status, 0, result.diagnostic);
        assert.match(result.output, /^release=false$/m);
        assert.equal(result.calls, "");
    });
}

test("only the release job can write, and only when a release is due", () => {
    const [before, release] = workflow.split("\n  release:\n");
    assert.ok(release, "missing release job");
    assert.match(release, /^ {4}if: needs\.version\.outputs\.release == 'true'$/m);
    assert.match(release, /^ {6}contents: write/m);
    assert.doesNotMatch(before, /: write/);
});
