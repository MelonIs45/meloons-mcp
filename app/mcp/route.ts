import { createMcpHandler } from "mcp-handler";
import { z } from "zod";

// ---------------------------------------------------------------------------
// osu! API helpers
// Needs two environment variables in Vercel: OSU_CLIENT_ID and OSU_CLIENT_SECRET
// ---------------------------------------------------------------------------

const OSU_API = "https://osu.ppy.sh/api/v2";

let cachedToken: { value: string; expiresAt: number } | null = null;

async function getOsuToken(): Promise<string> {
  if (cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.value;

  const res = await fetch("https://osu.ppy.sh/oauth/token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: process.env.OSU_CLIENT_ID ?? "",
      client_secret: process.env.OSU_CLIENT_SECRET ?? "",
      grant_type: "client_credentials",
      scope: "public",
    }),
  });
  if (!res.ok) throw new Error(`osu! login failed (HTTP ${res.status}) - check OSU_CLIENT_ID / OSU_CLIENT_SECRET`);

  const data = (await res.json()) as { access_token: string; expires_in: number };
  // Refresh a minute before it actually expires
  cachedToken = { value: data.access_token, expiresAt: Date.now() + (data.expires_in - 60) * 1000 };
  return cachedToken.value;
}

type OsuBeatmap = { mode: string; version: string; difficulty_rating: number };
type OsuBeatmapset = {
  id: number;
  title: string;
  title_unicode?: string;
  artist: string;
  artist_unicode?: string;
  creator: string;
  status: string;
  submitted_date: string | null;
  ranked_date: string | null;
  play_count: number;
  favourite_count: number;
  beatmaps?: OsuBeatmap[];
};

async function searchBeatmapsets(q: string, status: string): Promise<OsuBeatmapset[]> {
  const token = await getOsuToken();
  // m=0 -> osu!standard only
  const params = new URLSearchParams({ q, m: "0", s: status });
  const res = await fetch(`${OSU_API}/beatmapsets/search?${params}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`osu! search failed (HTTP ${res.status})`);
  const data = (await res.json()) as { beatmapsets?: OsuBeatmapset[] };
  return data.beatmapsets ?? [];
}

// What the user asks for -> what the osu! search "s" parameter expects.
// "pending" also searches "wip" so WIP maps are included.
const STATUS_PARAMS = {
  any: ["any"],
  ranked: ["ranked"],
  qualified: ["qualified"],
  loved: ["loved"],
  pending: ["pending", "wip"],
  graveyard: ["graveyard"],
} as const;

// Remove characters that would break or change the osu! search syntax
const clean = (s?: string) => s?.replace(/["<>=:]/g, " ").replace(/\s+/g, " ").trim() || undefined;

const includesCI = (haystack: (string | undefined)[], needle: string) =>
  haystack.some((h) => h?.toLowerCase().includes(needle.toLowerCase()));

// ---------------------------------------------------------------------------
// MCP server
// ---------------------------------------------------------------------------

const handler = createMcpHandler(
  (server) => {
    server.registerTool(
      "search_osu_maps",
      {
        title: "Search osu! maps",
        description:
          "Search osu! beatmaps (osu!standard mode only) by song title and/or artist. " +
          "Can limit to maps submitted in the last N months and to a status: ranked, qualified, loved, " +
          "pending (includes WIP), graveyard, or any. Use this whenever the user asks whether osu! maps exist " +
          "for a song or artist, e.g. 'are there any maps of X by Y made in the past 6 months', " +
          "'any ranked maps of X', 'graveyard maps by artist Y'.",
        inputSchema: z
          .object({
            title: z
              .string()
              .max(200)
              .optional()
              .describe("Song title, e.g. 'Blue Zenith'. Leave out if only searching by artist."),
            artist: z
              .string()
              .max(200)
              .optional()
              .describe("Artist name, e.g. 'xi'. Leave out if only searching by title."),
            status: z
              .enum(["any", "ranked", "qualified", "loved", "pending", "graveyard"])
              .optional()
              .describe("Map status. 'pending' includes WIP maps. Defaults to 'any'."),
            months: z
              .number()
              .int()
              .min(1)
              .max(240)
              .optional()
              .describe("Only maps submitted in the last N months, e.g. 6. Leave out for any time."),
          })
          .strict(),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ title, artist, status, months }) => {
        const t = clean(title);
        const a = clean(artist);
        const st = status ?? "any";

        if (!t && !a) {
          return {
            content: [{ type: "text", text: "Please give a song title, an artist, or both." }],
            isError: true,
          };
        }

        // Date cutoff for "made in the past N months"
        let cutoff: Date | undefined;
        if (months) {
          cutoff = new Date();
          cutoff.setUTCMonth(cutoff.getUTCMonth() - months);
        }

        // Build the osu! search query (same syntax as the website search box).
        // Only one quoted filter is used, because several quoted values in one query can confuse the parser.
        const parts: string[] = [];
        if (t && a) parts.push(t, `artist="${a}"`);
        else if (t) parts.push(`title="${t}"`);
        else if (a) parts.push(`artist="${a}"`);
        if (cutoff) parts.push(`created>=${cutoff.toISOString().slice(0, 10)}`);
        const q = parts.join(" ");

        try {
          // Run one search per osu! status (2 for pending + wip) and merge the results
          const results = await Promise.all(STATUS_PARAMS[st].map((s) => searchBeatmapsets(q, s)));
          const byId = new Map<number, OsuBeatmapset>();
          for (const set of results.flat()) byId.set(set.id, set);

          // Double-check matches locally so loose text matches don't sneak in
          const matches = [...byId.values()]
            .filter((s) => !t || includesCI([s.title, s.title_unicode], t))
            .filter((s) => !a || includesCI([s.artist, s.artist_unicode], a))
            .filter((s) => !cutoff || (s.submitted_date !== null && new Date(s.submitted_date) >= cutoff))
            .sort((x, y) => (y.submitted_date ?? "").localeCompare(x.submitted_date ?? ""));

          const what = [t && `"${t}"`, a && `by ${a}`].filter(Boolean).join(" ");
          const when = months ? ` submitted in the last ${months} month(s)` : "";

          if (matches.length === 0) {
            return {
              content: [
                { type: "text", text: `No osu!standard maps found for ${what} (status: ${st})${when}.` },
              ],
            };
          }

          const shown = matches.slice(0, 15).map((s) => ({
            title: s.title,
            artist: s.artist,
            mapper: s.creator,
            status: s.status,
            submitted: s.submitted_date?.slice(0, 10) ?? null,
            ranked: s.ranked_date?.slice(0, 10) ?? null,
            plays: s.play_count,
            favourites: s.favourite_count,
            difficulties: (s.beatmaps ?? [])
              .filter((b) => b.mode === "osu")
              .sort((x, y) => x.difficulty_rating - y.difficulty_rating)
              .map((b) => `${b.version} (${b.difficulty_rating.toFixed(2)}★)`),
            url: `https://osu.ppy.sh/beatmapsets/${s.id}`,
          }));

          const header =
            `Found ${matches.length} osu!standard map(s) for ${what} (status: ${st})${when}` +
            (matches.length > shown.length ? `, showing the ${shown.length} newest` : "") +
            ":";

          return {
            content: [{ type: "text", text: `${header}\n${JSON.stringify(shown, null, 2)}` }],
          };
        } catch (err) {
          return {
            content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
            isError: true,
          };
        }
      }
    );
  },
  {
    serverInfo: { name: "Meloons", version: "1.1.0" },
  }
);

export { handler as GET, handler as POST };
