import { describe, expect, test } from "bun:test";
import { TEST_NOW, testSeam } from "./testing.ts";

describe("testSeam", () => {
	test("now() is the fixed clock and setNow changes it", () => {
		const seam = testSeam("/t");
		expect<unknown>(seam.now()).toBe(TEST_NOW);
		expect<unknown>(seam.now()).toBe(TEST_NOW);
		seam.setNow(TEST_NOW + 5);
		expect<unknown>(seam.now()).toBe(TEST_NOW + 5);
	});

	test("randomHex counts up and pads to the width asked for", () => {
		const seam = testSeam("/t");
		expect<unknown>(seam.randomHex(1)).toBe("01");
		expect<unknown>(seam.randomHex(1)).toBe("02");
		expect<unknown>(seam.randomHex(2)).toBe("0003");
		expect<unknown>(seam.randomHex(8)).toBe("0000000000000004");
		expect<unknown>(testSeam("/t").randomHex(1)).toBe("01"); // each seam counts for itself
	});

	test("isInteractive is false by default and settable", () => {
		const seam = testSeam("/t");
		expect<unknown>(seam.isInteractive()).toBe(false);
		seam.setInteractive(true);
		expect<unknown>(seam.isInteractive()).toBe(true);
		seam.setInteractive(false);
		expect<unknown>(seam.isInteractive()).toBe(false);
		expect<unknown>(testSeam("/t", { interactive: true }).isInteractive()).toBe(
			true,
		);
	});

	test("setStdin makes readStdin return the text, or too-long over the cap", async () => {
		const seam = testSeam("/t");
		expect<unknown>(await seam.readStdin(10)).toEqual({ text: "" });
		seam.setStdin("hello");
		expect<unknown>(await seam.readStdin(10)).toEqual({ text: "hello" });
		expect<unknown>(await seam.readStdin(4)).toBe("too-long");
	});
});
