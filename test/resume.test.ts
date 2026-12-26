import { expect, it, vi } from "vitest";
import { MAX_PDF_BYTES, MAX_RESUME_CHARS } from "../src/server/config";
import { readResume } from "../src/server/resume";

// The layout is copied from a real toMarkdown answer with `metadata: false`, the resume is invented.
const CONVERTED_PDF = `# resume.pdf
## Contents
### Page 1
# Jane Example


jane@example.com | +1 (555) 010-0199 |[github.com/jane-example](https://github.com/jane-example)

![photo]()

## Experience

### Senior Engineer, Example Corp (2018-2024)


- Served 10,000,000 users




### Page 2

Second page

`;

function converterReturning(result: { data: string } | { error: string }) {
  const file = { id: "1", name: "resume.pdf", mimeType: "application/pdf" };
  return {
    toMarkdown: vi.fn(
      async (_file: MarkdownDocument, _options?: ConversionRequestOptions): Promise<ConversionResponse> =>
        "data" in result ? { ...file, format: "markdown", tokens: 1, ...result } : { ...file, format: "error", ...result },
    ),
  };
}

const unusedConverter = converterReturning({ error: "must not be called" });
const pdf = new Blob(["%PDF-1.7\n..."]);

it("returns the text of a PDF without service headings, image placeholders and contacts", async () => {
  const converter = converterReturning({ data: CONVERTED_PDF });

  expect(await readResume(pdf, converter)).toEqual({
    text: `# Jane Example

 |  |[github.com/jane-example](https://github.com/jane-example)

## Experience

### Senior Engineer, Example Corp (2018-2024)

- Served 10,000,000 users

Second page`,
  });
  // The real service throws on a blob without a type and adds the document author unless metadata is off.
  const [file, options] = converter.toMarkdown.mock.calls[0]!;
  expect(file.blob.type).toBe("application/pdf");
  // Images could be described by a paid model.
  expect(options?.conversionOptions?.pdf).toEqual({ metadata: false, images: { convert: false } });
});

it("accepts pasted text without calling the converter", async () => {
  expect(await readResume("  Jane Example\nEngineer\n", unusedConverter)).toEqual({ text: "Jane Example\nEngineer" });
  expect(unusedConverter.toMarkdown).not.toHaveBeenCalled();
});

it.each([
  "jane.example+jobs@mail.example.co.uk",
  "+1 (555) 010-0199",
  "+15550100199",
  "+44 (0)20 7946 0958",
  "+380 (00) 123-45-67",
  "0044 20 7946 0958",
  "020 7946 0958",
  "07700 900123",
  "01 99 00 12 34",
  "(555) 010-0199",
  "555-010-0199",
  "1-555-010-0199",
])("removes the contact %s", async (contact) => {
  expect(await readResume(`Contact: ${contact}, Engineer 2018-2024`, unusedConverter)).toEqual({
    text: "Contact: , Engineer 2018-2024",
  });
});

it("keeps a year that follows a phone number", async () => {
  expect(await readResume("Engineer +1 555 010 0199 2018-2024", unusedConverter)).toEqual({
    text: "Engineer  2018-2024",
  });
});

it.each([
  "2018-2024",
  "2019 - 2023",
  "01.02.2019 - 03.04.2023",
  "01-02-2019 03-04-2023",
  "04.2019-06.2023",
  "09.2019-2020",
  "05/2019 – 11/2023",
  "2019-01-15 2023-02-20",
  "2015 2016 2017 2018",
  "10,000,000 users",
  "10 000 000 users",
  "+10 000 000 users",
  "1.5 billion requests, 1000000000 events",
  "99.99%",
  "ISO 27001",
  "Node 22.11.0, Chrome 131.0.6778.86",
  "192.168.100.200",
  "$1,250,000.00",
  "@cloudflare/workers-types@4.20250101.0",
])("keeps %s", async (value) => {
  const text = `Achieved: ${value}.`;
  expect(await readResume(text, unusedConverter)).toEqual({ text });
});

it("rejects a PDF over the size limit before converting it", async () => {
  const large = new Blob(["%PDF-1.7\n", new Uint8Array(MAX_PDF_BYTES)]);

  expect(await readResume(large, unusedConverter)).toEqual({ rejected: "pdf_too_large" });
  expect(unusedConverter.toMarkdown).not.toHaveBeenCalled();
});

it("rejects a file that only claims to be a PDF", async () => {
  const image = new File(["\x89PNG\r\n"], "resume.pdf", { type: "application/pdf" });

  expect(await readResume(image, unusedConverter)).toEqual({ rejected: "not_pdf" });
  expect(unusedConverter.toMarkdown).not.toHaveBeenCalled();
});

it("rejects a damaged or password-protected PDF", async () => {
  const converter = converterReturning({ error: "Invalid PDF: No password given" });

  expect(await readResume(pdf, converter)).toEqual({ rejected: "unreadable_pdf" });
});

it("rejects a scan: a PDF without text", async () => {
  const converter = converterReturning({ data: "# resume.pdf\n## Contents\n### Page 1\n\n![scan]()\n\n### Page 2\n\n\n" });

  expect(await readResume(pdf, converter)).toEqual({ rejected: "no_text" });
});

it("rejects empty pasted text", async () => {
  expect(await readResume(" \n\n ", unusedConverter)).toEqual({ rejected: "no_text" });
});

it("applies the length limit to the cleaned text", async () => {
  const longest = "a".repeat(MAX_RESUME_CHARS);

  expect(await readResume(`${longest}\n\njane@example.com`, unusedConverter)).toEqual({ text: longest });
  expect(await readResume(`${longest}a`, unusedConverter)).toEqual({ rejected: "text_too_long" });
});
