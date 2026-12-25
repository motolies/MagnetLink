import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { cleanArtifacts } from "./artifacts.mjs";
import { finalizeRelease } from "./release.mjs";

// 실제 캐시나 인증서에 접근하지 않도록 테스트마다 별도 폴더를 구성한다.
function fixture(t) {
	const root = fs.mkdtempSync(path.resolve(".artifacts-test-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	function profile(name) {
		const dir = path.join(root, name);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, ".cargo-lock"), "");
		return dir;
	}
	return { root, profile };
}

test("미리보기는 보존하고 게시 성공 후에는 지정된 Cargo 출력만 정리", (t) => {
	const { root, profile } = fixture(t);
	const caches = [
		"target/prod/release",
		"target/dev/debug",
		"src-tauri/target/debug",
	].map(profile);
	const protectedDirs = [
		"signing",
		"release/v0.1.0",
		"target/other",
		"dist",
	].map(profile);
	const stage = profile("stage");
	const output = path.join(root, "release/v0.1.1");
	cleanArtifacts({ root, dryRun: true });
	assert(caches.every((dir) => fs.existsSync(dir)));
	finalizeRelease(stage, output, false, () => cleanArtifacts({ root }));
	assert(caches.every((dir) => !fs.existsSync(dir)));
	assert([...protectedDirs, output].every((dir) => fs.existsSync(dir)));
});

test("심볼릭 링크와 Cargo 표시가 없는 경로는 보존", (t) => {
	const { root, profile } = fixture(t);
	const actual = profile("signing/debug");
	fs.mkdirSync(path.join(root, "target/prod/release"), { recursive: true });
	fs.symlinkSync(path.dirname(actual), path.join(root, "target/dev"));
	cleanArtifacts({ root });
	assert(fs.existsSync(actual));
	assert(fs.existsSync(path.join(root, "target/prod/release")));
});

test("게시 실패와 보존 옵션에서는 정리하지 않고 정리 실패는 경고만 출력", (t) => {
	const { root, profile } = fixture(t);
	const clean = t.mock.fn(() => {
		throw new Error("정리 실패");
	});
	const warn = t.mock.method(console, "warn", () => {});
	const output = path.join(root, "output");
	assert.throws(
		() => finalizeRelease(path.join(root, "missing"), output, false, clean),
		/ENOENT/,
	);
	finalizeRelease(profile("stage"), output, true, clean);
	assert.equal(clean.mock.callCount(), 0);
	const next = path.join(root, "next");
	finalizeRelease(profile("new"), next, false, clean);
	assert(fs.existsSync(next));
	assert.equal(warn.mock.callCount(), 1);
});

test("다른 프로세스가 Cargo 잠금을 유지하는 동안 정리를 건너뛴다", async (t) => {
	const { root, profile } = fixture(t);
	const dir = profile("target/dev/release");
	fs.writeFileSync(path.join(dir, ".cargo-build-lock"), "");
	const holder = spawn(
		"/usr/bin/lockf",
		["-k", "-n", ".cargo-build-lock", "/bin/sh", "-c", "echo ready; read line"],
		{ cwd: dir },
	);
	t.after(() => holder.stdin.end());
	const exit = once(holder, "exit");
	const ready = await Promise.race([once(holder.stdout, "data"), exit]);
	assert.equal(String(ready[0]).trim(), "ready");
	cleanArtifacts({ root });
	assert(fs.existsSync(dir));
	holder.stdin.end("done\n");
	assert.equal((await exit)[0], 0);
	cleanArtifacts({ root });
	assert(!fs.existsSync(dir));
});
