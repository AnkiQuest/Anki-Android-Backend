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
const visibilityStep = workflow.match(/^ {6}- name: Wait for Maven Central\n((?: {8,}.*\n|\n)+)/m)?.[1];
const visibility = visibilityStep?.match(/^ {8}run: \|\n((?: {10,}.*\n|\n)+)/m)?.[1]
    .replace(/^ {10}/gm, "");
const VERSION = "0.1.77-anki26.11-ankiquest.99";
const COORDINATES = [
    "ankiquest-backend-android",
    "ankiquest-backend-core",
    "ankiquest-android-backend-testing",
];

test("extract the actual release decision step", () => {
    assert.ok(detector, "the version job must have an executable decision step");
    assert.match(detector, /gradle\.properties/);
    assert.match(detector, /GITHUB_OUTPUT/);
});

// Fake both remote commands. No credential, repository, or network is needed.
const gitStub = `#!/bin/sh
set -eu
[ "$#" -eq 5 ] && [ "$1" = ls-remote ] && [ "$2" = --exit-code ] && [ "$3" = --tags ] && [ "$4" = origin ] && [ "$5" = "refs/tags/v$VERSION" ] || exit 99
printf '%s\\n' tag >> "$CALLS"
case "$TAG" in
    present) printf '0000000000000000000000000000000000000001\\trefs/tags/v%s\\n' "$VERSION" ;;
    absent) exit 2 ;;
    unavailable) exit 128 ;;
    *) exit 99 ;;
esac
`;

const curlStub = `#!/bin/sh
set -eu
url=
write_status=no
fail=no
for arg in "$@"; do
    case "$arg" in
        https://*) url="$arg" ;;
        -w|--write-out) write_status=yes ;;
        --fail|--fail-with-body|-*f*) fail=yes ;;
    esac
done
case "$url" in
    */ankiquest-backend-android/"$VERSION"/ankiquest-backend-android-"$VERSION".pom) id=ankiquest-backend-android; status="$ANDROID" ;;
    */ankiquest-backend-core/"$VERSION"/ankiquest-backend-core-"$VERSION".pom) id=ankiquest-backend-core; status="$CORE" ;;
    */ankiquest-android-backend-testing/"$VERSION"/ankiquest-android-backend-testing-"$VERSION".pom) id=ankiquest-android-backend-testing; status="$TESTING" ;;
    *) exit 99 ;;
esac
if [ "$status" = delayed ]; then
    status=404
    if grep -Fqx "$id" "$CALLS"; then status=200; fi
fi
printf '%s\\n' "$id" >> "$CALLS"
if [ "$status" = network ]; then
    [ "$write_status" = no ] || printf 000
    exit 7
fi
[ "$write_status" = no ] || printf '%s' "$status"
if [ "$fail" = yes ] && [ "$status" -ge 400 ]; then exit 22; fi
`;

function decide({ tag = "absent", android = "404", core = "404", testing = "404",
    ref = "refs/heads/master" } = {}, step = detector) {
    assert.ok(step, "workflow step not found");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backend-publish-test-"));
    try {
        const bin = path.join(dir, "bin");
        fs.mkdirSync(bin);
        fs.writeFileSync(path.join(bin, "git"), gitStub, { mode: 0o700 });
        fs.writeFileSync(path.join(bin, "curl"), curlStub, { mode: 0o700 });
        fs.writeFileSync(path.join(bin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
        fs.writeFileSync(path.join(dir, "gradle.properties"), `VERSION_NAME=${VERSION}\n`);
        const output = path.join(dir, "output");
        const calls = path.join(dir, "calls");
        fs.writeFileSync(output, "");
        fs.writeFileSync(calls, "");
        const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step], {
            cwd: dir,
            env: {
                PATH: bin + path.delimiter + "/usr/bin:/bin",
                REF: ref,
                GITHUB_OUTPUT: output,
                CALLS: calls,
                VERSION,
                TAG: tag,
                ANDROID: android,
                CORE: core,
                TESTING: testing,
            },
            encoding: "utf8",
            timeout: 5000,
        });
        assert.ifError(result.error);
        assert.equal(result.signal, null);
        return {
            status: result.status,
            output: fs.readFileSync(output, "utf8"),
            calls: fs.readFileSync(calls, "utf8").trim().split("\n").filter(Boolean),
            diagnostic: result.stdout + result.stderr,
        };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}
function completeObservation(result) {
    assert.deepEqual(result.calls.slice().sort(), ["tag", ...COORDINATES].sort());
}
function refused(result) {
    assert.notEqual(result.status, 0, result.diagnostic);
    assert.doesNotMatch(result.output, /^publish=true$/m);
}

test("all artifacts and tag absent: publish once", () => {
    const result = decide();
    assert.equal(result.status, 0, result.diagnostic);
    assert.match(result.output, /^publish=true$/m);
    completeObservation(result);
});
test("all artifacts and tag present: skip publication", () => {
    const result = decide({ tag: "present", android: "200", core: "200", testing: "200" });
    assert.equal(result.status, 0, result.diagnostic);
    assert.match(result.output, /^publish=false$/m);
    completeObservation(result);
});
for (const [label, fixture] of [
    ["core and Android present without testing", { android: "200", core: "200" }],
    ["only testing present", { testing: "200" }],
    ["only core present", { core: "200" }],
    ["tag present and all POMs absent", { tag: "present" }],
    ["tag present and testing POM absent", { tag: "present", android: "200", core: "200" }],
    ["untagged complete publication", { android: "200", core: "200", testing: "200" }],
    ["tag query unavailable", { tag: "unavailable" }],
    ["Android POM throttled", { android: "429" }],
    ["unexpected redirect", { android: "301" }],
    ["forbidden POM", { core: "403" }],
    ["core POM server error", { core: "503" }],
    ["testing POM network error", { testing: "network" }],
    ["present tag with unknown artifact status", { tag: "present", android: "network", core: "200", testing: "200" }],
]) {
    test(`${label}: require recovery, never publish`, () => refused(decide(fixture)));
}
for (const ref of ["refs/heads/another-branch", "refs/pull/42/merge", "refs/heads/gh-readonly-queue/master/pr-42"]) {
    test(`${ref}: skip without a remote lookup`, () => {
        const result = decide({ ref, tag: "unavailable", android: "network", core: "network", testing: "network" });
        assert.equal(result.status, 0, result.diagnostic);
        assert.match(result.output, /^publish=false$/m);
        assert.deepEqual(result.calls, []);
    });
}

test("wait for Maven visibility before tagging or notifying Infra", () => {
    const job = workflow.slice(workflow.indexOf("\n  tag:\n"));
    const wait = job.indexOf("- name: Wait for Maven Central");
    assert.ok(visibility, "missing Maven visibility check");
    assert.match(visibilityStep, /timeout-minutes: 12/);
    assert.ok(wait > 0 && wait < job.indexOf("git tag "));
    assert.ok(job.indexOf("git tag ") < job.indexOf("gh api repos/AnkiQuest/Infra/dispatches"));
    assert.doesNotMatch(visibilityStep, /continue-on-error|GH_TOKEN|secrets\./);
});

function observePublication(testing) {
    assert.ok(visibility);
    return decide({ android: "200", core: "200", testing }, visibility);
}

test("all modules appear immediately", () => {
    const result = observePublication("200");
    assert.equal(result.status, 0, result.diagnostic);
    assert.deepEqual(result.calls, COORDINATES);
});
test("testing becomes visible after Android and core", () => {
    const result = observePublication("delayed");
    assert.equal(result.status, 0, result.diagnostic);
    assert.deepEqual(result.calls, [...COORDINATES, ...COORDINATES]);
});
test("a missing testing POM exhausts the bounded wait", () => {
    const result = observePublication("404");
    refused(result);
    assert.equal(result.calls.length, 20 * COORDINATES.length);
    assert.match(result.diagnostic, /retry the tag job/i);
});
for (const status of ["301", "403", "network", "503"]) {
    test(`unverified publication (${status}) stops before tagging`, () => {
        const result = observePublication(status);
        refused(result);
        assert.deepEqual(result.calls, COORDINATES);
    });
}
