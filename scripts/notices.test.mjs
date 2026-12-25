import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	checkLicenses,
	collectNpm,
	collectRust,
	groupTexts,
	isAllowed,
	readTexts,
	renderNotices,
	updateNotices,
} from "./notices.mjs";

/** 테스트가 끝나면 지워지는 임시 폴더를 만든다. */
function temporary(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "notices-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	return root;
}

/** 라이선스 파일을 가진 가짜 패키지를 만든다. */
function fake(root, name, files = {}, extra = {}) {
	const dir = path.join(root, name);
	fs.mkdirSync(dir);
	for (const [file, text] of Object.entries(files))
		fs.writeFileSync(path.join(dir, file), text);
	return {
		ecosystem: "Rust",
		name,
		version: "1.0.0",
		license: "MIT",
		repository: `https://example.com/${name}`,
		registry: `https://crates.io/crates/${name}/1.0.0`,
		dir,
		...extra,
	};
}

test("정상 의존 간선만 따라가고 빌드·개발 전용과 워크스페이스 멤버를 제외", () => {
	const edge = (pkg, ...kinds) => ({
		pkg,
		dep_kinds: kinds.map((kind) => ({ kind, target: null })),
	});
	const graph = {
		app: [edge("inner", null), edge("a", null), edge("build", "build")],
		inner: [edge("b", "dev", null), edge("dev", "dev")],
		a: [edge("deep", null), edge("a-build", "build")],
		b: [],
		deep: [edge("a", null)],
		build: [edge("build-deep", null)],
		"build-deep": [],
		"a-build": [],
		dev: [],
	};
	const metadata = {
		workspace_members: ["app", "inner"],
		packages: Object.keys(graph).map((id) => ({
			id,
			name: id,
			version: "1.0.0",
			license: "MIT",
			repository: `https://example.com/${id}.git`,
			source: "registry+https://github.com/rust-lang/crates.io-index",
			manifest_path: `/crates/${id}/Cargo.toml`,
		})),
		resolve: {
			nodes: Object.entries(graph).map(([id, deps]) => ({ id, deps })),
		},
	};
	const found = collectRust(metadata);
	assert.deepEqual(
		found.map(({ name }) => name),
		["a", "b", "deep"],
	);
	assert.equal(found[0].dir, "/crates/a");
	assert.equal(found[0].repository, "https://example.com/a");
	assert.equal(found[0].registry, "https://crates.io/crates/a/1.0.0");
});

test("npm 목록을 펼치고 설치된 package.json에서 버전과 저장소를 읽음", (t) => {
	const root = temporary(t);
	const { dir } = fake(root, "web", {
		"package.json": JSON.stringify({
			version: "2.0.0",
			repository: { url: "git+https://example.com/web.git" },
		}),
	});
	assert.deepEqual(
		collectNpm({ MIT: [{ name: "web", license: "MIT", paths: [dir] }] }),
		[
			{
				ecosystem: "npm",
				name: "web",
				version: "2.0.0",
				license: "MIT",
				repository: "https://example.com/web",
				registry: "https://www.npmjs.com/package/web/v/2.0.0",
				dir,
			},
		],
	);
});

test("라이선스 이름의 일반 파일만 대소문자 구분 없이 읽음", (t) => {
	const root = temporary(t);
	const { dir } = fake(root, "files", {
		"license-mit": "1",
		LICENCE: "2",
		"COPYING.txt": "3",
		"NOTICE.md": "4",
		UNLICENSE: "5",
		COPYRIGHT: "6",
		"README.md": "제외",
	});
	fs.symlinkSync("README.md", path.join(dir, "LICENSE-link"));
	assert.deepEqual(readTexts(dir).sort(), ["1", "2", "3", "4", "5", "6"]);
});

test("하위 폴더의 LICENSE-*는 싣고 copying.rs와 링크된 폴더는 제외", (t) => {
	const root = temporary(t);
	const { dir } = fake(root, "nested", { "LICENSE.MIT": "최상위" });
	const outside = fake(root, "outside", { LICENSE: "링크 너머" });
	fs.mkdirSync(path.join(dir, "src/inner"), { recursive: true });
	fs.writeFileSync(path.join(dir, "src/inner/LICENSE-UNICODE"), "하위");
	fs.writeFileSync(path.join(dir, "src/copying.rs"), "소스");
	fs.symlinkSync(outside.dir, path.join(dir, "linked"));
	assert.deepEqual(readTexts(dir), ["최상위", "하위"]);
});

test("줄 끝만 다른 전문은 한 번만 싣고 패키지를 정렬", (t) => {
	const root = temporary(t);
	const packages = [
		fake(root, "zeta", { LICENSE: "허가 문구\r\n둘째 줄  \r\n\r\n" }),
		fake(root, "alpha", { LICENSE: "허가 문구\n둘째 줄\n" }),
		fake(root, "beta", { LICENSE: "다른 문구\n" }),
	];
	const { groups } = groupTexts(packages);
	assert.deepEqual(
		groups.map((group) => group.packages.map(({ name }) => name)),
		[["alpha", "zeta"], ["beta"]],
	);
	const { content, texts } = renderNotices(packages);
	assert.equal(texts, 2);
	assert.equal(content.split("허가 문구\n둘째 줄").length, 2);
	assert.equal(renderNotices(packages.toReversed()).content, content);
	assert.match(content, /[^\n]\n$/);
});

test("백틱이 든 전문은 더 긴 울타리로 감쌈", (t) => {
	const item = fake(temporary(t), "ticks", { LICENSE: "```\n코드\n```" });
	assert.ok(
		renderNotices([item]).content.includes("````text\n```\n코드\n```\n````"),
	);
});

test("GPL 계열만 고를 수 있는 식을 거절", () => {
	for (const license of [
		"MIT OR GPL-3.0",
		"Apache-2.0 AND ISC",
		"MPL-2.0",
		"MIT/Apache-2.0",
		"Apache-2.0 WITH LLVM-exception OR MIT",
		"(GPL-2.0 OR MIT) AND BSD-3-Clause",
	])
		assert.equal(isAllowed(license), true, license);
	for (const license of [
		"GPL-3.0-only",
		"LGPL-2.1-or-later",
		"AGPL-3.0",
		"GPL-2.0 OR LGPL-3.0",
		"MIT AND GPL-3.0",
		"(MIT OR Apache-2.0) AND GPL-2.0 WITH Classpath-exception-2.0",
	])
		assert.equal(isAllowed(license), false, license);
	for (const license of ["", "MIT OR", "(MIT", "MIT Apache-2.0"])
		assert.throws(() => isAllowed(license), /Invalid SPDX/, license);
});

test("라이선스가 없거나 금지된 패키지를 이름과 함께 모두 알림", () => {
	const item = (name, license) => ({ name, version: "1.0.0", license });
	assert.doesNotThrow(() => checkLicenses([item("ok", "MIT")]));
	for (const license of [null, undefined, "", "Unknown"])
		assert.throws(() => checkLicenses([item("none", license)]), /none 1\.0\.0/);
	assert.throws(
		() => checkLicenses([item("bad", "GPL-3.0-only"), item("none", null)]),
		/bad 1\.0\.0[\s\S]*none 1\.0\.0/,
	);
});

test("MPL과 라이선스 파일 없는 패키지를 각 절에 싣고 절대 경로를 숨김", (t) => {
	const root = temporary(t);
	const { content, missing } = renderNotices([
		fake(root, "mozilla", { LICENSE: "MPL 전문" }, { license: "MPL-2.0" }),
		fake(
			root,
			"bare",
			{},
			{ authors: ["홍길동 <hong@example.com>", "김철수"] },
		),
		fake(root, "anonymous", {}, { authors: [] }),
		fake(root, "plain", { LICENSE: "MIT 전문" }),
	]);
	const section = (title) =>
		content.split(`## ${title}\n`)[1].split("\n## ")[0];
	assert.equal(missing, 2);
	assert.match(section("Rust 표준 라이브러리"), /MIT OR Apache-2\.0/);
	const mpl = section("MPL-2.0 소스 입수처");
	assert.match(mpl, /mozilla 1\.0\.0/);
	assert.match(mpl, /https:\/\/example\.com\/mozilla/);
	assert.match(mpl, /https:\/\/crates\.io\/crates\/mozilla\/1\.0\.0/);
	assert.doesNotMatch(mpl, /bare|plain/);
	const bare = section("라이선스 파일이 없는 패키지");
	assert.match(bare, /bare 1\.0\.0 .*MIT.*https:\/\/example\.com\/bare/);
	assert.match(bare, /저작권자.*: 홍길동, 김철수/);
	assert.equal(bare.match(/저작권자/g).length, 1);
	assert.doesNotMatch(bare, /mozilla|plain/);
	assert.ok(!content.includes(root));
	assert.ok(!content.includes(fs.realpathSync(root)));
});

test("검사 모드는 같으면 통과하고 다르면 쓰지 않고 실패", (t) => {
	const root = temporary(t);
	const file = path.join(root, "THIRD-PARTY-NOTICES.md");
	const packages = [fake(root, "one", { LICENSE: "전문" })];
	const lines = [];
	const update = (check, items = packages) =>
		updateNotices(items, { root, check, log: (line) => lines.push(line) });
	assert.throws(() => update(true), /pnpm notices/);
	assert.equal(fs.existsSync(file), false);
	update(false);
	const written = fs.readFileSync(file, "utf8");
	update(true);
	assert.match(lines[0], /패키지 1개, 고유 전문 1개/);
	assert.throws(
		() => update(true, [...packages, fake(root, "two")]),
		/pnpm notices/,
	);
	for (const check of [true, false])
		assert.throws(
			() => update(check, [{ ...packages[0], license: "GPL-3.0" }]),
			/GPL-3\.0/,
		);
	assert.equal(fs.readFileSync(file, "utf8"), written);
});
