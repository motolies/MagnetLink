import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	buildEnvironment,
	checkIdentity,
	checkReleaseEnvironment,
	checkTag,
	githubRepository,
	officialPlist,
	publishRelease,
	verifyApp,
	verifyUpdaterArchive,
	versions,
} from "./release.mjs";

test("앱 버전 일치와 잘못된 버전 거절", () => {
	assert.match(versions(), /^\d+\.\d+\.\d+$/);
	for (const v of ["v1.0.0", "1.2", "1.02.0", "../"])
		assert.throws(() => versions(v));
});

test("현재 버전의 단일 annotated tag만 허용", () => {
	const read = (tags, type) =>
		checkTag((_, [action]) => (action === "tag" ? tags : type), ".", "1.0.0");
	assert.equal(read("v1.0.0", "tag"), "v1.0.0");
	assert.throws(() => read("v1.0.0", "commit"));
	assert.throws(() => read("v1.0.0\nv2.0.0", "tag"));
	assert.throws(() => read("v1.0.1", "tag"));
});

test("지문이 다른 키체인 거절", () => {
	assert.throws(
		() =>
			checkIdentity(
				() =>
					JSON.stringify({
						status: "ready",
						commonName: "motolies",
						sha1: "invalid",
					}),
				".",
			),
		/pin/,
	);
});

test("고정 파일의 commonName이 motolies가 아니면 키체인 조회 전에 거절", (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "magnetlink-pin-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const pin = JSON.parse(
		fs.readFileSync("packaging/signing-identity.json", "utf8"),
	);
	fs.mkdirSync(path.join(root, "packaging"));
	fs.writeFileSync(
		path.join(root, "packaging/signing-identity.json"),
		JSON.stringify({ ...pin, commonName: "MagnetLink" }),
	);
	assert.throws(
		() => checkIdentity(() => assert.fail("키체인을 조회했습니다"), root),
		/Invalid signing identity pin/,
	);
});

const HOME = "/Users/release-test";
const CERTIFICATE = Buffer.from("public test signing certificate");
const COMMIT = "a".repeat(40);
const PREVIOUS = "b".repeat(40);
const TAG_OBJECT = "c".repeat(40);
const TAG = "v1.2.3";
const DMG = "MagnetLink_1.2.3_aarch64.dmg";
const ARCHIVE = "MagnetLink.app.tar.gz";
const ASSETS = [
	DMG,
	ARCHIVE,
	"SHA256SUMS",
	"latest.json",
	"manifest.json",
].sort();

function sha256(data) {
	return createHash("sha256").update(data).digest("hex");
}

/** 테스트마다 지워지는 임시 폴더를 만든다. */
function temporary(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "magnetlink-release-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	return root;
}

/** 고지 원본과 그 사본을 실은 가짜 앱, 검증에 넘길 기대값을 만든다. */
function appFixture(t) {
	const root = temporary(t);
	const app = path.join(root, "MagnetLink.app");
	const resources = path.join(app, "Contents/Resources");
	fs.mkdirSync(resources, { recursive: true });
	fs.mkdirSync(path.join(app, "Contents/MacOS"));
	for (const name of ["LICENSE", "THIRD-PARTY-NOTICES.md"]) {
		fs.writeFileSync(path.join(root, name), `${name} text`);
		fs.copyFileSync(path.join(root, name), path.join(resources, name));
	}
	fs.writeFileSync(path.join(app, "Contents/Info.plist"), "fixture");
	fs.writeFileSync(path.join(app, "Contents/MacOS/magnetlink"), "binary");
	const scratch = path.join(root, "scratch");
	fs.mkdirSync(scratch);
	const expected = {
		version: "1.2.3",
		root,
		home: HOME,
		identity: { sha256: sha256(CERTIFICATE).toUpperCase() },
	};
	return { root, app, resources, scratch, expected };
}

/** 서명·plist 도구만 대체하고 tar는 실제로 실행한다. */
function appTools(official = () => "true") {
	return (program, args) => {
		if (program === "/usr/bin/tar")
			return execFileSync(program, args, { encoding: "utf8" });
		if (program === "/usr/bin/lipo") return "arm64";
		if (program === "/usr/bin/codesign") {
			const prefix = args[1].split("--extract-certificates=")[1];
			if (prefix) fs.writeFileSync(`${prefix}0`, CERTIFICATE);
			return "";
		}
		assert.equal(program, "/usr/bin/plutil");
		if (args[1] === "MagnetLinkOfficialBuild") {
			assert.equal(args[args.indexOf("-expect") + 1], "bool");
			return official();
		}
		return {
			CFBundleShortVersionString: "1.2.3",
			CFBundleVersion: "1.2.3",
			CFBundleIdentifier: "kr.hvy.magnetlink",
			LSMinimumSystemVersion: "15.0",
			"CFBundleURLTypes.0.CFBundleURLSchemes.0": "magnet",
			CFBundleExecutable: "magnetlink",
		}[args[1]];
	};
}

test("리허설 변수가 남은 셸에서는 값을 드러내지 않고 중단", () => {
	checkReleaseEnvironment({ TAURI_CONFIG: "", PATH: "/bin" });
	for (const key of ["MAGNETLINK_UPDATER_ENDPOINT", "TAURI_CONFIG"]) {
		assert.throws(() => checkReleaseEnvironment({ [key]: "private-value" }), {
			message: `Unset ${key} before releasing.`,
		});
		const result = spawnSync(
			process.execPath,
			["scripts/release.mjs", "check"],
			{ encoding: "utf8", env: { ...process.env, [key]: "x" } },
		);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, new RegExp(`Unset ${key} before releasing`));
	}
});

test("공식 빌드 plist는 원본을 두고 불리언 표시만 더한다", (t) => {
	const root = temporary(t);
	const before = fs.readFileSync("src-tauri/Release.plist", "utf8");
	const file = officialPlist(root);
	assert(path.isAbsolute(file));
	const plist = JSON.parse(
		execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", file], {
			encoding: "utf8",
		}),
	);
	assert.equal(plist.MagnetLinkOfficialBuild, true);
	assert.deepEqual(plist.CFBundleURLTypes[0].CFBundleURLSchemes, ["magnet"]);
	assert.equal(fs.readFileSync("src-tauri/Release.plist", "utf8"), before);
});

test("빌드 환경은 구체적인 경로를 뒤에 매핑하고 서명·공증 변수를 물려주지 않는다", () => {
	const home = os.homedir();
	const root = path.join(home, "projects/work/MagnetLink");
	const forbidden = [
		"TAURI_CONFIG",
		"TAURI_ENV_DEBUG",
		"APPLE_CERTIFICATE",
		"APPLE_CERTIFICATE_PASSWORD",
		"APPLE_ID",
		"APPLE_PASSWORD",
		"APPLE_TEAM_ID",
		"APPLE_API_KEY",
		"APPLE_API_ISSUER",
		"APPLE_API_KEY_PATH",
	];
	const env = {
		KEEP: "1",
		RUSTFLAGS: "-C debuginfo=0",
		...Object.fromEntries(forbidden.map((key) => [key, "secret"])),
	};
	const result = buildEnvironment(env, { sha1: "SHA1" }, "/out", root);
	assert.deepEqual(result, {
		KEEP: "1",
		APPLE_SIGNING_IDENTITY: "SHA1",
		CARGO_TARGET_DIR: "/out",
		CI: "true",
		TAURI_BUNDLER_DMG_IGNORE_CI: "false",
		RUSTFLAGS: [
			"-C debuginfo=0",
			`--remap-path-prefix=${home}=/home`,
			`--remap-path-prefix=${home}/.cargo=/cargo`,
			`--remap-path-prefix=${root}=/magnetlink`,
		].join(" "),
	});
	const flags = (extra) =>
		buildEnvironment(extra, { sha1: "SHA1" }, "/out", root).RUSTFLAGS;
	assert(flags({}).startsWith(`--remap-path-prefix=${home}=`));
	// 저장소 안의 Cargo 홈은 저장소보다 구체적이므로 마지막에 온다.
	assert(
		flags({ CARGO_HOME: `${root}/cargo-home` }).endsWith(
			`--remap-path-prefix=${root}/cargo-home=/cargo`,
		),
	);
	assert.throws(() => flags({ CARGO_HOME: "/with space" }), /whitespace/);
	for (const value of ["-O", ""])
		assert.throws(
			() => flags({ CARGO_ENCODED_RUSTFLAGS: value }),
			/CARGO_ENCODED_RUSTFLAGS/,
		);
});

test("앱 검증은 공식 표시·개인 경로·고지를 확인한다", (t) => {
	const { app, resources, scratch, expected } = appFixture(t);
	const verify = (official) =>
		verifyApp(appTools(official), app, expected, scratch);
	assert.equal(verify().binarySha256, sha256("binary"));
	assert.throws(() => verify(() => "false"), /MagnetLinkOfficialBuild/);
	assert.throws(
		() =>
			verify(() => {
				throw new Error("plutil failed");
			}),
		/MagnetLinkOfficialBuild/,
	);

	const leaked = path.join(resources, "data.bin");
	fs.writeFileSync(
		leaked,
		Buffer.concat([Buffer.from([0, 255]), Buffer.from(`${HOME}/.cargo`)]),
	);
	assert.throws(verify, {
		message:
			"Bundle contains a home directory path: Contents/Resources/data.bin",
	});
	fs.unlinkSync(leaked);

	for (const name of ["LICENSE", "THIRD-PARTY-NOTICES.md"]) {
		const file = path.join(resources, name);
		const text = fs.readFileSync(file);
		fs.writeFileSync(file, "old");
		assert.throws(verify, new RegExp(`Bundled ${name} is missing or differs`));
		fs.unlinkSync(file);
		assert.throws(verify, new RegExp(`Bundled ${name} is missing or differs`));
		fs.writeFileSync(file, text);
	}
	verify();
});

test("업데이트 묶음은 같은 실행 파일을 담은 앱 하나만 허용", (t) => {
	const { root, app, expected } = appFixture(t);
	const pack = (...names) => {
		const archive = path.join(root, "archive.tar.gz");
		execFileSync("/usr/bin/tar", ["-czf", archive, "-C", root, ...names]);
		return archive;
	};
	const verify = (archive) =>
		verifyUpdaterArchive(
			appTools(),
			archive,
			expected,
			fs.mkdtempSync(path.join(root, "verify-")),
			{ binarySha256: sha256("binary") },
		);
	verify(pack("MagnetLink.app"));
	assert.throws(
		() => verify(pack("MagnetLink.app", "LICENSE")),
		/contain only MagnetLink\.app/,
	);
	assert.throws(() => verify(pack("LICENSE")), /contain only/);
	fs.writeFileSync(path.join(app, "Contents/MacOS/magnetlink"), "other");
	assert.throws(
		() => verify(pack("MagnetLink.app")),
		/different application binary/,
	);
});

test("origin 주소는 owner/repo로 바꾸고 인증 정보를 드러내지 않는다", () => {
	for (const url of [
		"git@github.com:motolies/MagnetLink.git",
		"ssh://git@github.com/motolies/MagnetLink.git",
		"https://github.com/motolies/MagnetLink.git",
		"https://github.com/motolies/MagnetLink",
		"https://token@github.com/motolies/MagnetLink.git",
	])
		assert.equal(githubRepository(url), "motolies/MagnetLink");
	for (const url of [
		"https://secret-marker@example.com/owner/repo.git",
		"https://github.com/owner",
		"",
	])
		assert.throws(() => githubRepository(url), {
			message: "origin must be a github.com repository.",
		});
});

/** SHA256SUMS를 폴더의 지금 내용으로 다시 쓴다. */
function writeSums(folder) {
	const names = ASSETS.filter((name) => name !== "SHA256SUMS");
	const lines = names.map(
		(name) => `${sha256(fs.readFileSync(path.join(folder, name)))}  ${name}\n`,
	);
	fs.writeFileSync(
		path.join(folder, "SHA256SUMS"),
		`${lines.join("")}${sha256("binary")}  MagnetLink.app/Contents/MacOS/magnetlink\n`,
	);
}

/** 패키징을 마친 릴리스 폴더와, 직전 커밋까지 올라간 가짜 원격 상태를 만든다. */
function publishable(t) {
	const root = temporary(t);
	const folder = path.join(root, "release", TAG);
	fs.mkdirSync(path.join(folder, "MagnetLink.app"), { recursive: true });
	fs.writeFileSync(path.join(folder, DMG), "dmg");
	fs.writeFileSync(path.join(folder, ARCHIVE), "archive");
	fs.writeFileSync(path.join(folder, "latest.json"), '{"version":"1.2.3"}\n');
	fs.writeFileSync(
		path.join(folder, "manifest.json"),
		JSON.stringify({ version: "1.2.3", tag: TAG, commit: COMMIT }),
	);
	writeSums(folder);
	const remote = {
		url: "git@github.com:motolies/MagnetLink.git",
		master: PREVIOUS,
		localMaster: COMMIT,
		tags: `${TAG}\nv1.2.2\nv1.2.1`,
	};
	return { root, folder, remote };
}

/** fail에 적은 단계는 원격에 반영된 뒤(upload는 첫 파일만) 한 번 실패로 보고한다. */
function failAfter(remote, step) {
	if (remote.fail !== step) return;
	remote.fail = undefined;
	throw new Error(`${step} failed`);
}

/** 게시가 쓰는 git 명령만 가짜 저장소 상태로 처리하고 그 밖의 명령은 실패시킨다. */
function fakeGit(remote, args) {
	const command = args.join(" ");
	if (command === "rev-parse refs/heads/master") return remote.localMaster;
	if (command === `rev-parse refs/tags/${TAG}`) return TAG_OBJECT;
	if (command === "remote get-url origin") return remote.url;
	if (command === `ls-remote origin refs/heads/master refs/tags/${TAG}`)
		return [
			remote.master && `${remote.master}\trefs/heads/master`,
			remote.tag && `${remote.tag}\trefs/tags/${TAG}`,
		]
			.filter(Boolean)
			.join("\n");
	if (args[0] === "merge-base") {
		assert.deepEqual(args.slice(1), ["--is-ancestor", remote.master, COMMIT]);
		if (remote.master !== PREVIOUS) throw new Error("git failed (1)");
		return "";
	}
	if (args[0] === "tag") {
		assert.deepEqual(args.slice(1, 3), ["--list", "v*"]);
		return remote.tags;
	}
	if (command === "log -1 --format=%s HEAD") return "둘째 기능";
	if (command === "log --format=- %s v1.2.2..HEAD")
		return "- 둘째 기능\n- 첫 기능";
	if (command === "log --format=- %s -1 HEAD") return "- 둘째 기능";
	assert.equal(
		command,
		`push --atomic origin refs/heads/master:refs/heads/master refs/tags/${TAG}`,
	);
	remote.master = COMMIT;
	remote.tag = TAG_OBJECT;
	failAfter(remote, "push");
	return "";
}

/** gh 명령을 가짜 릴리스 상태로 처리하며 초안을 두 번 만들면 실패한다. */
function fakeGh(root, remote, args) {
	if (args[0] === "auth") {
		failAfter(remote, "auth");
		return "";
	}
	assert.equal(args[0], "release");
	assert.equal(args[2], TAG);
	assert.equal(args[args.indexOf("--repo") + 1], "motolies/MagnetLink");
	if (args[1] === "view") {
		failAfter(remote, "view");
		if (!remote.release) throw new Error("gh failed (1): release not found");
		const { isDraft, assets } = remote.release;
		return JSON.stringify({
			isDraft,
			tagName: TAG,
			assets,
			publishedAt: isDraft ? null : "2026-01-02T03:04:05Z",
			url: `https://github.com/motolies/MagnetLink/releases/tag/${isDraft ? "untagged-1" : TAG}`,
		});
	}
	if (args[1] === "create") {
		assert.equal(remote.release, undefined, "초안을 두 번 만들었습니다");
		assert(remote.tag, "--verify-tag에는 원격 태그가 필요합니다");
		assert(args.includes("--draft") && args.includes("--verify-tag"));
		const notes = args[args.indexOf("--notes-file") + 1];
		assert(notes.startsWith(path.join(root, "target/tmp/")));
		remote.release = {
			isDraft: true,
			title: args[args.indexOf("--title") + 1],
			notes: fs.readFileSync(notes, "utf8"),
			assets: [],
			bodies: {},
		};
		failAfter(remote, "create");
		return "";
	}
	if (args[1] === "upload") {
		assert.equal(remote.release.isDraft, true);
		assert(args.includes("--clobber"));
		for (const file of args.slice(3, args.indexOf("--repo"))) {
			const body = fs.readFileSync(path.join(root, file));
			const name = path.basename(file);
			remote.release.bodies[name] = body.toString();
			remote.release.assets = [
				...remote.release.assets.filter((asset) => asset.name !== name),
				{
					name,
					size: body.length,
					state: "uploaded",
					digest: `sha256:${remote.corrupt === name ? "0".repeat(64) : sha256(body)}`,
				},
			];
			failAfter(remote, "upload");
		}
		return "";
	}
	assert.deepEqual(args.slice(1), [
		"edit",
		TAG,
		"--repo",
		"motolies/MagnetLink",
		"--draft=false",
		"--latest",
	]);
	remote.release.isDraft = false;
	failAfter(remote, "edit");
	return "";
}

/** 최신 릴리스 주소의 내려받기를 가짜 자산으로 응답한다. */
function fakeCurl(remote, args) {
	assert.equal(args[0], "-fsSL");
	const base =
		"https://github.com/motolies/MagnetLink/releases/latest/download/";
	assert(args[1].startsWith(base));
	failAfter(remote, "curl");
	assert.equal(remote.release.isDraft, false);
	// 게시 직후의 최신 주소 지연: 한동안 404이거나 직전 릴리스의 내용을 내놓는다.
	if (remote.missing > 0) {
		remote.missing -= 1;
		throw new Error("curl: (22) The requested URL returned error: 404");
	}
	if (remote.stale > 0) {
		remote.stale -= 1;
		return "older release";
	}
	const name = args[1].slice(base.length);
	return remote.latest?.[name] ?? remote.release.bodies[name];
}

/** 게시를 한 번 실행해 결과나 오류와, 원격 쓰기·내려받기 확인의 순서를 돌려준다. 기본은 재시도 없이 한 번만 확인한다. */
function publish(root, remote, dryRun = false, options = {}) {
	const steps = [];
	const run = (program, args, options) => {
		assert.equal(options.cwd, root);
		if (program === "git") {
			if (args[0] === "push") steps.push("push");
			return fakeGit(remote, args);
		}
		if (program === "curl") {
			steps.push("curl");
			return fakeCurl(remote, args);
		}
		assert.equal(program, "gh");
		if (args[0] === "release" && args[1] !== "view") steps.push(args[1]);
		return fakeGh(root, remote, args);
	};
	const info = { version: "1.2.3", tag: TAG, commit: COMMIT, dryRun };
	try {
		const ctx = { root, run, attempts: 1, ...options };
		return { steps, result: publishRelease(ctx, info) };
	} catch (error) {
		return { steps, error };
	}
}

/** 게시 결과 기록이 있는지 본다. */
function recorded(folder) {
	return fs.existsSync(path.join(folder, "published.json"));
}

test("게시는 push·초안·업로드·전환·확인 순서로 끝난 뒤에만 기록", (t) => {
	const { root, folder, remote } = publishable(t);
	fs.writeFileSync(path.join(folder, ".DS_Store"), "finder");
	const { result, error, steps } = publish(root, remote);
	assert.ifError(error);
	assert.deepEqual(steps, ["push", "create", "upload", "edit", "curl", "curl"]);
	assert.equal(remote.release.title, "둘째 기능");
	assert.equal(remote.release.notes, "- 둘째 기능\n- 첫 기능\n");
	assert.deepEqual(
		remote.release.assets.map(({ name }) => name).sort(),
		ASSETS,
	);
	assert.deepEqual(result.upload, ASSETS);
	const url = `https://github.com/motolies/MagnetLink/releases/tag/${TAG}`;
	assert.equal(result.url, url);
	assert.deepEqual(
		JSON.parse(fs.readFileSync(path.join(folder, "published.json"), "utf8")),
		{
			schemaVersion: 1,
			tag: TAG,
			commit: COMMIT,
			url,
			publishedAt: "2026-01-02T03:04:05Z",
			assets: ASSETS.map((name) => ({
				name,
				sha256: sha256(fs.readFileSync(path.join(folder, name))),
			})),
		},
	);
	assert.deepEqual(fs.readdirSync(path.join(root, "target/tmp")), []);
});

test("직전 버전 태그가 없으면 HEAD 커밋만 본문에 쓴다", (t) => {
	const { root, remote } = publishable(t);
	remote.tags = TAG;
	assert.ifError(publish(root, remote).error);
	assert.equal(remote.release.notes, "- 둘째 기능\n");
});

test("게시 미리보기는 아무것도 쓰지 않고 남은 일만 알린다", (t) => {
	const { root, folder, remote } = publishable(t);
	const before = structuredClone(remote);
	const fresh = publish(root, remote, true);
	assert.ifError(fresh.error);
	assert.deepEqual(fresh.steps, []);
	assert.deepEqual(remote, before);
	assert.partialDeepStrictEqual(fresh.result, {
		push: true,
		createDraft: true,
		upload: ASSETS,
		skip: [],
		publish: true,
	});
	assert(!fs.existsSync(path.join(root, "target")));
	// 일부만 올라간 뒤에는 남은 파일만 할 일로 보인다.
	remote.fail = "upload";
	assert.match(publish(root, remote).error.message, /upload failed/);
	const partial = publish(root, remote, true);
	assert.deepEqual(partial.steps, []);
	assert.partialDeepStrictEqual(partial.result, {
		push: false,
		createDraft: false,
		upload: ASSETS.slice(1),
		skip: ASSETS.slice(0, 1),
		publish: true,
	});
	assert(!recorded(folder));
});

// 원격에는 반영됐지만 실패로 보고된 경우에도 다음 실행은 원격을 읽고 남은 일만 한다.
for (const [step, remaining] of [
	["push", ["create", "upload", "edit", "curl", "curl"]],
	["create", ["upload", "edit", "curl", "curl"]],
	["upload", ["upload", "edit", "curl", "curl"]],
	["edit", ["curl", "curl"]],
	["curl", ["curl", "curl"]],
])
	test(`${step} 단계에서 실패한 게시를 다시 실행하면 이어진다`, (t) => {
		const { root, folder, remote } = publishable(t);
		remote.fail = step;
		const failed = publish(root, remote);
		assert.match(failed.error.message, new RegExp(`${step} failed`));
		assert.equal(failed.steps.at(-1), step);
		assert(!recorded(folder));
		const resumed = publish(root, remote);
		assert.ifError(resumed.error);
		assert.deepEqual(resumed.steps, remaining);
		if (step === "upload")
			assert.deepEqual(resumed.result.upload, ASSETS.slice(1));
		assert.equal(remote.release.isDraft, false);
		assert(recorded(folder));
	});

test("이미 게시한 릴리스는 같으면 쓰기 없이 성공하고 다르면 중단", (t) => {
	const { root, folder, remote } = publishable(t);
	assert.ifError(publish(root, remote).error);
	const again = publish(root, remote);
	assert.ifError(again.error);
	assert.deepEqual(again.steps, ["curl", "curl"]);
	assert.equal(again.result.alreadyPublished, true);
	fs.unlinkSync(path.join(folder, "published.json"));
	const { assets } = remote.release;
	for (const changed of [
		assets.map((asset) =>
			asset.name === DMG ? { ...asset, digest: "sha256:other" } : asset,
		),
		assets.slice(1),
		[...assets, { ...assets[0], name: "extra.zip" }],
	]) {
		remote.release.assets = changed;
		const refused = publish(root, remote);
		assert.match(refused.error.message, /already published with different/);
		assert.deepEqual(refused.steps, []);
	}
	remote.release.assets = assets;
	remote.tag = undefined;
	const untagged = publish(root, remote);
	assert.match(untagged.error.message, /remote tag is missing/);
	assert.deepEqual(untagged.steps, []);
	assert(!recorded(folder));
});

test("올라간 자산이 다르면 초안을 둔 채 중단", (t) => {
	const { root, remote } = publishable(t);
	remote.corrupt = DMG;
	const { error, steps } = publish(root, remote);
	assert.match(error.message, /Uploaded assets do not match/);
	assert.deepEqual(steps, ["push", "create", "upload"]);
	assert.equal(remote.release.isDraft, true);
});

test("최신 주소에서 받은 파일이 다르면 기록하지 않는다", (t) => {
	const { root, folder, remote } = publishable(t);
	for (const name of ["SHA256SUMS", "latest.json"]) {
		remote.latest = { [name]: "older release" };
		assert.match(
			publish(root, remote).error.message,
			new RegExp(`does not serve release/v1\\.2\\.3/${name}`),
		);
		assert(!recorded(folder));
	}
});

test("최신 주소가 잠깐 404이거나 직전 릴리스를 내놓아도 기다렸다가 기록", (t) => {
	const { root, folder, remote } = publishable(t);
	t.mock.method(console, "error", () => {});
	const waits = [];
	remote.missing = 1;
	remote.stale = 2;
	const options = { attempts: 5, wait: (ms) => waits.push(ms) };
	const { error, steps } = publish(root, remote, false, options);
	assert.ifError(error);
	assert.deepEqual(waits, [10_000, 10_000, 10_000]);
	assert.equal(steps.filter((step) => step === "curl").length, 5);
	assert(recorded(folder));
});

test("최신 주소가 끝까지 새 릴리스를 내놓지 않으면 기록하지 않고 실패", (t) => {
	t.mock.method(console, "error", () => {});
	for (const [state, expected] of [
		[{ stale: 99 }, /does not serve/],
		[{ missing: 99 }, /404/],
	]) {
		const { root, folder, remote } = publishable(t);
		const waits = [];
		const options = { attempts: 3, wait: (ms) => waits.push(ms) };
		const failed = publish(root, { ...remote, ...state }, false, options);
		assert.match(failed.error.message, expected);
		assert.equal(waits.length, 2);
		assert(!recorded(folder));
	}
});

test("원격이 어긋나거나 읽을 수 없으면 쓰기 전에 중단", (t) => {
	const { root, remote } = publishable(t);
	const stray = { name: "stray.zip", size: 1, state: "uploaded" };
	for (const [state, expected] of [
		[{ tag: "f".repeat(40) }, /different object/],
		[{ master: "f".repeat(40) }, /not an ancestor/],
		[{ fail: "auth" }, /auth failed/],
		// 읽기 실패를 "릴리스 없음"으로 보고 초안을 만들면 안 된다.
		[{ fail: "view" }, /view failed/],
		[{ url: "https://example.com/owner/repo.git" }, /github\.com/],
		[{ release: { isDraft: true, assets: [stray] } }, /stray\.zip/],
	]) {
		const { error, steps } = publish(root, { ...remote, ...state });
		assert.match(error.message, expected);
		assert.deepEqual(steps, []);
	}
});

test("검증된 로컬 결과와 master의 HEAD가 아니면 쓰기 전에 중단", (t) => {
	for (const [change, expected] of [
		[
			({ folder }) => fs.appendFileSync(path.join(folder, DMG), "x"),
			/does not match SHA256SUMS/,
		],
		[
			({ folder }) => fs.writeFileSync(path.join(folder, "key.pem"), "x"),
			/key\.pem is not listed/,
		],
		[
			({ folder }) => fs.rmSync(folder, { recursive: true }),
			/Missing release\/v1\.2\.3\. Run/,
		],
		[
			({ folder }) => fs.unlinkSync(path.join(folder, "latest.json")),
			/Missing release\/v1\.2\.3\/latest\.json/,
		],
		[
			({ remote }) => {
				remote.localMaster = PREVIOUS;
			},
			/local master/,
		],
		[
			({ folder }) => {
				// 해시까지 맞춘 다른 커밋의 결과물도 거부한다.
				fs.writeFileSync(
					path.join(folder, "manifest.json"),
					JSON.stringify({ version: "1.2.3", tag: TAG, commit: PREVIOUS }),
				);
				writeSums(folder);
			},
			/manifest\.json commit/,
		],
	]) {
		const state = publishable(t);
		change(state);
		const { error, steps } = publish(state.root, state.remote);
		assert.match(error.message, expected);
		assert.deepEqual(steps, []);
	}
});
