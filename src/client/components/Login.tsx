import { type ReactNode, useId, useState } from "react";
import { MIN_PASSWORD_CHARS } from "../../server/config";
import { createSession, login } from "../api";
import { useRequest } from "../useRequest";

interface LoginProps {
  /** Why the user is back on this screen, otherwise empty. */
  notice: string;
  onLogin: (token: string) => void;
}

// The session cookie is HttpOnly, so the page cannot know whether there is a session to open. It offers both.
export function Login({ notice, onLogin }: LoginProps) {
  const [submitted, setSubmitted] = useState<"open" | "new">("open");
  const { pending, error, run } = useRequest();

  return (
    <>
      {notice && (
        <p role="status" className="notice" tabIndex={-1} ref={focus}>
          {notice}
        </p>
      )}
      <div className="columns">
        <PasswordForm
          title="Open your session"
          label="Password"
          autoComplete="current-password"
          button="Open session"
          pending={pending}
          error={submitted === "open" ? error : ""}
          onSubmit={(password) => {
            setSubmitted("open");
            void run(async () => onLogin(await login(password)));
          }}
        >
          <p>For a session you started earlier in this browser.</p>
        </PasswordForm>
        <PasswordForm
          title="Start a new session"
          label={`New password (at least ${MIN_PASSWORD_CHARS} characters)`}
          autoComplete="new-password"
          minLength={MIN_PASSWORD_CHARS}
          button="Start new session"
          pending={pending}
          error={submitted === "new" ? error : ""}
          onSubmit={(password) => {
            setSubmitted("new");
            void run(async () => onLogin(await createSession(password)));
          }}
        >
          <p>
            A forgotten password cannot be recovered, so choose one you will remember. A new session replaces the link
            to the old one in this browser: you will not be able to open the old one again.
          </p>
        </PasswordForm>
      </div>
    </>
  );
}

// The screen that had the focus is gone. Defined outside the component, so it runs only when the notice appears.
function focus(element: HTMLElement | null) {
  element?.focus();
}

interface PasswordFormProps {
  title: string;
  label: string;
  autoComplete: string;
  minLength?: number;
  button: string;
  pending: boolean;
  error: string;
  onSubmit: (password: string) => void;
  children: ReactNode;
}

function PasswordForm(props: PasswordFormProps) {
  const [password, setPassword] = useState("");
  const inputId = useId();

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        props.onSubmit(password);
      }}
    >
      <h2>{props.title}</h2>
      {props.children}
      <label htmlFor={inputId}>{props.label}</label>
      <input
        id={inputId}
        type="password"
        required
        minLength={props.minLength}
        autoComplete={props.autoComplete}
        value={password}
        onChange={(event) => setPassword(event.target.value)}
      />
      {props.error && <p role="alert">{props.error}</p>}
      <button type="submit" disabled={props.pending}>
        {props.button}
      </button>
    </form>
  );
}
