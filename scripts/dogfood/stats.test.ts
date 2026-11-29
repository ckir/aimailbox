import { describe, expect, test } from "bun:test";
import { falseAlarmStage, wilson } from "./stats.ts";

describe("wilson", () => {
	test("the upper bound of zero out of 20, 40 and 80", () => {
		expect<number>(Math.abs(wilson(0, 20).high - 0.161)).toBeLessThan(0.001);
		expect<number>(Math.abs(wilson(0, 40).high - 0.088)).toBeLessThan(0.001);
		expect<number>(Math.abs(wilson(0, 80).high - 0.046)).toBeLessThan(0.001);
	});

	test("zero successes has a lower bound of exactly 0", () => {
		expect<number>(wilson(0, 20).low).toBe(0);
	});

	test("all successes has an upper bound of exactly 1", () => {
		expect<number>(wilson(20, 20).high).toBe(1);
		expect<number>(wilson(1, 1).high).toBe(1);
	});

	test("a middle value is symmetric around the centre and inside 0..1", () => {
		const { low, high } = wilson(10, 20);
		expect<number>(Math.abs(low + high - 1)).toBeLessThan(1e-12);
		expect<boolean>(low > 0 && high < 1 && low < 0.5 && high > 0.5).toBe(true);
	});

	test("n of 0 throws RangeError", () => {
		expect(() => wilson(0, 0)).toThrow(RangeError);
	});

	test("a bad n or a bad success count throws RangeError", () => {
		expect(() => wilson(0, -1)).toThrow(RangeError);
		expect(() => wilson(0, 2.5)).toThrow(RangeError);
		expect(() => wilson(0, Number.NaN)).toThrow(RangeError);
		expect(() => wilson(-1, 20)).toThrow(RangeError);
		expect(() => wilson(21, 20)).toThrow(RangeError);
		expect(() => wilson(1.5, 20)).toThrow(RangeError);
	});
});

describe("falseAlarmStage", () => {
	const at20 = [
		"pass",
		"pass",
		"expand",
		"expand",
		"revise",
		"revise",
		"revise",
	] as const;
	for (const [alarms, expected] of at20.entries()) {
		test(`n = 20, ${alarms} alarms is ${expected}`, () => {
			expect<string>(falseAlarmStage(alarms, 20)).toBe(expected);
		});
	}

	const at40 = [
		"pass",
		"pass",
		"pass",
		"ambiguous",
		"ambiguous",
		"revise",
		"revise",
		"revise",
	] as const;
	for (const [alarms, expected] of at40.entries()) {
		test(`n = 40, ${alarms} alarms is ${expected}`, () => {
			expect<string>(falseAlarmStage(alarms, 40)).toBe(expected);
		});
	}

	test("the extremes are accepted", () => {
		expect<string>(falseAlarmStage(20, 20)).toBe("revise");
		expect<string>(falseAlarmStage(40, 40)).toBe("revise");
	});

	test("any other n throws RangeError", () => {
		expect(() => falseAlarmStage(0, 30 as 20)).toThrow(RangeError);
		expect(() => falseAlarmStage(0, 0 as 20)).toThrow(RangeError);
	});

	test("alarms that are not integers from 0 to n throw RangeError", () => {
		expect(() => falseAlarmStage(-1, 20)).toThrow(RangeError);
		expect(() => falseAlarmStage(21, 20)).toThrow(RangeError);
		expect(() => falseAlarmStage(41, 40)).toThrow(RangeError);
		expect(() => falseAlarmStage(1.5, 20)).toThrow(RangeError);
		expect(() => falseAlarmStage(Number.NaN, 40)).toThrow(RangeError);
	});
});
