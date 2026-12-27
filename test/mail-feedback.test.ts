import { describe, expect, it, vi } from "vitest";

// @ts-expect-error CommonJS module without type definitions
import * as mailboxCommands from "../src/commands/mailbox.cjs";
// @ts-expect-error CommonJS module without type definitions
import { errorRecoveryHint } from "../src/commands/feedback.cjs";

function hintsFrom(write: ReturnType<typeof vi.fn>) {
  return write.mock.calls.map(([line]) => String(line)).join("");
}

describe("lens-mail feedback hints", () => {
  it("suggests check/send after whoami", async () => {
    const write = vi.fn();

    await mailboxCommands.executeMailboxMailCommand({
      command: "mail.whoami",
      args: [],
      resolveMailIdentity: () => ({ apiKey: "key", address: "agent@lenscli.com", source: "default" }),
      checkMailPermissions: vi.fn(),
      consoleRef: { log: vi.fn(), error: vi.fn() },
      processRef: { exit: vi.fn(), stderr: { write } },
    });

    expect(hintsFrom(write)).toContain("Next: lens-mail check");
  });

  it("suggests wait when the inbox is empty", async () => {
    const write = vi.fn();

    await mailboxCommands.executeMailboxMailCommand({
      command: "mail.check",
      args: [],
      parseMailFlags: () => ({ flags: { pretty: true }, positional: [] }),
      resolveMailIdentity: () => ({ apiKey: "key", address: "agent@lenscli.com" }),
      checkMailPermissions: vi.fn(),
      mailRequest: vi.fn().mockResolvedValue({ status: 200, data: { data: { count: 0, unread: 0, messages: [] } } }),
      consoleRef: { log: vi.fn(), error: vi.fn() },
      processRef: { exit: vi.fn(), stderr: { write } },
    });

    expect(hintsFrom(write)).toContain("Inbox is empty. Wait for mail: lens-mail wait");
  });

  it("maps auth and not-found failures to recovery commands", () => {
    expect(errorRecoveryHint("inbox", 401)).toContain("lens-mail whoami");
    expect(errorRecoveryHint("message 01abc", 404)).toContain("lens-mail check");
    expect(errorRecoveryHint("draft 01abc", 404)).toContain("lens-mail draft list");
  });

  it("emits a fallback hint when a usage error was not already hinted", async () => {
    const write = vi.fn();
    const exit = vi.fn();

    mailboxCommands.runMailboxMailCommand({
      command: "mail.read",
      args: [],
      parseMailFlags: () => ({ flags: {}, positional: [] }),
      resolveMailIdentity: () => ({ apiKey: "key", address: "agent@lenscli.com" }),
      checkMailPermissions: vi.fn(),
      consoleRef: { log: vi.fn(), error: vi.fn() },
      processRef: { exit, stderr: { write } },
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(exit).toHaveBeenCalledWith(5);
    expect(hintsFrom(write)).toContain("lens-mail --help");
  });
});
