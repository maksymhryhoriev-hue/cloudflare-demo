import { deleteSession, type Session } from "../api";
import { useRequest } from "../useRequest";

interface DeleteSessionProps {
  session: Session;
  onDeleted: () => void;
}

export function DeleteSession({ session, onDeleted }: DeleteSessionProps) {
  const { pending, error, run } = useRequest();

  function confirm() {
    return run(async () => {
      await deleteSession(session);
      onDeleted();
    });
  }

  return (
    <details className="delete">
      <summary>Delete everything</summary>
      <p>Your resume, results, chat and password will be erased. This cannot be undone.</p>
      {error && <p role="alert">{error}</p>}
      <button type="button" disabled={pending} onClick={confirm}>
        {pending ? "Deleting…" : "Yes, delete everything"}
      </button>
    </details>
  );
}
