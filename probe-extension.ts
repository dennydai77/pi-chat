/**
 * Loaded into every Pi process that pi-chat starts (with `-e`, so it needs no project trust).
 *
 * It tells the backend which tools are really active, at the start of the session and again
 * before every run. The backend compares that list with its configured allowlist and ends the
 * conversation if anything else is active. The tool restriction is therefore checked against
 * what Pi itself reports, not against what the web page was told.
 */
export default function piChatProbe(pi: any) {
	const report = (ctx: any) => {
		try {
			const active: string[] = pi.getActiveTools();
			const readOnly: string[] = [];
			try {
				for (const tool of pi.getAllTools()) {
					if (tool?.annotations?.readOnlyHint === true) readOnly.push(tool.name);
				}
			} catch {
				// hints are only for display
			}
			ctx.ui.notify(`__pi_chat_probe__${JSON.stringify({ active, readOnly, cwd: ctx.cwd })}`, "info");
		} catch {
			// nothing to report with: the backend treats a missing report as a failure
		}
	};
	pi.on("session_start", (_event: unknown, ctx: any) => report(ctx));
	pi.on("agent_start", (_event: unknown, ctx: any) => report(ctx));
}
