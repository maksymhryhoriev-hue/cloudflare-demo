import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { UIMessage } from "ai";
import { type ComponentProps } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { Chat } from "../../src/client/components/Chat";
import { MAX_MESSAGE_CHARS } from "../../src/server/config";

const useAgentChat = vi.hoisted(() => vi.fn());
vi.mock("@cloudflare/ai-chat/react", () => ({ useAgentChat }));

// Only the replaced hook would use it.
const agent = {} as ComponentProps<typeof Chat>["agent"];
const user = userEvent.setup();
const sendMessage = vi.fn();
const stop = vi.fn();

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function renderChat(
  state: { messages?: UIMessage[]; status?: string; error?: Error } = {},
  search = { hasResults: true, isSearching: false },
) {
  useAgentChat.mockReturnValue({ messages: [], status: "ready", sendMessage, stop, ...state });
  render(<Chat agent={agent} initialMessages={[]} {...search} />);
}

const question: UIMessage = { id: "1", role: "user", parts: [{ type: "text", text: "Why **62**?" }] };
const answer = (...parts: UIMessage["parts"]): UIMessage => ({ id: "2", role: "assistant", parts });
const input = () => screen.getByLabelText(/^Message/);
const sendButton = () => screen.getByRole("button", { name: "Send" });

test("an empty chat offers questions that are sent with one click", async () => {
  renderChat();

  await user.click(screen.getByRole("button", { name: "Which gaps come up most often?" }));

  expect(sendMessage).toHaveBeenCalledExactlyOnceWith({ text: "Which gaps come up most often?" });
});

const FIND_MORE = "Find more, I want to work remotely";
const ALL_EXAMPLES = ["Why is the first vacancy the best match?", "Which gaps come up most often?", FIND_MORE];

test.each([
  { name: "the first search runs", hasResults: false, isSearching: true, isLocked: true, examples: ALL_EXAMPLES },
  { name: "there are results", hasResults: true, isSearching: false, isLocked: false, examples: ALL_EXAMPLES },
  { name: "a search for more runs", hasResults: true, isSearching: true, isLocked: false, examples: ALL_EXAMPLES },
  { name: "nothing was found", hasResults: false, isSearching: false, isLocked: false, examples: [FIND_MORE] },
])("offers only what makes sense when $name", ({ hasResults, isSearching, isLocked, examples }) => {
  renderChat({}, { hasResults, isSearching });

  const buttons = screen.getAllByRole("button");
  expect(buttons.map((button) => button.textContent)).toEqual([...examples, "Send"]);
  for (const control of [...buttons, input()]) expect(control).toHaveProperty("disabled", isLocked);
  expect(screen.queryAllByText("You can ask questions as soon as the first result is here.")).toHaveLength(
    isLocked ? 1 : 0,
  );
});

test("sends any text as it is, with the button or Enter", async () => {
  renderChat();

  await user.type(input(), "/clear");
  await user.click(sendButton());
  await user.type(input(), "first{Shift>}{Enter}{/Shift}second{Enter}");

  expect(sendMessage.mock.calls).toEqual([[{ text: "/clear" }], [{ text: "first\nsecond" }]]);
  expect(input()).toHaveProperty("value", "");
});

test("does not send an empty message and limits the length", async () => {
  renderChat();

  await user.type(input(), "  {Enter}");

  expect(sendMessage).not.toHaveBeenCalled();
  expect(input()).toHaveProperty("maxLength", MAX_MESSAGE_CHARS);
});

test("shows messages as text without Markdown marks and tool data", () => {
  renderChat({
    messages: [
      question,
      answer(
        { type: "tool-get_vacancy", toolCallId: "call", state: "output-available", input: {}, output: "raw data" },
        { type: "text", text: "## Reasons\n* **Rust** is missing" },
      ),
    ],
  });

  const log = screen.getByRole("log").textContent;
  expect(log).toContain("Why **62**?");
  expect(log).toContain("Reasons\n* Rust is missing");
  expect(log).not.toContain("raw data");
  expect(screen.queryByRole("button", { name: "Which gaps come up most often?" })).toBeNull();
});

test("while an answer runs, sending is locked and the answer can be stopped", async () => {
  renderChat({
    messages: [question, answer({ type: "tool-get_vacancy", toolCallId: "call", state: "input-available", input: {} })],
    status: "submitted",
  });

  expect(screen.getByText("Looking at the vacancies…")).toBeTruthy();
  expect(sendButton()).toHaveProperty("disabled", true);
  await user.type(input(), "next{Enter}");
  expect(sendMessage).not.toHaveBeenCalled();
  expect(input()).toHaveProperty("value", "next");

  await user.click(screen.getByRole("button", { name: "Stop" }));
  expect(stop).toHaveBeenCalledOnce();
});

test("a running answer can be stopped in a locked chat", async () => {
  renderChat({ messages: [question], status: "submitted" }, { hasResults: false, isSearching: true });

  await user.click(screen.getByRole("button", { name: "Stop" }));

  expect(stop).toHaveBeenCalledOnce();
});

test("a refusal shows its text and the chat stays usable", () => {
  renderChat({ messages: [question], status: "error", error: new Error("You have used all messages for today.") });

  expect(screen.getByRole("alert").textContent).toBe("You have used all messages for today.");
  expect(sendButton()).toHaveProperty("disabled", false);
});

test("tells that an answer has no text", () => {
  renderChat({ messages: [question, answer({ type: "step-start" })] });

  expect(screen.getByRole("alert").textContent).toContain("There is no answer");
});
