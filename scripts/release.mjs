import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanArtifacts } from "./artifacts.mjs";

function run(program, args, options = {}) {
	return execFileSync(program, args, { encoding: "utf8", ...options })?.trim();
}

const sources = [
	["package.json", /"version": "([^"]+)"/],
	["src-tauri/tauri.conf.json", /"version": "([^"]+)"/],
	["src-tauri/Cargo.toml", /\[package\][^[]*?\nversion = "([^"]+)"/],
	[
		"src-tauri/Cargo.lock",
		/\[\[package\]\]\nname = "magnetlink"\nversion = "([^"]+)"/,
	],
];
/** 여러 게시 단계가 같은 이름을 쓰도록 고정한 브랜치·주소·파일 이름이다. */
const MASTER = "refs/heads/master";
const RELEASES_URL = "https://github.com/motolies/MagnetLink/releases";
const UPDATE_ARCHIVE = "MagnetLink.app.tar.gz";
const UPDATE_MANIFEST = "latest.json";
const PUBLISH_RECORD = "published.json";
const OFFICIAL_KEY = "MagnetLinkOfficialBuild";
const valid = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

// 모든 대상의 기존 버전을 읽은 뒤 앱 버전만 교체한다.
export function versions(next) {
	const files = sources.map(([file, pattern]) => {
		const text = fs.readFileSync(file, "utf8");
		const current = text.match(pattern)?.[1];
		assert.match(current, valid, file);
		return { file, current, text, pattern };
	});
	if (next !== undefined) {
		assert.match(next, valid);
		for (const { file, text, pattern, current } of files)
			fs.writeFileSync(
				file,
				text.replace(pattern, (match) => match.replace(current, next)),
			);
		return next;
	}
	for (const file of files)
		assert.equal(file.current, files[0].current, file.file);
	return files[0].current;
}

/** 리허설 주소나 설정 덮어쓰기가 남은 셸에서는 어떤 릴리스 명령도 시작하지 않는다. */
export function checkReleaseEnvironment(env) {
	for (const key of ["MAGNETLINK_UPDATER_ENDPOINT", "TAURI_CONFIG"])
		if ((env[key] ?? "").trim())
			throw new Error(`Unset ${key} before releasing.`);
}

/** 추적 파일과 추적되지 않은 일반 파일까지 확인해 태그와 다른 소스를 빌드하지 않는다. */
function cleanHead(run, root) {
	if (
		run("git", ["status", "--porcelain=v1", "--untracked-files=normal"], {
			cwd: root,
		})
	)
		throw new Error(
			"Release requires a clean working tree (including untracked files).",
		);
	return run("git", ["rev-parse", "HEAD"], { cwd: root });
}

/** HEAD의 릴리스 태그가 하나이며 annotated tag이고 버전이 일치하는지 확인한다. */
export function checkTag(run, root, version) {
	const tags = run("git", ["tag", "--points-at", "HEAD"], { cwd: root })
		.split(/\r?\n/)
		.filter((tag) => /^v\d/.test(tag));
	if (tags.length !== 1 || tags[0] !== `v${version}`)
		throw new Error(`HEAD must have exactly one release tag: v${version}`);
	if (
		run("git", ["cat-file", "-t", `refs/tags/${tags[0]}`], { cwd: root }) !==
		"tag"
	)
		throw new Error(`${tags[0]} must be an annotated tag.`);
	return tags[0];
}

/** 공개 pin과 키체인의 실제 서명 identity를 대조하며 암호를 읽거나 출력하지 않는다. */
export function checkIdentity(run, root, now = new Date()) {
	const pin = JSON.parse(
		fs.readFileSync(path.join(root, "packaging/signing-identity.json"), "utf8"),
	);
	if (
		pin.schemaVersion !== 1 ||
		pin.commonName !== "motolies" ||
		!/^[A-F0-9]{40}$/.test(pin.sha1) ||
		!/^[A-F0-9]{64}$/.test(pin.sha256)
	)
		throw new Error(
			"Invalid signing identity pin: not the shared motolies identity.",
		);
	if (!(Date.parse(pin.notAfter) > now.getTime()))
		throw new Error("Signing identity has expired.");
	const state = JSON.parse(
		run(
			"swift",
			[
				"-suppress-warnings",
				"scripts/signing-identity.swift",
				"status",
				"--json",
			],
			{
				cwd: root,
			},
		),
	);
	if (
		state.status !== "ready" ||
		["commonName", "sha1", "sha256", "notAfter"].some(
			(key) => state[key] !== pin[key],
		)
	)
		throw new Error(
			"Signing identity is missing, ambiguous, untrusted, or does not match the pin.",
		);
	return pin;
}

/** 파일을 스트림 없이 해시하고 공개 검증용 SHA-256 문자열로 반환한다. */
function sha256(file) {
	return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** 업데이터를 켜는 표시가 불리언 true인지 확인한다. 빠진 채 게시되면 설치본이 더는 갱신되지 않는다. */
function verifyOfficialBuild(run, plist) {
	let value;
	let cause;
	try {
		value = run("/usr/bin/plutil", [
			"-extract",
			OFFICIAL_KEY,
			"raw",
			"-expect",
			"bool",
			"-o",
			"-",
			plist,
		]);
	} catch (error) {
		cause = error;
	}
	if (value !== "true")
		throw new Error(`${OFFICIAL_KEY} must be the boolean true.`, { cause });
}

/** 공개할 번들의 어느 파일에도 빌드한 사람의 홈 경로가 없는지 확인하며 오류에는 그 경로를 싣지 않는다. */
function verifyNoHomePath(app, home) {
	const needle = Buffer.from(home);
	for (const entry of fs.readdirSync(app, {
		recursive: true,
		withFileTypes: true,
	})) {
		if (!entry.isFile()) continue;
		const file = path.join(entry.parentPath, entry.name);
		if (fs.readFileSync(file).includes(needle))
			throw new Error(
				`Bundle contains a home directory path: ${path.relative(app, file)}`,
			);
	}
}

/** 앱에 실은 라이선스와 고지가 저장소 원본과 같은지 확인한다. */
function verifyNotices(app, root) {
	for (const name of ["LICENSE", "THIRD-PARTY-NOTICES.md"]) {
		const bundled = path.join(app, "Contents/Resources", name);
		if (
			!fs.existsSync(bundled) ||
			sha256(bundled) !== sha256(path.join(root, name))
		)
			throw new Error(
				`Bundled ${name} is missing or differs from the repository.`,
			);
	}
}

/** 앱의 버전·식별자·공식 빌드 표시·고지·개인 경로와 내장 서명 인증서를 검증한다. */
export function verifyApp(run, app, expected, scratch) {
	const plist = path.join(app, "Contents/Info.plist");
	const get = (key) =>
		run("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist]);
	for (const key of ["CFBundleShortVersionString", "CFBundleVersion"])
		if (get(key) !== expected.version)
			throw new Error(`${key} does not match v${expected.version}.`);
	if (get("CFBundleIdentifier") !== "kr.hvy.magnetlink")
		throw new Error("Unexpected bundle identifier.");
	if (get("LSMinimumSystemVersion") !== "15.0")
		throw new Error("Unexpected minimum macOS version.");
	assert.equal(get("CFBundleURLTypes.0.CFBundleURLSchemes.0"), "magnet");
	const executable = get("CFBundleExecutable");
	if (executable !== "magnetlink")
		throw new Error("Unexpected bundle executable.");
	const binary = path.join(app, "Contents/MacOS", executable);
	if (run("/usr/bin/lipo", ["-archs", binary]).trim() !== "arm64")
		throw new Error("Release must contain only arm64.");
	verifyOfficialBuild(run, plist);
	verifyNoHomePath(app, expected.home ?? os.homedir());
	verifyNotices(app, expected.root);
	run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
	const prefix = path.join(
		fs.mkdtempSync(path.join(scratch, "certificate-")),
		"leaf-",
	);
	run("/usr/bin/codesign", [
		"--display",
		`--extract-certificates=${prefix}`,
		app,
	]);
	const cert = `${prefix}0`;
	if (
		!fs.existsSync(cert) ||
		sha256(cert).toUpperCase() !== expected.identity.sha256
	)
		throw new Error(
			"Embedded signing certificate does not match the pinned identity.",
		);
	return { binarySha256: sha256(binary), bundleVersion: expected.version };
}

/** DMG를 읽기 전용으로 붙여 안에 든 앱까지 확인한 뒤 반드시 해제한다. */
export function verifyDmg(run, dmg, expected, scratch, appInfo) {
	run("/usr/bin/hdiutil", ["verify", dmg]);
	const mount = path.join(scratch, "mount");
	fs.mkdirSync(mount);
	let mounted = false;
	try {
		run("/usr/bin/hdiutil", [
			"attach",
			"-readonly",
			"-nobrowse",
			"-mountpoint",
			mount,
			dmg,
		]);
		mounted = true;
		if (fs.readlinkSync(path.join(mount, "Applications")) !== "/Applications")
			throw new Error("DMG must contain an Applications link.");
		const contents = verifyApp(
			run,
			path.join(mount, "MagnetLink.app"),
			expected,
			scratch,
		);
		if (contents.binarySha256 !== appInfo.binarySha256)
			throw new Error("DMG contains a different application binary.");
	} finally {
		if (mounted) run("/usr/bin/hdiutil", ["detach", mount]);
	}
}

/** 검증한 앱을 업데이트용으로 묶는다. 서명을 깰 수 있는 부속 파일과 계정 이름은 넣지 않는다. */
function createUpdaterArchive(run, app, archive) {
	run("/usr/bin/tar", [
		"--no-mac-metadata",
		"--no-xattrs",
		"--no-acls",
		"--numeric-owner",
		"-czf",
		archive,
		"-C",
		path.dirname(app),
		path.basename(app),
	]);
}

/** 묶음을 업데이터처럼 다시 풀어 앱 하나만 있고 DMG의 앱과 같은 실행 파일인지 확인한다. */
export function verifyUpdaterArchive(run, archive, expected, scratch, appInfo) {
	const directory = path.join(scratch, "updater");
	fs.mkdirSync(directory);
	run("/usr/bin/tar", ["-xzf", archive, "-C", directory]);
	if (fs.readdirSync(directory).join() !== "MagnetLink.app")
		throw new Error("Updater archive must contain only MagnetLink.app.");
	const contents = verifyApp(
		run,
		path.join(directory, "MagnetLink.app"),
		expected,
		scratch,
	);
	if (contents.binarySha256 !== appInfo.binarySha256)
		throw new Error("Updater archive contains a different application binary.");
}

/** 릴리스 plist 사본에 공식 빌드 표시를 넣고 절대 경로를 돌려준다. 저장소 파일은 바꾸지 않는다. */
export function officialPlist(directory, source = "src-tauri/Release.plist") {
	const file = path.resolve(directory, "Release.plist");
	fs.copyFileSync(source, file);
	run("/usr/bin/plutil", ["-insert", OFFICIAL_KEY, "-bool", "YES", file]);
	return file;
}

/**
 * 고정 인증서로만 서명하고 개인 경로를 결과물에 남기지 않는 빌드 환경을 만든다.
 * rustc는 겹치는 매핑 중 마지막 것을 쓰므로 짧은 경로부터 적어 더 구체적인 경로가 이기게 한다.
 */
export function buildEnvironment(env, identity, targetDir, root) {
	// Cargo는 이 값이 빈 문자열이어도 RUSTFLAGS를 무시한다.
	if (env.CARGO_ENCODED_RUSTFLAGS !== undefined)
		throw new Error("Unset CARGO_ENCODED_RUSTFLAGS before releasing.");
	const home = os.homedir();
	const remaps = [
		[home, "/home"],
		[env.CARGO_HOME || path.join(home, ".cargo"), "/cargo"],
		[root, "/magnetlink"],
	].sort(([a], [b]) => a.length - b.length);
	// RUSTFLAGS는 공백으로만 나뉘고 따옴표를 해석하지 않는다.
	if (remaps.some(([from]) => /\s/.test(from)))
		throw new Error("Build paths must not contain whitespace.");
	const result = {
		...env,
		APPLE_SIGNING_IDENTITY: identity.sha1,
		CARGO_TARGET_DIR: targetDir,
		CI: "true",
		TAURI_BUNDLER_DMG_IGNORE_CI: "false",
		RUSTFLAGS: [
			env.RUSTFLAGS,
			...remaps.map(([from, to]) => `--remap-path-prefix=${from}=${to}`),
		]
			.filter(Boolean)
			.join(" "),
	};
	for (const key of [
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
	])
		delete result[key];
	return result;
}

// 검증 중에는 최종 경로를 노출하지 않고 성공 시 한 번만 이동한다.
function packageMacos(info, keepArtifacts) {
	assert.equal(process.arch, "arm64");
	const root = path.resolve(".");
	const dir = path.resolve("target/prod");
	const output = path.resolve("release", info.tag);
	fs.mkdirSync("release", { recursive: true });
	assert(!fs.existsSync(output), "이미 생성한 릴리즈입니다.");
	const lock = fs.openSync("release/.lock", "wx");
	let work;
	try {
		work = fs.mkdtempSync(path.resolve("release/.build-"));
		const stage = path.join(work, "output");
		fs.mkdirSync(stage);
		const env = buildEnvironment(process.env, info.identity, dir, root);
		const config = {
			bundle: {
				macOS: {
					signingIdentity: info.identity.sha1,
					infoPlist: officialPlist(work),
				},
			},
		};
		// 빌드가 결과를 만들지 못했을 때 옛 결과를 집어 오지 않게 한다.
		const bundle = path.join(dir, "release/bundle");
		fs.rmSync(bundle, { recursive: true, force: true });
		run(
			"tauri",
			[
				"build",
				"--bundles",
				"app,dmg",
				"--config",
				JSON.stringify(config),
				"--",
				"--locked",
			],
			{ env, stdio: "inherit" },
		);
		const expected = { ...info, root };
		const app = path.join(stage, "MagnetLink.app");
		const name = `MagnetLink_${info.version}_aarch64.dmg`;
		const dmg = path.join(stage, name);
		run("ditto", [path.join(bundle, "macos/MagnetLink.app"), app]);
		fs.copyFileSync(path.join(bundle, "dmg", name), dmg);
		const appInfo = verifyApp(run, app, expected, work);
		run("codesign", [
			"--force",
			"--sign",
			info.identity.sha1,
			"--timestamp=none",
			dmg,
		]);
		run("codesign", ["--verify", "--strict", dmg]);
		run("codesign", ["--display", `--extract-certificates=${work}/dmg-`, dmg]);
		assert.equal(
			sha256(path.join(work, "dmg-0")).toUpperCase(),
			info.identity.sha256,
		);
		verifyDmg(run, dmg, expected, work, appInfo);
		const archive = path.join(stage, UPDATE_ARCHIVE);
		createUpdaterArchive(run, app, archive);
		verifyUpdaterArchive(run, archive, expected, work, appInfo);
		const archiveSha256 = sha256(archive);
		const latest = {
			schemaVersion: 1,
			version: info.version,
			notes: releaseNotes({ root, run }, info),
			pub_date: new Date().toISOString(),
			platforms: {
				"darwin-aarch64": {
					url: `${RELEASES_URL}/download/${info.tag}/${UPDATE_ARCHIVE}`,
					sha256: archiveSha256,
					size: fs.statSync(archive).size,
				},
			},
		};
		fs.writeFileSync(
			path.join(stage, UPDATE_MANIFEST),
			`${JSON.stringify(latest, null, 2)}\n`,
		);
		const dmgSha256 = sha256(dmg);
		fs.writeFileSync(
			path.join(stage, "manifest.json"),
			`${JSON.stringify(
				{
					...info,
					...appInfo,
					arch: "arm64",
					dmg: name,
					dmgSha256,
					updater: { archive: UPDATE_ARCHIVE, archiveSha256 },
				},
				null,
				2,
			)}\n`,
		);
		const sums = [
			name,
			UPDATE_ARCHIVE,
			UPDATE_MANIFEST,
			"manifest.json",
			"MagnetLink.app/Contents/MacOS/magnetlink",
		].map((file) => `${sha256(path.join(stage, file))}  ${file}\n`);
		fs.writeFileSync(path.join(stage, "SHA256SUMS"), sums.join(""));
		run("shasum", ["-a", "256", "-c", "SHA256SUMS"], { cwd: stage });
		assert.equal(cleanHead(run, "."), info.commit);
		checkTag(run, ".", info.version);
		assert(!fs.existsSync(output));
		finalizeRelease(stage, output, keepArtifacts);
		console.log(output);
	} finally {
		fs.closeSync(lock);
		fs.unlinkSync("release/.lock");
		if (work && !fs.existsSync(path.join(work, "mount/MagnetLink.app")))
			fs.rmSync(work, { recursive: true, force: true });
	}
}

// 최종 이동이 성공한 뒤에만 정리하고 캐시 정리 오류는 경고로 남긴다.
export function finalizeRelease(
	stage,
	output,
	keepArtifacts,
	clean = cleanArtifacts,
) {
	fs.renameSync(stage, output);
	if (keepArtifacts) return;
	try {
		clean();
	} catch (error) {
		console.warn("릴리즈 후 캐시 정리 실패", error.message);
	}
}

/** 올릴 수 있는 최상위 일반 파일 이름. 게시 기록과 Finder의 점 파일은 제외한다. */
function releaseFileNames(directory) {
	return fs
		.readdirSync(directory, { withFileTypes: true })
		.filter(
			(entry) =>
				entry.isFile() &&
				!entry.name.startsWith(".") &&
				entry.name !== PUBLISH_RECORD,
		)
		.map((entry) => entry.name)
		.sort();
}

/**
 * 릴리스 폴더가 이 커밋의 검증된 결과 그대로인지 확인하고 올릴 파일의 이름·크기·해시를 돌려준다.
 * SHA256SUMS에 없는 파일은 패키징이 만든 것이 아니므로 공개하지 않고 중단한다.
 */
function checkReleaseFolder(root, info) {
	const relative = `release/${info.tag}`;
	const directory = path.join(root, relative);
	if (!fs.existsSync(directory))
		throw new Error(`Missing ${relative}. Run pnpm release:macos first.`);
	const files = releaseFileNames(directory).map((name) => {
		const file = path.join(directory, name);
		return { name, size: fs.statSync(file).size, sha256: sha256(file) };
	});
	// 업데이트 파일이 없는 옛 결과가 최신 릴리스가 되면 설치된 앱이 안내를 읽지 못한다.
	for (const name of [
		"SHA256SUMS",
		"manifest.json",
		UPDATE_ARCHIVE,
		UPDATE_MANIFEST,
	])
		if (!files.some((file) => file.name === name))
			throw new Error(`Missing ${relative}/${name}.`);
	const sums = fs.readFileSync(path.join(directory, "SHA256SUMS"), "utf8");
	const listed = new Map();
	for (const line of sums.trim().split(/\r?\n/)) {
		const match = /^([a-f0-9]{64}) {2}(.+)$/.exec(line);
		if (!match) throw new Error(`Malformed line in ${relative}/SHA256SUMS.`);
		// 앱 번들 안의 파일은 올리지 않으므로 최상위 파일만 대조한다.
		if (!match[2].includes("/")) listed.set(match[2], match[1]);
	}
	for (const [name, hash] of listed)
		if (files.find((file) => file.name === name)?.sha256 !== hash)
			throw new Error(
				`${relative}/${name} is missing or does not match SHA256SUMS.`,
			);
	for (const { name } of files)
		if (name !== "SHA256SUMS" && !listed.has(name))
			throw new Error(`${relative}/${name} is not listed in SHA256SUMS.`);
	const manifest = JSON.parse(
		fs.readFileSync(path.join(directory, "manifest.json"), "utf8"),
	);
	for (const key of ["commit", "tag", "version"])
		if (manifest[key] !== info[key])
			throw new Error(`${relative}/manifest.json ${key} does not match HEAD.`);
	return { relative, files };
}

/** origin 주소에서 owner/repo를 얻는다. 주소에 인증 정보가 있을 수 있어 오류에 싣지 않는다. */
export function githubRepository(url) {
	const match =
		/^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
			url,
		);
	if (!match) throw new Error("origin must be a github.com repository.");
	return `${match[1]}/${match[2]}`;
}

/** 로컬 ref를 바꾸지 않고 원격을 읽어 빨리 감기로 올릴 수 있고 태그가 같은 객체인지 확인한다. */
function readRemoteRefs(ctx, info) {
	const git = (...args) => ctx.run("git", args, { cwd: ctx.root });
	const tagRef = `refs/tags/${info.tag}`;
	const refs = new Map(
		git("ls-remote", "origin", MASTER, tagRef)
			.split(/\r?\n/)
			.filter(Boolean)
			.map((line) => line.split("\t").reverse()),
	);
	const master = refs.get(MASTER);
	if (master && master !== info.commit) {
		try {
			git("merge-base", "--is-ancestor", master, info.commit);
		} catch (cause) {
			throw new Error(
				`origin/master (${master}) is not an ancestor of HEAD or is not available locally.`,
				{ cause },
			);
		}
	}
	const tag = refs.get(tagRef);
	if (tag && tag !== git("rev-parse", tagRef))
		throw new Error(`Remote tag ${info.tag} points to a different object.`);
	return { master, tag };
}

/** 릴리스 상태를 읽는다. "없음"이라는 답만 undefined로 보고 통신 실패 등은 그대로 올린다. */
function readRelease(ctx, repository, tag) {
	try {
		return JSON.parse(
			ctx.run(
				"gh",
				[
					"release",
					"view",
					tag,
					"--repo",
					repository,
					"--json",
					"isDraft,tagName,url,publishedAt,assets",
				],
				// 정상 흐름인 "없음"이 화면에 오류로 찍히지 않게 stderr를 오류 문구로만 받는다.
				{ cwd: ctx.root, stdio: "pipe" },
			),
		);
	} catch (error) {
		if (/release not found/.test(error.message)) return undefined;
		throw error;
	}
}

/** 원격 자산이 업로드를 마쳤고 로컬 파일과 크기·해시가 같은지 본다. */
function sameAsset(asset, file) {
	return (
		asset?.state === "uploaded" &&
		asset.size === file.size &&
		asset.digest === `sha256:${file.sha256}`
	);
}

/** 로컬 릴리스 폴더에 없는 원격 자산 이름을 돌려준다. */
function extraAssets(release, files) {
	return release.assets
		.map((asset) => asset.name)
		.filter((name) => !files.some((file) => file.name === name));
}

/** 원격 자산이 로컬 파일과 다른 이름을 돌려준다. 로컬에 없는 원격 자산도 포함한다. */
function differingAssets(release, files) {
	const assets = new Map(release.assets.map((asset) => [asset.name, asset]));
	return [
		...files
			.filter((file) => !sameAsset(assets.get(file.name), file))
			.map((file) => file.name),
		...extraAssets(release, files),
	];
}

/** 직전 버전 태그 이후의 커밋 제목 목록. 게시 본문과 업데이트 안내가 같은 내용을 쓴다. */
function releaseNotes(ctx, info) {
	const git = (...args) => ctx.run("git", args, { cwd: ctx.root });
	const previous = git(
		"tag",
		"--list",
		"v*",
		"--merged",
		"HEAD",
		"--sort=-v:refname",
	)
		.split(/\r?\n/)
		.find((name) => /^v\d+\.\d+\.\d+$/.test(name) && name !== info.tag);
	return git(
		"log",
		"--format=- %s",
		...(previous ? [`${previous}..HEAD`] : ["-1", "HEAD"]),
	);
}

/** HEAD 커밋 제목과 변경 목록으로 초안을 만들고 본문 임시 파일은 끝나면 지운다. */
function createDraft(ctx, info, repository) {
	const title = ctx.run("git", ["log", "-1", "--format=%s", "HEAD"], {
		cwd: ctx.root,
	});
	const notes = releaseNotes(ctx, info);
	const scratchRoot = path.join(ctx.root, "target/tmp");
	fs.mkdirSync(scratchRoot, { recursive: true });
	const scratch = fs.mkdtempSync(path.join(scratchRoot, "release-notes-"));
	try {
		const file = path.join(scratch, "notes.md");
		fs.writeFileSync(file, `${notes}\n`);
		ctx.run(
			"gh",
			[
				"release",
				"create",
				info.tag,
				"--repo",
				repository,
				"--draft",
				"--verify-tag",
				"--title",
				title,
				"--notes-file",
				file,
			],
			{ cwd: ctx.root },
		);
	} finally {
		fs.rmSync(scratch, { recursive: true, force: true });
	}
}

/** 다음 확인까지 현재 스레드를 멈춘다. */
function pause(milliseconds) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

/**
 * 최신 릴리스 주소가 로컬 파일과 같은 내용을 내놓는지 본다. 게시 직후 수십 초 동안 직전 릴리스를 가리키거나
 * 404로 답할 수 있어(v0.1.2·v0.1.3 게시에서 관찰) 10초 간격으로 다시 받는다. 끝까지 받지 못하면 그 오류를 올린다.
 */
function servesLatest(ctx, url, local) {
	const attempts = ctx.attempts ?? 13;
	for (let attempt = 1; ; attempt += 1) {
		let failure;
		try {
			const body = ctx.run("curl", ["-fsSL", url], {
				cwd: ctx.root,
				stdio: "pipe",
			});
			if (body.trim() === local.trim()) return true;
		} catch (error) {
			failure = error;
		}
		if (attempt >= attempts) {
			if (failure) throw failure;
			return false;
		}
		if (attempt === 1)
			console.error(
				"최신 주소가 아직 새 릴리스를 내놓지 않아 다시 확인합니다(최대 2분).",
			);
		(ctx.wait ?? pause)(10_000);
	}
}

/**
 * 만들어 둔 릴리스를 GitHub에 게시한다. 확정 지점은 초안을 게시로 바꾸는 한 번뿐이다.
 * 매번 원격 상태를 읽어 끝난 일을 건너뛰므로 어디서 실패했든 같은 명령으로 이어진다.
 * 태그 이동·릴리스 삭제·강제 push는 하지 않고, 원격이 로컬과 어긋나면 중단한다.
 */
export function publishRelease(ctx, info) {
	const { root, run } = ctx;
	if (run("git", ["rev-parse", MASTER], { cwd: root }) !== info.commit)
		throw new Error("HEAD must be the same commit as the local master branch.");
	const { relative, files } = checkReleaseFolder(root, info);
	run("gh", ["auth", "status", "--active", "--hostname", "github.com"], {
		cwd: root,
	});

	const repository = githubRepository(
		run("git", ["remote", "get-url", "origin"], { cwd: root }),
	);
	const remote = readRemoteRefs(ctx, info);
	let release = readRelease(ctx, repository, info.tag);
	const published = release?.isDraft === false;
	if (published) {
		const different = differingAssets(release, files);
		if (different.length)
			throw new Error(
				`${info.tag} is already published with different assets: ${different.join(", ")}`,
			);
		if (!remote.tag)
			throw new Error(
				`${info.tag} is published but its remote tag is missing.`,
			);
	} else if (release) {
		const extra = extraAssets(release, files);
		if (extra.length)
			throw new Error(
				`Draft ${info.tag} has assets not in ${relative}: ${extra.join(", ")}`,
			);
	}
	const uploaded = (file) =>
		sameAsset(
			release?.assets.find((asset) => asset.name === file.name),
			file,
		);
	const names = (list) => list.map((file) => file.name);
	// 미리보기에서는 할 일, 실제 실행에서는 이번에 한 일이다.
	const result = {
		...info,
		repository,
		alreadyPublished: published,
		push: !published && (remote.master !== info.commit || !remote.tag),
		createDraft: !release,
		upload: names(files.filter((file) => !uploaded(file))),
		skip: names(files.filter(uploaded)),
		publish: !published,
	};
	if (info.dryRun) return result;

	if (!published) {
		if (result.push)
			run(
				"git",
				[
					"push",
					"--atomic",
					"origin",
					`${MASTER}:${MASTER}`,
					`refs/tags/${info.tag}`,
				],
				{ cwd: root },
			);
		if (result.createDraft) createDraft(ctx, info, repository);
		if (result.upload.length)
			run(
				"gh",
				[
					"release",
					"upload",
					info.tag,
					// gh는 경로의 '#' 뒤를 표시 이름으로 읽으므로 저장소 기준 상대 경로를 넘긴다.
					...result.upload.map((name) => `${relative}/${name}`),
					"--repo",
					repository,
					"--clobber",
				],
				{ cwd: root },
			);
		release = readRelease(ctx, repository, info.tag);
		if (!release)
			throw new Error(`Draft ${info.tag} was not found after uploading.`);
		const different = differingAssets(release, files);
		if (different.length)
			throw new Error(
				`Uploaded assets do not match ${relative}: ${different.join(", ")}`,
			);
		run(
			"gh",
			[
				"release",
				"edit",
				info.tag,
				"--repo",
				repository,
				"--draft=false",
				"--latest",
			],
			{ cwd: root },
		);
		// 초안의 주소는 임시 주소라서 게시한 뒤의 주소와 시각을 다시 읽는다.
		release = readRelease(ctx, repository, info.tag);
		if (release?.isDraft !== false)
			throw new Error(`${info.tag} is still not published.`);
	}

	for (const name of ["SHA256SUMS", UPDATE_MANIFEST]) {
		const url = `https://github.com/${repository}/releases/latest/download/${name}`;
		const local = fs.readFileSync(path.join(root, relative, name), "utf8");
		if (!servesLatest(ctx, url, local))
			throw new Error(`The latest release does not serve ${relative}/${name}.`);
	}
	const record = {
		schemaVersion: 1,
		tag: info.tag,
		commit: info.commit,
		url: release.url,
		publishedAt: release.publishedAt,
		assets: files.map(({ name, sha256 }) => ({ name, sha256 })),
	};
	fs.writeFileSync(
		path.join(root, relative, PUBLISH_RECORD),
		`${JSON.stringify(record, null, 2)}\n`,
	);
	return {
		...result,
		url: release.url,
		record: `${relative}/${PUBLISH_RECORD}`,
	};
}

/** 릴리스 준비·검사·태그·패키징·게시의 진입점이며 오염된 환경에서는 시작하지 않는다. */
function main(command, next, ...rest) {
	checkReleaseEnvironment(process.env);
	if (
		rest.length ||
		(command !== "prepare" &&
			next !== undefined &&
			!(command === "macos" && next === "--keep-artifacts") &&
			!(command === "publish" && next === "--dry-run"))
	)
		throw new Error(
			"명령 인자를 확인하세요. 캐시 보존은 release:macos --keep-artifacts로 지정합니다.",
		);
	if (command === "prepare") {
		assert(next, "버전을 입력하세요.");
		console.log(versions(next));
		return;
	}
	const version = versions();
	const commit = cleanHead(run, ".");
	if (command === "tag") {
		assert(!run("git", ["tag", "--points-at", "HEAD", "--list", "v[0-9]*"]));
		run("git", ["tag", "-a", `v${version}`, "-m", `MagnetLink v${version}`]);
		return;
	}
	const tag = checkTag(run, ".", version);
	// 이미 만든 결과를 올리기만 하므로 서명 키를 요구하지 않는다.
	if (command === "publish") {
		const info = { version, commit, tag, dryRun: next === "--dry-run" };
		const result = publishRelease({ root: path.resolve("."), run }, info);
		console.log(JSON.stringify(result, null, 2));
		return;
	}
	const identity = checkIdentity(run, ".");
	if (command === "macos")
		packageMacos(
			{ version, commit, tag, identity },
			next === "--keep-artifacts",
		);
	else if (command === "check") console.log(tag, commit, identity.sha256);
	else throw new Error("지원하지 않는 명령입니다.");
}

if (import.meta.main) main(...process.argv.slice(2));
