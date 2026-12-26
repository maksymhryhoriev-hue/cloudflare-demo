import { useAgent } from "agents/react";
import type { UIMessage } from "ai";
import { useState } from "react";
import type { ResultsResponse } from "../../shared/api";
import { getResults, type Session } from "../api";
import { Chat } from "./Chat";
import { Results } from "./Results";

interface MatchesProps {
  session: Session;
  initialResults: ResultsResponse;
  initialMessages: UIMessage[];
}

/** The results and the chat of a session. Both live on one WebSocket. */
export function Matches({ session, initialResults, initialMessages }: MatchesProps) {
  const [results, setResults] = useState(initialResults);
  const [isOffline, setIsOffline] = useState(false);

  const agent = useAgent({
    agent: "SessionAgent",
    basePath: "api/chat",
    query: { token: session.token },
    onOpen: () => setIsOffline(false),
    onError() {
      setIsOffline(true);
      // The browser does not tell why a connection was refused. If the token has expired, this request finds it out.
      // Its answer is not used: the next connection brings the current state, and it can be newer.
      getResults(session).catch(() => {});
    },
    onMessage(event) {
      const message = JSON.parse(event.data);
      if (message.type === "results") setResults(message);
    },
  });

  return (
    <div className="matches">
      <Results session={session} results={results} isOffline={isOffline} />
      <Chat
        agent={agent}
        initialMessages={initialMessages}
        hasResults={results.results.length > 0}
        isSearching={results.search?.status === "running"}
      />
    </div>
  );
}
