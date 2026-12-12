import assert from "node:assert/strict";
import test from "node:test";
import { checkIdentity, checkTag, versions } from "./release.mjs";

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
						commonName: "MagnetLink",
						sha1: "invalid",
					}),
				".",
			),
		/pin/,
	);
});
