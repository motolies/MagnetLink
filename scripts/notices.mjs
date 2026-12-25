import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../", import.meta.url));
const TARGET = "aarch64-apple-darwin";
const OUTPUT = "THIRD-PARTY-NOTICES.md";
const LICENSE_FILE = /^(licen[sc]e|copying|notice|unlicense|copyright)/i;
/** LICENSE.MIT 같은 이름은 남기고 copying.rs 같은 소스 파일만 거른다. */
const CODE_FILE =
	/\.(rs|[cm]?[jt]sx?|c|cc|cpp|h|hpp|m|mm|s|asm|swift|go|py|pl|rb|java|kt|sh|json|toml|ya?ml|html|css|map)$/i;

/** 언어 설정과 무관하게 같은 순서를 내도록 코드 단위로 비교한다. */
function compare(a, b) {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** 이름, 버전, 출처 순으로 정렬해 수집 순서가 결과에 영향을 주지 않게 한다. */
function comparePackages(a, b) {
	return (
		compare(a.name, b.name) ||
		compare(a.version, b.version) ||
		compare(a.ecosystem, b.ecosystem)
	);
}

/** npm과 Cargo의 저장소 표기를 브라우저에서 열 수 있는 주소로 맞춘다. */
function repositoryUrl(value) {
	const url = typeof value === "string" ? value : value?.url;
	return url ? url.replace(/^git\+/, "").replace(/\.git$/, "") : null;
}

/** 워크스페이스에서 정상 의존 간선만 따라가 실제로 링크되는 제3자 크레이트를 모은다. */
export function collectRust(metadata) {
	const members = new Set(metadata.workspace_members);
	const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
	const seen = new Set(members);
	// Set은 순회 중에 추가한 항목도 이어서 방문한다.
	for (const id of seen)
		for (const dep of nodes.get(id).deps)
			if (dep.dep_kinds.some(({ kind }) => kind === null)) seen.add(dep.pkg);
	return metadata.packages
		.filter(({ id }) => seen.has(id) && !members.has(id))
		.map((item) => ({
			ecosystem: "Rust",
			name: item.name,
			version: item.version,
			license: item.license,
			repository: repositoryUrl(item.repository),
			registry: item.source?.startsWith("registry+")
				? `https://crates.io/crates/${item.name}/${item.version}`
				: null,
			authors: item.authors,
			dir: path.dirname(item.manifest_path),
		}));
}

/** pnpm의 라이선스별 목록을 펼치고 각 패키지의 package.json에서 버전과 저장소 주소를 읽는다. */
export function collectNpm(licenses) {
	return Object.values(licenses)
		.flat()
		.flatMap((item) =>
			item.paths.map((dir) => {
				const manifest = JSON.parse(
					fs.readFileSync(path.join(dir, "package.json"), "utf8"),
				);
				return {
					ecosystem: "npm",
					name: item.name,
					version: manifest.version,
					license: item.license,
					repository: repositoryUrl(manifest.repository),
					registry: `https://www.npmjs.com/package/${item.name}/v/${manifest.version}`,
					dir,
				};
			}),
		);
}

/** SPDX 식을 해석해 GPL 계열을 쓰지 않고도 만족할 수 있는지 판정한다. 해석할 수 없는 식은 예외로 거절한다. */
export function isAllowed(expression) {
	// 예전 Cargo 표기인 "MIT/Apache-2.0"의 빗금은 OR와 같다.
	const tokens =
		expression.replaceAll("/", " OR ").match(/[()]|[^\s()]+/g) ?? [];
	const invalid = () => new Error(`Invalid SPDX expression: ${expression}`);

	/** 괄호로 묶은 식이나 예외 조항이 붙을 수 있는 라이선스 하나를 읽는다. */
	function term() {
		const token = tokens.shift();
		if (token === "(") {
			const value = either();
			if (tokens.shift() !== ")") throw invalid();
			return value;
		}
		if (!token || /^(\)|AND|OR|WITH)$/.test(token)) throw invalid();
		if (tokens[0] === "WITH") {
			tokens.shift();
			if (!/^[\w.-]+$/.test(tokens.shift() ?? "")) throw invalid();
		}
		return !/^[AL]?GPL(-|$)/i.test(token);
	}

	/** AND로 묶인 라이선스는 모두 허용되어야 한다. */
	function all() {
		let value = term();
		while (tokens[0] === "AND") {
			tokens.shift();
			value = term() && value;
		}
		return value;
	}

	/** OR로 나뉜 대안은 하나만 허용되어도 된다. */
	function either() {
		let value = all();
		while (tokens[0] === "OR") {
			tokens.shift();
			value = all() || value;
		}
		return value;
	}

	const allowed = either();
	if (tokens.length) throw invalid();
	return allowed;
}

/** 라이선스 정보가 없거나 GPL 계열만 고를 수 있는 패키지를 모두 모아 한 번에 알린다. */
export function checkLicenses(packages) {
	const problems = [];
	for (const { name, version, license } of packages) {
		if (!license || /^unknown$/i.test(license))
			problems.push(`${name} ${version}: 라이선스 정보 없음`);
		else if (!isAllowed(license))
			problems.push(`${name} ${version}: 허용하지 않는 라이선스 ${license}`);
	}
	if (problems.length)
		throw new Error(
			`배포할 수 없는 의존성이 있습니다.\n${problems.join("\n")}`,
		);
}

/** 라이선스 파일의 경로를 하위 폴더까지 모은다. readdir의 recursive는 링크된 폴더도 따라가므로 직접 내려간다. */
function licenseFiles(dir) {
	return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory()) return licenseFiles(file);
		return entry.isFile() &&
			LICENSE_FILE.test(entry.name) &&
			!CODE_FILE.test(entry.name)
			? [file]
			: [];
	});
}

/** 패키지 폴더 전체의 라이선스 파일을 경로순으로 읽고 줄 끝과 끝 공백을 정리한다. */
export function readTexts(dir) {
	return licenseFiles(dir)
		.sort(compare)
		.map((file) =>
			fs
				.readFileSync(file, "utf8")
				.replace(/^\uFEFF/, "")
				.replace(/\r\n?/g, "\n")
				.replace(/[ \t]+$/gm, "")
				.trimEnd(),
		)
		.filter(Boolean);
}

/** 정렬한 패키지를 전문별로 묶고 라이선스 파일이 없는 패키지는 따로 모은다. */
export function groupTexts(packages) {
	const groups = new Map();
	const missing = [];
	for (const item of [...packages].sort(comparePackages)) {
		const texts = readTexts(item.dir);
		if (!texts.length) missing.push(item);
		for (const text of texts) {
			const hash = createHash("sha256").update(text).digest("hex");
			const group = groups.get(hash) ?? { text, packages: new Set() };
			group.packages.add(item);
			groups.set(hash, group);
		}
	}
	return {
		groups: [...groups.values()].map((group) => ({
			text: group.text,
			packages: [...group.packages],
		})),
		missing,
	};
}

/** 저작권자는 이름만 적는다. authors의 "이름 <메일>" 표기에서 메일 주소는 고지에 필요하지 않다. */
function holders(authors) {
	return authors.map((author) => author.replace(/\s*<[^>]*>/g, "").trim());
}

/** 패키지 하나를 이름·버전·출처·SPDX 식·저장소 주소가 있는 목록 줄로 적는다. */
function packageLine(item) {
	return `- ${item.name} ${item.version} (${item.ecosystem}) — ${item.license} — ${item.repository ?? item.registry ?? "저장소 주소 없음"}`;
}

/** 전문 안의 백틱보다 긴 울타리로 감싸 원문을 그대로 보존한다. */
function fenced(text) {
	const longest = Math.max(
		2,
		...(text.match(/`+/g) ?? []).map((run) => run.length),
	);
	const fence = "`".repeat(longest + 1);
	return `${fence}text\n${text}\n${fence}`;
}

/** 날짜나 설치 경로 없이 잠금 파일에만 좌우되는 고지 문서를 만든다. */
export function renderNotices(packages) {
	const { groups, missing } = groupTexts(packages);
	const mpl = packages
		.filter(({ license }) => /\bMPL-/i.test(license))
		.sort(comparePackages);
	const sections = [
		"# 제3자 소프트웨어 고지",
		`이 파일은 \`pnpm notices\`로 생성합니다. 손으로 고치지 않습니다.`,
		"MagnetLink 자체는 저장소의 `LICENSE`(MIT)를 따릅니다. 아래는 MagnetLink에 포함되는 제3자 패키지의 라이선스 고지입니다.",
		`대상 플랫폼: ${TARGET}`,
		"## Rust 표준 라이브러리",
		"- Rust 표준 라이브러리(std·core·alloc) — MIT OR Apache-2.0 — https://github.com/rust-lang/rust",
	];
	if (mpl.length)
		sections.push(
			"## MPL-2.0 소스 입수처",
			"다음 패키지의 소스 코드는 아래 주소에서 해당 버전으로 받을 수 있습니다.",
			mpl
				.map(
					(item) =>
						`- ${item.name} ${item.version} — ${item.license}\n  - 저장소: ${item.repository ?? "주소 없음"}\n  - 배포본: ${item.registry ?? "주소 없음"}`,
				)
				.join("\n"),
		);
	if (missing.length)
		sections.push(
			"## 라이선스 파일이 없는 패키지",
			"이 패키지들은 배포본에 라이선스 파일을 싣지 않아 식별자와 출처만 적습니다. 해당 식별자의 전문은 이 파일의 다른 절 또는 저장소에서 볼 수 있습니다.",
			missing
				.map((item) =>
					item.authors?.length
						? `${packageLine(item)}\n  - 저작권자(패키지의 authors): ${holders(item.authors).join(", ")}`
						: packageLine(item),
				)
				.join("\n"),
		);
	sections.push("## 라이선스 전문");
	for (const [index, group] of groups.entries())
		sections.push(
			`### 전문 ${index + 1}`,
			group.packages.map(packageLine).join("\n"),
			fenced(group.text),
		);
	return {
		content: `${sections.join("\n\n")}\n`,
		packages: packages.length,
		texts: groups.length,
		missing: missing.length,
	};
}

/** 잠금 파일에 고정된 의존성을 cargo와 pnpm에서 읽는다. */
function collectPackages() {
	const read = (program, args) =>
		JSON.parse(
			execFileSync(program, args, {
				cwd: project,
				encoding: "utf8",
				maxBuffer: 64 * 1024 * 1024,
			}),
		);
	return [
		...collectRust(
			read("cargo", [
				"metadata",
				"--locked",
				"--format-version",
				"1",
				"--filter-platform",
				TARGET,
				"--manifest-path",
				"src-tauri/Cargo.toml",
			]),
		),
		...collectNpm(read("pnpm", ["licenses", "list", "--prod", "--json"])),
	];
}

/** 고지 파일을 쓰고 요약하거나, 검사 모드에서는 쓰지 않고 저장소 파일과 비교한다. */
export function updateNotices(
	packages,
	{ root = project, check = false, log = console.log } = {},
) {
	checkLicenses(packages);
	const result = renderNotices(packages);
	const file = path.join(root, OUTPUT);
	if (check) {
		if (
			!fs.existsSync(file) ||
			fs.readFileSync(file, "utf8") !== result.content
		)
			throw new Error(
				`${OUTPUT}가 현재 의존성과 다릅니다. 의존성이 바뀌었으니 \`pnpm notices\`를 실행하세요.`,
			);
	} else fs.writeFileSync(file, result.content);
	log(
		`${OUTPUT} ${check ? "확인" : "생성"}: 패키지 ${result.packages}개, 고유 전문 ${result.texts}개, 라이선스 파일 없는 패키지 ${result.missing}개, ${Buffer.byteLength(result.content)}바이트`,
	);
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	if (args.length > 1 || (args.length === 1 && args[0] !== "--check"))
		throw new Error("인자는 --check만 지정할 수 있습니다.");
	try {
		updateNotices(collectPackages(), { check: args[0] === "--check" });
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
