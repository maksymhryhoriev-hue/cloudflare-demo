import { MAX_PDF_BYTES, MAX_RESUME_CHARS } from "./config";

export type ResumeRejection = "pdf_too_large" | "not_pdf" | "unreadable_pdf" | "no_text" | "text_too_long";
export type ResumeResult = { text: string } | { rejected: ResumeRejection };

// The part of `env.AI` used here, small enough to replace in tests.
type MarkdownConverter = {
  toMarkdown(file: MarkdownDocument, options?: ConversionRequestOptions): Promise<ConversionResponse>;
};

/** Accepts an uploaded PDF or pasted text. A failed call to the conversion service is thrown, not returned. */
export async function readResume(input: Blob | string, ai: MarkdownConverter): Promise<ResumeResult> {
  if (typeof input === "string") {
    return cleanResume(input);
  }
  if (input.size > MAX_PDF_BYTES) {
    return { rejected: "pdf_too_large" };
  }
  if (!(await isPdf(input))) {
    return { rejected: "not_pdf" };
  }
  const converted = await ai.toMarkdown(
    // toMarkdown fails on a blob without a type, and the type sent by the browser is not trusted.
    { name: "resume.pdf", blob: new Blob([input], { type: "application/pdf" }) },
    // The docs do not say whether images in a PDF are described by a paid model.
    { conversionOptions: { pdf: { metadata: false, images: { convert: false } } } },
  );
  if (converted.format === "error") {
    return { rejected: "unreadable_pdf" };
  }
  return cleanResume(removeConversionMarkup(converted.data));
}

async function isPdf(file: Blob): Promise<boolean> {
  // Some generators put a few bytes before the signature, readers accept it within the first 1024.
  const start = await file.slice(0, 1024).arrayBuffer();
  return new TextDecoder("latin1").decode(start).includes("%PDF-");
}

/** Removes the headings toMarkdown adds even without metadata, and image placeholders: a scan has nothing else. */
function removeConversionMarkup(markdown: string): string {
  return markdown
    .replace(/^(?:# resume\.pdf|## Contents|### Page \d+)$/gm, "")
    .replace(/!\[[^[\]\n]*\]\(\)/g, "");
}

function cleanResume(raw: string): ResumeResult {
  const text = removeContacts(raw).replace(/\n{3,}/g, "\n\n").trim();
  if (!/\p{L}/u.test(text)) {
    return { rejected: "no_text" };
  }
  if (text.length > MAX_RESUME_CHARS) {
    return { rejected: "text_too_long" };
  }
  return { text };
}

const EMAIL = /(?<![\p{L}\d._%+-])[\p{L}\d._%+-]+@[\p{L}\d.-]+\.\p{L}{2,}/gu;

// Only recognisable phone formats: any looser rule also matches years, dates and large numbers.
const PHONES = [
  // International: "+" or "00" and 10-13 digits. The upper bound keeps a year that follows the number.
  /(?:\+|(?<![\w.,])00)\d(?:[ \u00a0().-]{0,2}\d){9,12}(?!\d)/g,
  // National with a leading zero, 10-11 digits, but not a date such as 01.02.2019 or 04.2019.
  /(?<!\w|\d[.,-])\(?(?!(?:\d\d[ .-]){1,2}(?:19|20)\d\d(?!\d))0\d(?:[ \u00a0().-]{0,2}\d){8,9}(?!\d)/g,
  // North American: 555-010-0199, (555) 010-0199.
  /(?<!\w|\d[.,-])(?:1[ .-])?(?:\(\d{3}\) ?|\d{3}[ \u00a0.-])\d{3}[ \u00a0.-]\d{4}(?!\d)/g,
];

function removeContacts(text: string): string {
  return PHONES.reduce((result, phone) => result.replace(phone, ""), text.replace(EMAIL, ""));
}
