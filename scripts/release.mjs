import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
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
		pin.commonName !== "MagnetLink" ||
		!/^[A-F0-9]{40}$/.test(pin.sha1) ||
		!/^[A-F0-9]{64}$/.test(pin.sha256)
	)
		throw new Error("Invalid signing identity pin. Run signing:setup first.");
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

// 검증 중에는 최종 경로를 노출하지 않고 성공 시 한 번만 이동한다.
function packageMacos(info, keepArtifacts) {
	assert.equal(process.arch, "arm64");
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
		const env = {
			...process.env,
			APPLE_SIGNING_IDENTITY: info.identity.sha1,
			CARGO_TARGET_DIR: dir,
			CI: "true",
			TAURI_BUNDLER_DMG_IGNORE_CI: "false",
		};
		delete env.TAURI_CONFIG;
		const config = {
			bundle: { macOS: { signingIdentity: info.identity.sha1 } },
		};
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
		const bundle = path.join(dir, "release/bundle");
		const app = path.join(stage, "MagnetLink.app");
		const name = `MagnetLink_${info.version}_aarch64.dmg`;
		const dmg = path.join(stage, name);
		run("ditto", [path.join(bundle, "macos/MagnetLink.app"), app]);
		fs.copyFileSync(path.join(bundle, "dmg", name), dmg);
		const appInfo = verifyApp(run, app, info, work);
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
		verifyDmg(run, dmg, info, work, appInfo);
		const dmgSha256 = sha256(dmg);
		fs.writeFileSync(
			path.join(stage, "manifest.json"),
			`${JSON.stringify(
				{ ...info, ...appInfo, arch: "arm64", dmg: name, dmgSha256 },
				null,
				2,
			)}\n`,
		);
		fs.writeFileSync(
			path.join(stage, "SHA256SUMS"),
			`${dmgSha256}  ${name}\n${appInfo.binarySha256}  MagnetLink.app/Contents/MacOS/magnetlink\n${sha256(path.join(stage, "manifest.json"))}  manifest.json\n`,
		);
		run("shasum", ["-a", "256", "-c", "SHA256SUMS"], { cwd: stage });
		assert.equal(cleanHead(run, "."), info.commit);
		checkTag(run, ".", info.version);
		assert(!fs.existsSync(output));
		publish(stage, output, keepArtifacts);
		console.log(output);
	} finally {
		fs.closeSync(lock);
		fs.unlinkSync("release/.lock");
		if (work && !fs.existsSync(path.join(work, "mount/MagnetLink.app")))
			fs.rmSync(work, { recursive: true, force: true });
	}
}

// 최종 이동이 성공한 뒤에만 정리하고 캐시 정리 오류는 경고로 남긴다.
export function publish(stage, output, keepArtifacts, clean = cleanArtifacts) {
	fs.renameSync(stage, output);
	if (keepArtifacts) return;
	try {
		clean();
	} catch (error) {
		console.warn("릴리즈 후 캐시 정리 실패", error.message);
	}
}

function main(command, next, ...rest) {
	if (
		rest.length ||
		(command !== "prepare" &&
			next !== undefined &&
			!(command === "macos" && next === "--keep-artifacts"))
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
