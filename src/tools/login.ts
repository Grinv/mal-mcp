// Interactive MAL login tools. mal-mcp is a public PKCE client (no client
// secret): the user registers a MAL app (type "other") with the localhost
// Redirect URI, sets MAL_CLIENT_ID, then runs `login_mal` once. The server runs
// the OAuth dance and stores the token; `submit_mal_redirect` completes it when
// the browser is on another machine (SSH/remote/headless) and the localhost
// callback can't be reached.
import type { McpServer } from "@modelcontextprotocol/server";
import type { Logger } from "../lib/logger.ts";
import { z } from "zod";
import type { MalClient } from "../clients/mal.ts";
import { ToolError } from "../lib/errors.ts";
import { defineTool, registerTools } from "./spec.ts";

const NO_CLIENT_ID =
  "login_mal needs MAL_CLIENT_ID. Register a MAL API app (type 'other') at " +
  "https://myanimelist.net/apiconfig, set MAL_CLIENT_ID in your MCP client config, then run " +
  "login_mal again. See docs/auth.md.";

const startLoginResultSchema = z.strictObject({
  authorize_url: z.string(),
  redirect_uri: z.string(),
  auto_capture: z.boolean(),
  instructions: z.string(),
});

const submitRedirectResultSchema = z.strictObject({
  logged_in: z.literal(true),
  user: z.string().optional(),
  message: z.string(),
});

export function registerLoginTools(server: McpServer, mal: MalClient, logger: Logger): void {
  const tools = [
    defineTool({
      name: "login_mal",
      title: "Log in to MyAnimeList",
      description:
        "Authorize the personal-list tools with your MyAnimeList account (one-time). " +
        "Prerequisite: register a MAL API app of type 'other' at " +
        "https://myanimelist.net/apiconfig with Redirect URI http://localhost:8080/callback (the " +
        "port is MAL_OAUTH_PORT, default 8080), and set MAL_CLIENT_ID in the server env. " +
        "Calling this returns " +
        "an authorization URL: open it, log in, and click Allow. If your browser is on the " +
        "same machine as the server and the callback port is free, login completes " +
        "automatically; otherwise (a remote/headless host, or the port is busy) copy the URL " +
        "you land on and pass it to submit_mal_redirect. Calling it again starts a new login: " +
        "the previous authorization URL no longer completes.",
      inputSchema: z.strictObject({}),
      outputSchema: startLoginResultSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      handler: async () => {
        if (!mal.hasClientId()) throw new ToolError("not_configured", NO_CLIENT_ID);
        const { authorizeUrl, redirectUri, listening } = await mal.startLogin();
        return startLoginResultSchema.parse({
          authorize_url: authorizeUrl,
          redirect_uri: redirectUri,
          auto_capture: listening,
          instructions: listening
            ? "Open authorize_url, log in and click Allow. Login then completes automatically — " +
              "call get_my_user_info to confirm. If the browser is on a different machine than " +
              "this server, instead copy the URL it redirects you to and pass it to submit_mal_redirect."
            : "Open authorize_url, log in and click Allow, then copy the full URL your browser is " +
              "redirected to (it contains ?code=...) and pass it to submit_mal_redirect. " +
              `(The local auto-capture on ${redirectUri} was unavailable — likely the port is busy.)`,
        });
      },
    }),
    defineTool({
      name: "submit_mal_redirect",
      title: "Finish MyAnimeList login",
      description:
        "Complete a login started with login_mal by submitting the URL your browser was " +
        "redirected to after clicking Allow (the one containing ?code=...). Use this when " +
        "login didn't complete automatically — e.g. the server runs on a remote/headless host. " +
        "A bare code string is also accepted.",
      inputSchema: z.strictObject({
        redirect_url: z
          .string()
          .min(1)
          .describe("The full redirected URL (contains ?code=...), or just the code value."),
      }),
      outputSchema: submitRedirectResultSchema,
      annotations: { readOnlyHint: false, openWorldHint: true },
      handler: async ({ redirect_url }) => {
        const saveWarning = await mal.submitRedirect(redirect_url);
        // The login itself is done at this point; failing to fetch the name (a network blip)
        // must not report it as failed and send the user through the flow again.
        const user = await mal.getMyUserInfo().then(
          (info) => info.name,
          () => undefined,
        );
        return submitRedirectResultSchema.parse({
          logged_in: true,
          user,
          message: saveWarning
            ? `MyAnimeList login complete, but: ${saveWarning}`
            : "MyAnimeList login complete. The token is stored and refreshes automatically.",
        });
      },
    }),
  ];

  registerTools(server, tools, logger);
}
