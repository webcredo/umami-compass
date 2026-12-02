import { z } from "zod";
import { READ_ONLY_ANNOTATIONS, runTool } from "../result.js";
import { parseUpstream, resultMetaOutputSchema, uuidSchema } from "../schemas.js";
import type { ToolModule } from "../tool-module.js";

const WINDOW_MINUTES = 30;
const UPSTREAM_ACTIVITY_LIMIT = 100;
const countSchema = z.number().int().nonnegative();
const activityFields = {
  createdAt: z.union([z.string(), z.number()]),
  urlPath: z.string().nullish(),
  referrerDomain: z.string().nullish(),
  eventName: z.string().nullish(),
};
const totalsSchema = z.object({
  views: countSchema,
  visitors: countSchema,
});
const upstreamSchema = z.object({
  events: z.array(
    z.object({ __type: z.enum(["session", "pageview", "event"]), ...activityFields }),
  ),
  totals: totalsSchema.extend({ events: countSchema }),
  timestamp: countSchema,
});
const outputSchema = {
  data: z.object({
    asOf: countSchema,
    windowMinutes: countSchema,
    totals: totalsSchema,
    pages: z.array(z.object({ path: z.string(), count: countSchema })),
    referrers: z.array(z.object({ domain: z.string(), count: countSchema })),
    activity: z.array(z.object({ type: z.enum(["pageview", "event"]), ...activityFields })),
    upstreamActivityCount: countSchema,
    upstreamCustomEventCount: countSchema,
    upstreamActivityLimit: countSchema,
    upstreamActivityLimitReached: z.boolean(),
    pagesTruncated: z.boolean(),
    referrersTruncated: z.boolean(),
    activityTruncated: z.boolean(),
    responseTruncated: z.boolean(),
    dataStatus: z.enum(["available", "empty"]),
    emptyReason: z.literal("no_recent_activity").optional(),
  }),
  ...resultMetaOutputSchema,
};

function rankedCounts(values: readonly (string | null | undefined)[]) {
  // Umami builds its count maps with plain objects. Recounting the same rows
  // preserves keys that collide with Object.prototype.
  const counts = new Map<string, number>();
  for (const value of values) {
    if (typeof value === "string") counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts].sort(
    ([left, leftCount], [right, rightCount]) => rightCount - leftCount || left.localeCompare(right),
  );
}

export const realtimeModule: ToolModule = {
  id: "realtime",
  access: "read",
  register(server, { client }) {
    server.registerTool(
      "get_realtime_activity",
      {
        title: "Get real-time website activity",
        description:
          "Read the recent page, referrer, and activity log from Umami's approximately 30-minute real-time window. Page and referrer counts and upstreamCustomEventCount come from up to 100 recent activity rows. The log shows pageviews and custom events without session IDs or event properties.",
        inputSchema: {
          websiteId: uuidSchema,
          limit: z
            .number()
            .int()
            .min(1)
            .max(UPSTREAM_ACTIVITY_LIMIT)
            .default(20)
            .describe("Maximum items in each of pages, referrers, and activity."),
        },
        outputSchema,
        annotations: READ_ONLY_ANNOTATIONS,
      },
      ({ websiteId, limit }, extra) =>
        runTool(
          async () => {
            await client.assertWebsiteAccessible(websiteId, extra.signal);
            const realtime = parseUpstream(
              upstreamSchema,
              await client.get(
                `realtime/${encodeURIComponent(websiteId)}`,
                undefined,
                extra.signal,
              ),
              "real-time activity",
            );
            const activity = realtime.events.flatMap(({ __type, ...row }) =>
              __type === "session" ? [] : [{ type: __type, ...row }],
            );
            const pages = rankedCounts(activity.map((row) => row.urlPath));
            const referrers = rankedCounts(activity.map((row) => row.referrerDomain || undefined));
            const upstreamActivityLimitReached = activity.length >= UPSTREAM_ACTIVITY_LIMIT;
            const { events: upstreamCustomEventCount, ...totals } = realtime.totals;
            const isEmpty =
              activity.length === 0 && Object.values(realtime.totals).every((count) => count === 0);

            return {
              asOf: realtime.timestamp,
              windowMinutes: WINDOW_MINUTES,
              totals,
              pages: pages.slice(0, limit).map(([path, count]) => ({ path, count })),
              referrers: referrers.slice(0, limit).map(([domain, count]) => ({
                domain,
                count,
              })),
              activity: activity.slice(0, limit),
              upstreamActivityCount: activity.length,
              upstreamCustomEventCount,
              upstreamActivityLimit: UPSTREAM_ACTIVITY_LIMIT,
              upstreamActivityLimitReached,
              pagesTruncated: pages.length > limit,
              referrersTruncated: referrers.length > limit,
              activityTruncated: activity.length > limit,
              responseTruncated: upstreamActivityLimitReached,
              dataStatus: isEmpty ? "empty" : "available",
              ...(isEmpty ? { emptyReason: "no_recent_activity" } : {}),
            };
          },
          { websiteId },
        ),
    );
  },
};
