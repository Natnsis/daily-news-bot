// Formats a debuggable Telegram message for a caught error: what failed,
// the real error type/message/code, and a trimmed stack — instead of a
// generic "something went wrong". Sent as plain text (no parse_mode) so a
// stack trace full of *,_,[,` can never trip Telegram's entity parser.
export function formatBugReport(scope: string, err: unknown): string {
  const error = err instanceof Error ? err : new Error(String(err));
  const details = error as Error & { code?: unknown; meta?: unknown };

  const lines = [
    "🐛 Bug report",
    `Where: ${scope}`,
    `When: ${new Date().toISOString()}`,
    `Type: ${error.name}`,
    `Message: ${error.message}`,
  ];

  if (typeof details.code === "string" || typeof details.code === "number") {
    lines.push(`Code: ${details.code}`);
  }
  if (details.meta !== undefined) {
    lines.push(`Meta: ${JSON.stringify(details.meta)}`);
  }

  const stack = (error.stack ?? "").split("\n").slice(0, 12).join("\n");
  lines.push("", "Stack:", stack || "(no stack available)");

  const report = lines.join("\n");
  const MAX_LENGTH = 4000;
  return report.length > MAX_LENGTH
    ? `${report.slice(0, MAX_LENGTH)}\n…(truncated)`
    : report;
}
