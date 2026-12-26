import { z } from "zod";

const requirementSchema = z.object({
  text: z.string().min(1),
  importance: z.enum(["required", "nice"]),
  match: z.enum(["yes", "partial", "no"]),
  evidence: z.string(),
});

export const evaluationSchema = z.object({
  requirements: z.array(requirementSchema).min(1),
});

export type Requirement = z.infer<typeof requirementSchema>;

const IMPORTANCE_WEIGHT = { required: 2, nice: 1 };
const MATCH_VALUE = { yes: 1, partial: 0.5, no: 0 };

/** Returns null when the model output is invalid, so the caller can ask again. */
export function parseRequirements(output: string): Requirement[] | null {
  try {
    return evaluationSchema.parse(parseJson(output)).requirements;
  } catch {
    return null;
  }
}

/** Throws if there is no valid object in the model output. */
export function parseJson(output: string): unknown {
  // The model may wrap the object in a Markdown fence or add text around it.
  const json = output.slice(output.indexOf("{"), output.lastIndexOf("}") + 1);
  try {
    return JSON.parse(json);
  } catch {
    // The original message quotes the output, which can have the resume in it.
    throw new Error("The model did not answer with JSON");
  }
}

/** Drops quotes that are not in the resume. A "yes" without a real quote counts as "partial". */
export function verifyEvidence(requirements: Requirement[], resume: string): Requirement[] {
  const resumeWords = normalize(resume);
  return requirements.map((requirement) => {
    const quote = normalize(requirement.evidence);
    if (quote !== "" && ` ${resumeWords} `.includes(` ${quote} `)) return requirement;
    return { ...requirement, evidence: "", match: requirement.match === "yes" ? "partial" : requirement.match };
  });
}

export function computeScore(requirements: Requirement[]): number {
  let earned = 0;
  let maximum = 0;
  for (const { importance, match } of requirements) {
    earned += IMPORTANCE_WEIGHT[importance] * MATCH_VALUE[match];
    maximum += IMPORTANCE_WEIGHT[importance];
  }
  return Math.round((100 * earned) / maximum);
}

function normalize(text: string): string {
  // NFKC unifies composed accents and the ligatures found in PDFs.
  // A trailing "+" or "#" is part of the word: "C++" and "C#" are not "C".
  const words = text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+[+#]*/gu);
  return (words ?? []).join(" ");
}
