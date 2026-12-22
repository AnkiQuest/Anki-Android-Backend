// SPDX-License-Identifier: AGPL-3.0-or-later
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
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

function decide(tag, ref = "refs/heads/master", publish = "true", event = "push") {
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
                EVENT: event,
                PUBLISH_ENABLED: publish,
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

for (const publish of ["", "false", "0", "TRUE", "True", "true "]) {
    test(`master publication opt-in ${JSON.stringify(publish)}: skip without remote lookup`, () => {
        const result = decide("unavailable", "refs/heads/master", publish);
        assert.equal(result.status, 0, result.diagnostic);
        assert.equal(result.output, `version=${VERSION}\nrelease=false\n`);
        assert.equal(result.calls, "");
    });
}

for (const event of ["pull_request", "merge_group", "pull_request_target", "repository_dispatch"]) {
    test(`master ${event}: never publish even with opt-in`, () => {
        const result = decide("unavailable", "refs/heads/master", "true", event);
        assert.equal(result.status, 0, result.diagnostic);
        assert.equal(result.output, `version=${VERSION}\nrelease=false\n`);
        assert.equal(result.calls, "");
    });
}

for (const event of ["push", "schedule", "workflow_dispatch"]) {
    test(`master ${event} with opt-in: existing release decision`, () => {
        const result = decide("absent", "refs/heads/master", "true", event);
        assert.equal(result.status, 0, result.diagnostic);
        assert.equal(result.output, `version=${VERSION}\nrelease=true\n`);
        assert.equal(result.calls, "tag\n");
    });
}

const stageStep = workflow.match(/^ {6}- name: Stage the release\n((?: {8,}.*\n|\n)+)/m)?.[1];
const stager = stageStep?.match(/^ {8}run: \|\n((?: {10,}.*\n|\n)+)/m)?.[1]
    .replace(/^ {10}/gm, "");

// Runs the staging step on a Maven folder like Gradle's; `damage` edits it first.
function stage(damage = (_folder) => {}) {
    assert.ok(stager, "the build job must have an executable staging step");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backend-stage-test-"));
    try {
        for (const [module, extension] of [
            ["ankiquest-backend-android", "aar"],
            ["ankiquest-backend-core", "jar"],
            ["ankiquest-android-backend-testing", "jar"],
        ]) {
            const folder = path.join(dir, "maven/org/ankiquest", module, VERSION);
            fs.mkdirSync(folder, { recursive: true });
            const files = [`.${extension}`, "-sources.jar"].map((suffix) => {
                const url = `${module}-${VERSION}${suffix}`;
                fs.writeFileSync(path.join(folder, url), url);
                return { url, size: url.length, sha256: createHash("sha256").update(url).digest("hex") };
            });
            const variants = [{ files: [files[0]] }, { files }, { name: "without files" }];
            fs.writeFileSync(path.join(folder, `${module}-${VERSION}.module`), JSON.stringify({ variants }));
            fs.writeFileSync(path.join(folder, `${module}-${VERSION}.pom`), "pom");
        }
        damage((module, suffix) => path.join(dir, "maven/org/ankiquest", module, VERSION, `${module}-${VERSION}${suffix}`));
        fs.writeFileSync(path.join(dir, "gradlew"), "#!/bin/sh\n", { mode: 0o700 });
        const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", stager], {
            cwd: dir,
            env: { ...process.env, RUNNER_TEMP: dir, VERSION },
            encoding: "utf8",
        });
        assert.ifError(result.error);
        const sums = path.join(dir, "release/SHA256SUMS");
        return {
            status: result.status,
            diagnostic: result.stdout + result.stderr,
            sums: fs.existsSync(sums) ? fs.readFileSync(sums, "utf8").trim().split("\n") : [],
        };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test("stage every file the metadata declares", () => {
    const result = stage();
    assert.equal(result.status, 0, result.diagnostic);
    assert.equal(result.sums.length, 12);
    assert.equal(result.sums.filter((line) => line.endsWith("-sources.jar")).length, 3);
});

const CORE = "ankiquest-backend-core";
for (const [problem, damage] of [
    ["a declared file is missing", (file) => fs.rmSync(file(CORE, "-sources.jar"))],
    ["a declared file has other bytes", (file) => fs.appendFileSync(file(CORE, "-sources.jar"), "x")],
    ["the metadata does not declare the library", (file) =>
        fs.writeFileSync(file(CORE, ".module"), JSON.stringify({ variants: [{ files: [] }] }))],
    ["a module has no metadata", (file) => fs.rmSync(file(CORE, ".module"))],
]) {
    test(`stage nothing when ${problem}`, () => {
        const result = stage(damage);
        assert.notEqual(result.status, 0, result.diagnostic);
        assert.deepEqual(result.sums, []);
    });
}

test("only the release job can write, and only when a release is due", () => {
    const [before, release] = workflow.split("\n  release:\n");
    assert.ok(release, "missing release job");
    assert.match(release, /^ {4}if: needs\.version\.outputs\.release == 'true' && github\.ref == 'refs\/heads\/master' && \(github\.event_name == 'push' \|\| github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'\) && vars\.ANKIQUEST_PUBLICATION_ENABLED == 'true'$/m);
    assert.match(release, /^ {6}contents: write/m);
    assert.doesNotMatch(before, /: write/);
});
