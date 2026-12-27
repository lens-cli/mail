"use strict";

const hintState = new WeakMap();

function emitHint(deps, message) {
  if (!message) return;
  hintState.set(deps.processRef, true);
  deps.processRef.stderr.write(`${message}\n`);
}

function fallbackHint(code) {
  if (code === 2) {
    return "Check the identity: lens-mail whoami. If it is missing or invalid: lens-mail setup --name <name> --email <you@example.com>";
  }
  if (code === 4) return "Wait for the retry window, then rerun the same command.";
  if (code === 5) return "Check the Usage line above and retry. Run: lens-mail --help (all commands)";
  return "Check the identity (lens-mail whoami) and retry the same command. Run: lens-mail --help for commands";
}

function emitMissingHint(deps, code) {
  if (!hintState.get(deps.processRef)) emitHint(deps, fallbackHint(code));
}

function errorRecoveryHint(context, status) {
  const ctx = String(context || "");
  if (status === 401 || status === 403) {
    return "Check the identity: lens-mail whoami. If it is missing or invalid: lens-mail setup --name <name> --email <you@example.com>";
  }
  if (status === 404) {
    if (/draft/i.test(ctx)) return "List drafts: lens-mail draft list";
    if (/filter/i.test(ctx)) return "List filters: lens-mail filter.list";
    if (/message|inbox|search|send|tag|untag|release|attachment/i.test(ctx)) {
      return 'Find the message first: lens-mail check (or search: lens-mail search "<query>")';
    }
    return "Check available items: lens-mail check (or lens-mail whoami)";
  }
  if (status === 429) return "Wait for the retry window, then rerun the same command.";
  if (status === 400 || status === 422) return "Fix the input and retry. Run: lens-mail --help (or check the command's Usage line).";
  return "Check the identity: lens-mail whoami; if it still fails, retry the command or run lens-mail --help.";
}

module.exports = { emitHint, emitMissingHint, errorRecoveryHint };
