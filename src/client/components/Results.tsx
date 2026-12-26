import type { ResultsResponse, SearchState, VacancyResult } from "../../shared/api";
import { cancelSearch, type Session, startSearch } from "../api";
import { useRequest } from "../useRequest";

const MATCH_LABELS = { yes: "Yes", partial: "Partial", no: "No" };

interface ResultsProps {
  session: Session;
  results: ResultsResponse;
  /** The connection is lost and the page tries to restore it. */
  isOffline: boolean;
}

export function Results({ session, results: { search, results }, isOffline }: ResultsProps) {
  const { pending, error, run } = useRequest();
  const isRunning = search?.status === "running";

  return (
    <section>
      <h2>Your results</h2>
      {isOffline && <p role="alert">The connection is lost, so the progress may be out of date. Reconnecting…</p>}
      <SearchProgress search={search} />
      {results.length > 0 && (
        <ol className="vacancies">
          {results.map((vacancy) => (
            <Vacancy key={vacancy.id} vacancy={vacancy} />
          ))}
        </ol>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button type="button" disabled={pending || isRunning} onClick={() => run(() => startSearch(session))}>
          {results.length > 0 ? "Find more" : "Find vacancies"}
        </button>
        {isRunning && (
          <button type="button" className="secondary" disabled={pending} onClick={() => run(() => cancelSearch(session))}>
            Stop search
          </button>
        )}
      </div>
    </section>
  );
}

function SearchProgress({ search }: { search: SearchState | null }) {
  const isRunning = search?.status === "running";
  const counter = isRunning && search.total > 0 ? `${search.done} of ${search.total}` : undefined;
  return (
    <>
      <div role="status">
        <p>
          {describeStage(search)}
          {/* Hidden from screen readers, which would read out every change of it. The bar has the same numbers. */}
          {counter && <span aria-hidden="true">: {counter}</span>}
        </p>
        {search?.isRetrying && <p>The AI model is busy, trying again…</p>}
        {search?.message && <p>{search.message}</p>}
      </div>
      {/* Without a value the bar only shows that something is going on. */}
      {isRunning && (
        <progress
          aria-label="Search progress"
          aria-valuetext={counter}
          max={search.total || 1}
          value={counter && search.done}
        />
      )}
    </>
  );
}

const STAGES = {
  loading: "Loading the vacancy list…",
  ranking: "Ranking the vacancies",
  evaluating: "Evaluating the best ones",
};

function describeStage(search: SearchState | null): string {
  if (!search) return "No search has been started yet.";
  const { status, stage, done, total } = search;
  if (status === "running") return STAGES[stage];
  // The message tells the rest.
  if (total === 0) return "";
  return `${stage === "ranking" ? "Ranked" : "Evaluated"} ${done} of ${total} vacancies.`;
}

function Vacancy({ vacancy }: { vacancy: VacancyResult }) {
  const gaps = vacancy.requirements.filter(({ match }) => match !== "yes");
  return (
    <li>
      <p className="score">
        {vacancy.score}
        <small> / 100</small>
      </p>
      <h3>
        <a href={vacancy.url} target="_blank" rel="noopener noreferrer">
          {vacancy.title}
        </a>
        {vacancy.isNew && <span className="new">New</span>}
      </h3>
      <p className="muted">{vacancy.locations.join(" · ")}</p>
      {gaps.length > 0 ? (
        <>
          <h4>Gaps</h4>
          <ul>
            {gaps.map(({ text, match }, index) => (
              <li key={index}>
                {text}
                {match === "partial" && <span className="muted"> (partly met)</span>}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p>No gaps found.</p>
      )}
      <details>
        <summary>All requirements ({vacancy.requirements.length})</summary>
        <ul className="requirements">
          {vacancy.requirements.map(({ text, importance, match, evidence }, index) => (
            <li key={index}>
              <strong>{MATCH_LABELS[match]}</strong> {text}
              {importance === "nice" && <span className="muted"> (nice to have)</span>}
              {evidence && <blockquote>{evidence}</blockquote>}
            </li>
          ))}
        </ul>
      </details>
    </li>
  );
}
