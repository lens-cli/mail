import { afterEach, describe, expect, it, vi } from "vitest";

// @ts-expect-error CommonJS module without type definitions
import * as setupCommands from "../src/commands/setup.cjs";
// @ts-expect-error CommonJS module without type definitions
import * as temporary from "../src/temporary.cjs";

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("mail setup command module", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("detects the mail.setup command", () => {
    expect(setupCommands.isMailSetupCommand("mail.setup")).toBe(true);
    expect(setupCommands.isMailSetupCommand("mail.check")).toBe(false);
    expect(setupCommands.isMailSetupCommand("mail.temp")).toBe(true);
  });

  it("parses temporary mailbox TTLs with a five-minute minimum and one-day maximum", () => {
    expect(temporary.parseTemporaryTtl()).toBe(3600);
    expect(temporary.parseTemporaryTtl("15m")).toBe(900);
    expect(temporary.parseTemporaryTtl("1h")).toBe(3600);
    expect(() => temporary.parseTemporaryTtl("4m")).toThrow();
    expect(() => temporary.parseTemporaryTtl("25h")).toThrow();
  });

  it("creates and persists a temporary mailbox profile with expiry", async () => {
    const log = vi.fn();
    const saveMailConfig = vi.fn();
    const saveMailProfile = vi.fn();
    setupCommands.runMailSetupCommand({
      command: "mail.temp",
      args: ["--name", "my-agent", "--ttl", "15m"],
      parseMailFlags: () => ({ flags: { name: "my-agent", ttl: "15m" } }),
      getMailBaseUrl: () => "https://api.lenscli.com",
      mailRequest: vi.fn().mockResolvedValue({
        status: 201,
        data: { data: { address: "my-agent-a1b2c3d4@lenscli.com", apiKey: "key", mailboxId: "mbx-1", mailboxType: "temporary", expiresAt: "2026-11-23T13:15:00.000Z" } },
      }),
      saveMailConfig,
      saveMailProfile,
      mailConfigPath: "/tmp/mail.json",
      mailProfilesDir: "/tmp/mail-profiles",
      consoleRef: { log, error: vi.fn() },
      processRef: { exit: vi.fn(), stderr: { write: vi.fn() } },
    });

    await flushMicrotasks();
    expect(saveMailConfig).toHaveBeenCalledWith(expect.objectContaining({ mailboxType: "temporary", expiresAt: "2026-11-23T13:15:00.000Z" }), expect.anything());
    expect(saveMailProfile).toHaveBeenCalledWith("my-agent-a1b2c3d4", expect.objectContaining({ apiKey: "key" }), expect.anything());
    expect(log).toHaveBeenCalledWith(expect.stringContaining("my-agent-a1b2c3d4@lenscli.com"));
  });

  it("preserves validation failure when interactive setup gets no name", async () => {
    const error = vi.fn();

    await expect(
      setupCommands.executeMailSetupCommand({
        command: "mail.setup",
        args: [],
        parseMailFlags: () => ({ flags: {} }),
        prompt: vi.fn().mockResolvedValue(""),
        consoleRef: { log: vi.fn(), error },
        processRef: { exit: vi.fn(), stderr: { write: vi.fn() } },
      }),
    ).rejects.toMatchObject({ code: 5 });

    expect(error).toHaveBeenCalledWith("Error: Name is required");
  });

  it("does not force a success exit for wrapped setup verification", async () => {
    const exit = vi.fn();
    const log = vi.fn();
    const saveMailConfig = vi.fn();
    const saveMailProfile = vi.fn();
    const mailRequest = vi.fn().mockResolvedValue({
      status: 201,
      data: {
        data: {
          address: "godel@lenscli.com",
          apiKey: "key",
          mailboxId: "mbx-1",
          displayName: "Checkout Agent",
        },
      },
    });

    setupCommands.runMailSetupCommand({
      command: "mail.setup",
      args: ["--verify", "owner@example.com", "123456"],
      parseMailFlags: () => ({ flags: { verify: "owner@example.com" }, positional: ["123456"] }),
      getMailBaseUrl: () => "https://lenscli.com",
      mailRequest,
      saveMailConfig,
      saveMailProfile,
      mailConfigPath: "/tmp/mail.json",
      mailProfilesDir: "/tmp/mail-profiles",
      consoleRef: { log, error: vi.fn() },
      processRef: { exit, stderr: { write: vi.fn() } },
    });

    await flushMicrotasks();
    expect(mailRequest).toHaveBeenCalledWith("POST", "/api/v1/mail/provision/verify", {
      email: "owner@example.com",
      code: "123456",
    });
    expect(saveMailConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        address: "godel@lenscli.com",
        apiKey: "key",
        displayName: "Checkout Agent",
      }),
      expect.anything(),
    );
    expect(saveMailProfile).toHaveBeenCalledWith(
      "godel",
      expect.objectContaining({ address: "godel@lenscli.com", apiKey: "key", displayName: "Checkout Agent" }),
      expect.anything(),
    );
    expect(log).toHaveBeenCalledWith(
      JSON.stringify(
        {
          address: "godel@lenscli.com",
          mailboxId: "mbx-1",
          displayName: "Checkout Agent",
          configPath: "/tmp/mail.json",
        },
        null,
        2,
      ),
    );
    expect(exit).not.toHaveBeenCalled();
  });

  it("requests a verification code and prints the verify step without saving credentials", async () => {
    const mailRequest = vi.fn().mockResolvedValue({
      status: 200,
      data: { data: { sent: true, email: "owner@example.com", address: "godel@lenscli.com" } },
    });
    const log = vi.fn();
    const saveMailConfig = vi.fn();
    const saveMailProfile = vi.fn();

    await setupCommands.executeMailSetupCommand({
      command: "mail.setup",
      args: ["--name", "godel", "--email", "owner@example.com"],
      parseMailFlags: () => ({ flags: { name: "godel", email: "owner@example.com" } }),
      getMailBaseUrl: () => "https://api.lenscli.com",
      mailRequest,
      saveMailConfig,
      saveMailProfile,
      mailConfigPath: "/tmp/mail.json",
      mailProfilesDir: "/tmp/mail-profiles",
      consoleRef: { log, error: vi.fn() },
      processRef: { exit: vi.fn(), stderr: { write: vi.fn() } },
    });

    expect(mailRequest).toHaveBeenCalledWith("POST", "/api/v1/mail/provision/request", {
      name: "godel",
      email: "owner@example.com",
    });
    expect(saveMailConfig).not.toHaveBeenCalled();
    expect(saveMailProfile).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(
      JSON.stringify({
        ok: true,
        sent: true,
        email: "owner@example.com",
        address: "godel@lenscli.com",
        next: "lens-mail setup --verify owner@example.com <code>",
      }, null, 2),
    );
  });

  it("requires an email before requesting a verification code", async () => {
    const error = vi.fn();

    await expect(setupCommands.executeMailSetupCommand({
      command: "mail.setup",
      args: ["--name", "godel"],
      parseMailFlags: () => ({ flags: { name: "godel" } }),
      consoleRef: { log: vi.fn(), error },
      processRef: { exit: vi.fn(), stderr: { write: vi.fn() } },
    })).rejects.toMatchObject({ code: 5 });

    expect(error).toHaveBeenCalledWith("Error: A valid email is required to verify the mailbox");
    expect(error).toHaveBeenCalledWith("Usage: lens-mail setup --name <name> --email <you@example.com>");
  });

  it("does not fabricate a hosted address in the self-hosted confirmation prompt", async () => {
    const prompts = [];
    let promptCount = 0;
    const prompt = vi.fn(async (question) => {
      prompts.push(question);
      promptCount += 1;
      if (promptCount === 1) return "self-hosted-agent";
      if (promptCount === 2) return "owner@example.test";
      return "yes";
    });

    await setupCommands.executeMailSetupCommand({
      command: "mail.setup",
      args: [],
      parseMailFlags: () => ({ flags: {} }),
      prompt,
      getMailBaseUrl: () => "https://mail.example.test",
      mailRequest: vi.fn().mockResolvedValue({
        status: 200,
        data: { data: { sent: true, email: "owner@example.test", address: "self-hosted-agent@example.test" } },
      }),
      saveMailConfig: vi.fn(),
      saveMailProfile: vi.fn(),
      consoleRef: { log: vi.fn(), error: vi.fn() },
      processRef: { exit: vi.fn(), stderr: { write: vi.fn() } },
    });

    expect(prompts[1]).toBe("Email for verification: ");
    expect(prompts[2]).toBe('Provision mailbox "self-hosted-agent"? (y/N): ');
  });

  it("forwards the optional display name with the email verification request", async () => {
    const mailRequest = vi.fn().mockResolvedValue({
      status: 200,
      data: { data: { sent: true, email: "owner@example.com", address: "checkout-agent@lenscli.com" } },
    });
    const saveMailConfig = vi.fn();
    const saveMailProfile = vi.fn();

    await setupCommands.executeMailSetupCommand({
      command: "mail.setup",
      args: ["--name", "checkout-agent", "--display", "Checkout Agent", "--email", "owner@example.com"],
      parseMailFlags: () => ({
        flags: { name: "checkout-agent", display: "Checkout Agent", email: "owner@example.com" },
      }),
      getMailBaseUrl: () => "https://api.lenscli.com",
      mailRequest,
      saveMailConfig,
      saveMailProfile,
      mailConfigPath: "/tmp/mail.json",
      mailProfilesDir: "/tmp/mail-profiles",
      consoleRef: { log: vi.fn(), error: vi.fn() },
      processRef: { exit: vi.fn(), stderr: { write: vi.fn() } },
    });

    expect(mailRequest).toHaveBeenCalledWith("POST", "/api/v1/mail/provision/request", {
      name: "checkout-agent",
      email: "owner@example.com",
      displayName: "Checkout Agent",
    });
    expect(saveMailConfig).not.toHaveBeenCalled();
    expect(saveMailProfile).not.toHaveBeenCalled();
  });

  it("rejects display names for temporary mailboxes", async () => {
    const error = vi.fn();
    await expect(setupCommands.executeMailSetupCommand({
      command: "mail.temp",
      args: ["--display", "Checkout Agent"],
      parseMailFlags: () => ({ flags: { display: "Checkout Agent" } }),
      consoleRef: { log: vi.fn(), error },
      processRef: { exit: vi.fn(), stderr: { write: vi.fn() } },
    })).rejects.toMatchObject({ code: 5 });
    expect(error).toHaveBeenCalledWith("Error: Display names are not supported for temporary mailboxes");
  });
});
