import { useAgentChat, type UseAgentChatOptions } from "@cloudflare/ai-chat/react";
import { isToolUIPart, type UIMessage } from "ai";
import { useState } from "react";
import { MAX_MESSAGE_CHARS } from "../../server/config";

/** The only example that makes sense without results. */
const FIND_MORE = "Find more, I want to work remotely";
const EXAMPLES = ["Why is the first vacancy the best match?", "Which gaps come up most often?", FIND_MORE];

interface ChatProps {
  agent: UseAgentChatOptions["agent"];
  initialMessages: UIMessage[];
  hasResults: boolean;
  isSearching: boolean;
}

export function Chat({ agent, initialMessages, hasResults, isSearching }: ChatProps) {
  const [text, setText] = useState("");
  const { messages, sendMessage, stop, status, isStreaming, isRecovering, error } = useAgentChat({
    agent,
    // The hook would keep the history in a cache that does not know about sessions, and could not show an error.
    getInitialMessages: null,
    messages: initialMessages,
  });
  // Until the first result there is nothing to ask about, and a useless answer would count in the daily limit.
  const isLocked = isSearching && !hasResults;
  const isAnswering = status === "submitted" || isStreaming || isRecovering;
  const lastMessage = messages.at(-1);
  const activity = isAnswering ? describeActivity(lastMessage) : "";
  const isEmptyAnswer = !isAnswering && lastMessage?.role === "assistant" && !hasText(lastMessage);

  return (
    <section className="chat">
      <h2>Ask about your results</h2>
      {messages.length === 0 && (
        <div className="examples">
          {(hasResults || isSearching ? EXAMPLES : [FIND_MORE]).map((example) => (
            <button
              key={example}
              type="button"
              className="secondary"
              disabled={isLocked}
              onClick={() => sendMessage({ text: example })}
            >
              {example}
            </button>
          ))}
        </div>
      )}
      <div className="log" role="log" aria-label="Chat" aria-busy={isAnswering} tabIndex={0}>
        <div>
          {messages.map((message) => (
            <Message key={message.id} message={message} />
          ))}
          {activity && <p className="muted">{activity}</p>}
        </div>
      </div>
      {error && <p role="alert">{error.message}</p>}
      {!error && isEmptyAnswer && <p role="alert">There is no answer to this message. Send it again.</p>}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (isLocked || isAnswering || !text.trim()) return;
          void sendMessage({ text });
          setText("");
        }}
      >
        <label htmlFor="message">Message, up to {MAX_MESSAGE_CHARS.toLocaleString("en")} characters</label>
        {isLocked && <p id="message-hint">You can ask questions as soon as the first result is here.</p>}
        <textarea
          id="message"
          aria-describedby={isLocked ? "message-hint" : undefined}
          disabled={isLocked}
          rows={2}
          maxLength={MAX_MESSAGE_CHARS}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            // Enter also ends the input of a Japanese or Chinese word.
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }}
        />
        <div className="actions">
          <button type="submit" disabled={isLocked || isAnswering}>
            Send
          </button>
          {isAnswering && (
            <button type="button" className="secondary" onClick={stop}>
              Stop
            </button>
          )}
        </div>
      </form>
    </section>
  );
}

function Message({ message }: { message: UIMessage }) {
  const isUser = message.role === "user";
  const texts = message.parts
    .map((part) => (part.type === "text" ? part.text.trim() : ""))
    .filter((text) => text !== "")
    .map((text) => (isUser ? text : removeMarks(text)));
  if (texts.length === 0) return null;
  return (
    <div className={`message ${message.role}`}>
      <h3>{isUser ? "You" : "Assistant"}</h3>
      {texts.map((text, index) => (
        <p key={index}>{text}</p>
      ))}
    </div>
  );
}

function hasText({ parts }: UIMessage): boolean {
  return parts.some((part) => part.type === "text" && part.text.trim() !== "");
}

/** The model writes bold text and headings in Markdown. Its lists and line breaks read well as they are. */
function removeMarks(text: string): string {
  return text.replace(/\*\*|^#+ /gm, "");
}

/** Tells what the model does until its text appears. */
function describeActivity(message: UIMessage | undefined): string {
  const part = message?.role === "assistant" ? message.parts.at(-1) : undefined;
  if (part && isToolUIPart(part)) return "Looking at the vacancies…";
  return part?.type === "text" && part.text ? "" : "Thinking…";
}
