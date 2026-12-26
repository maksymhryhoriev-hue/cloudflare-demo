import { useState } from "react";
import { MAX_PDF_BYTES, MAX_RESUME_CHARS, SESSION_TTL_MS } from "../../server/config";
import { type Session, uploadResume } from "../api";
import { useRequest } from "../useRequest";

const MAX_PDF_MB = MAX_PDF_BYTES / 1024 / 1024;
const MAX_CHARS = MAX_RESUME_CHARS.toLocaleString("en");
const TTL_DAYS = SESSION_TTL_MS / (24 * 60 * 60 * 1000);

interface ResumeUploadProps {
  session: Session;
  onUploaded: () => void;
}

export function ResumeUpload({ session, onUploaded }: ResumeUploadProps) {
  const [format, setFormat] = useState<"pdf" | "text">("pdf");
  const [file, setFile] = useState<File | null>(null);
  const [text, setText] = useState("");
  const { pending, error, run } = useRequest();

  function submit() {
    return run(async () => {
      await uploadResume(session, format === "pdf" ? checkFile(file) : checkText(text));
      onUploaded();
    });
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <h2>Upload your resume</h2>
      <ul>
        <li>Your resume is processed by AI models on Cloudflare Workers AI.</li>
        <li>
          Email addresses and phone numbers in common formats are removed before the models read it. A PDF is first
          converted to text by Workers AI as it is. Other details, such as your name, stay in the text.
        </li>
        <li>Your data is deleted after {TTL_DAYS} days without activity.</li>
      </ul>

      <fieldset disabled={pending}>
        <legend>Format</legend>
        <label>
          <input type="radio" name="format" checked={format === "pdf"} onChange={() => setFormat("pdf")} />
          PDF file
        </label>
        <label>
          <input
            type="radio"
            name="format"
            checked={format === "text"}
            onChange={() => {
              setFormat("text");
              // The file input is removed from the page and comes back empty.
              setFile(null);
            }}
          />
          Text
        </label>
      </fieldset>

      {format === "pdf" ? (
        <>
          <label htmlFor="resume-file">Resume in PDF, up to {MAX_PDF_MB} MB</label>
          <input
            id="resume-file"
            type="file"
            accept="application/pdf,.pdf"
            disabled={pending}
            onChange={(event) => setFile(event.target.files?.[0] ?? null)}
          />
        </>
      ) : (
        <>
          <label htmlFor="resume-text">Resume text, up to {MAX_CHARS} characters</label>
          <textarea
            id="resume-text"
            rows={12}
            disabled={pending}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </>
      )}

      {error && <p role="alert">{error}</p>}
      <button type="submit" disabled={pending}>
        {pending ? "Uploading…" : "Upload and find vacancies"}
      </button>
    </form>
  );
}

// Only a fast answer to obvious mistakes: the server checks everything itself.
function checkFile(file: File | null): File {
  if (!file) throw new Error("Choose a PDF file.");
  if (file.size === 0) throw new Error("The file is empty.");
  if (file.size > MAX_PDF_BYTES) throw new Error(`The file is larger than ${MAX_PDF_MB} MB.`);
  return file;
}

function checkText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("Paste the text of your resume.");
  if (trimmed.length > MAX_RESUME_CHARS) {
    throw new Error(`The text has ${trimmed.length.toLocaleString("en")} characters, the limit is ${MAX_CHARS}.`);
  }
  return trimmed;
}
