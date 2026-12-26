import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  computeScore,
  verifyEvidence,
  evaluationSchema,
  parseRequirements,
  type Requirement,
} from "../src/server/score";

function requirement(fields: Partial<Requirement> = {}): Requirement {
  return { text: "Go", importance: "required", match: "yes", evidence: "Go", ...fields };
}

describe("parseRequirements", () => {
  const requirements = [requirement(), requirement({ importance: "nice", match: "no", evidence: "" })];
  const json = JSON.stringify({ requirements }, null, 2);

  it.each([
    ["plain JSON", json],
    ["a json fence", `\`\`\`json\n${json}\n\`\`\``],
    ["text around a fence", `Here is the result:\n\`\`\`\n${json}\n\`\`\`\nDone.`],
  ])("accepts %s", (_name, output) => {
    expect(parseRequirements(output)).toEqual(requirements);
  });

  it.each([
    ["an empty answer", ""],
    ["text without JSON", "I cannot evaluate this vacancy."],
    ["truncated JSON", json.slice(0, -10)],
    ["an unknown match", JSON.stringify({ requirements: [{ ...requirement(), match: "maybe" }] })],
    ["an unknown importance", JSON.stringify({ requirements: [{ ...requirement(), importance: "high" }] })],
    ["a missing field", JSON.stringify({ requirements: [{ text: "Go", importance: "nice", match: "no" }] })],
    ["an empty requirement list", JSON.stringify({ requirements: [] })],
  ])("rejects %s", (_name, output) => {
    expect(parseRequirements(output)).toBeNull();
  });
});

it("has a schema that converts to JSON Schema for response_format", () => {
  expect(z.toJSONSchema(evaluationSchema)).toMatchObject({
    type: "object",
    required: ["requirements"],
    properties: {
      requirements: {
        type: "array",
        items: {
          type: "object",
          required: ["text", "importance", "match", "evidence"],
          properties: {
            importance: { enum: ["required", "nice"] },
            match: { enum: ["yes", "partial", "no"] },
          },
        },
      },
    },
  });
});

describe("verifyEvidence", () => {
  function matchAfterCheck(evidence: string, resume: string) {
    return verifyEvidence([requirement({ evidence })], resume)[0]?.match;
  }

  it.each([
    ["case, punctuation and whitespace", "built REST APIs in go", "Built  REST-APIs,\nin Go."],
    ["accents in another Unicode form", "Jose\u0301 Cafe\u0301", "José Café"],
    ["Cyrillic", "розробка сервісів", "Розробка  сервісів, Київ"],
    ["C++", "C++", "Languages: C, C++, Rust"],
    ["C#", "c#", "Languages: C#/F#"],
    [".NET", ".NET", "Used .NET Core"],
  ])("keeps yes when the quote differs only by form: %s", (_name, evidence, resume) => {
    expect(matchAfterCheck(evidence, resume)).toBe("yes");
  });

  it.each([
    ["is empty", "", "Go"],
    ["is only punctuation", " +#-... ", "C++, C# +#-..."],
    ["is not in the resume", "Led a team of 10", "Led a team of 5"],
    ["is only a part of a word", "Go", "Worked at Google"],
    ["is another language: C++", "C++", "Languages: C"],
    ["is another language: C", "C", "Languages: C++, C#"],
    ["is not in the resume (Cyrillic)", "керував командою", "Розробка сервісів"],
  ])("downgrades yes to partial when the quote %s", (_name, evidence, resume) => {
    expect(matchAfterCheck(evidence, resume)).toBe("partial");
  });

  it("drops an invented quote but keeps partial and no", () => {
    const requirements = [
      requirement({ match: "partial", evidence: "invented" }),
      requirement({ match: "no", evidence: "" }),
    ];

    expect(verifyEvidence(requirements, "Go")).toEqual([
      requirement({ match: "partial", evidence: "" }),
      requirement({ match: "no", evidence: "" }),
    ]);
  });
});

describe("computeScore", () => {
  it("weighs required items twice and rounds to an integer", () => {
    // (2 * 1 + 2 * 0.5 + 1 * 1 + 1 * 0) / 6 = 66.67%
    const requirements = [
      requirement({ match: "yes" }),
      requirement({ match: "partial" }),
      requirement({ importance: "nice", match: "yes" }),
      requirement({ importance: "nice", match: "no" }),
    ];

    expect(computeScore(requirements)).toBe(67);
  });

  it("covers the full range", () => {
    expect(computeScore([requirement({ match: "yes" })])).toBe(100);
    expect(computeScore([requirement({ match: "no" })])).toBe(0);
  });
});
