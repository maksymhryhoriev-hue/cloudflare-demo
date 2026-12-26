import type { UIMessage } from "ai";
import { useEffect, useState } from "react";
import type { ResultsResponse } from "../shared/api";
import { getMessages, getResults, type Session } from "./api";
import { DeleteSession } from "./components/DeleteSession";
import { Login } from "./components/Login";
import { Matches } from "./components/Matches";
import { ResumeUpload } from "./components/ResumeUpload";
import { useRequest } from "./useRequest";

/** The notice tells why the user is on the login screen. */
type AppState = { session: Session } | { session: null; notice: string };

export function App() {
  const [state, setState] = useState<AppState>({ session: null, notice: "" });

  function openSession(token: string) {
    const session: Session = {
      token,
      onExpired() {
        const notice = "Your access has expired. Enter the password again to continue.";
        // A late answer to an old token must not close a session opened after it.
        setState((current) => (current.session === session ? { session: null, notice } : current));
      },
    };
    setState({ session });
  }

  function showDeleted() {
    setState({ session: null, notice: "Everything is deleted: your resume, results and chat." });
  }

  return (
    <main>
      <header>
        <h1>Cloudflare job match</h1>
        <p>Upload your resume and get the ten Cloudflare vacancies that fit it best.</p>
        <p>An unofficial project, not affiliated with Cloudflare.</p>
      </header>
      {state.session ? (
        <Workspace session={state.session} onDeleted={showDeleted} />
      ) : (
        <Login notice={state.notice} onLogin={openSession} />
      )}
    </main>
  );
}

interface WorkspaceProps {
  session: Session;
  onDeleted: () => void;
}

/** Everything that needs a token. It is unmounted as soon as the token stops working. */
function Workspace({ session, onDeleted }: WorkspaceProps) {
  const [loaded, setLoaded] = useState<{ results: ResultsResponse; messages: UIMessage[] } | null>(null);
  const { error, run } = useRequest();

  function load() {
    return run(async () => {
      setLoaded(null);
      const results = await getResults(session);
      setLoaded({ results, messages: results.hasResume ? await getMessages(session) : [] });
    });
  }

  useEffect(() => {
    void load();
  }, [session]);

  if (error) {
    return (
      <section>
        <p role="alert">{error}</p>
        <button type="button" onClick={load}>
          Try again
        </button>
      </section>
    );
  }
  if (!loaded) return <p role="status">Loading…</p>;
  return (
    <>
      {loaded.results.hasResume ? (
        <Matches session={session} initialResults={loaded.results} initialMessages={loaded.messages} />
      ) : (
        <ResumeUpload session={session} onUploaded={load} />
      )}
      <DeleteSession session={session} onDeleted={onDeleted} />
    </>
  );
}
