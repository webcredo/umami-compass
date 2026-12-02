import { z } from "zod";
import { UmamiError } from "../../api/errors.js";
import type { HeatmapReportRequest } from "../../api/types.js";
import { parseTimeRange } from "../../time.js";
import { describeRecorderDataStatus, recorderDataStatusShape } from "../recorder-status.js";
import { reportFilters, requireRecord } from "../report-utils.js";
import { READ_ONLY_ANNOTATIONS, runTool } from "../result.js";
import {
  filtersSchema,
  recordOutputSchema,
  resultMetaOutputSchema,
  timeSchema,
  uuidSchema,
} from "../schemas.js";
import type { ToolModule } from "../tool-module.js";

const heatmapOutputSchema = {
  data: recordOutputSchema.data
    .extend({ ...recorderDataStatusShape, device: z.enum(["mobile", "desktop"]).optional() })
    .passthrough(),
  ...resultMetaOutputSchema,
};

function boundHeatmapResult(
  value: unknown,
  limits: { maxBuckets: number; maxPages: number; maxPoints: number },
): unknown {
  if (typeof value !== "object" || value === null) return value;
  const result = value as Record<string, unknown>;
  const { maxBuckets, maxPages, maxPoints } = limits;
  const pages = Array.isArray(result.pages) ? result.pages : undefined;
  const points = Array.isArray(result.points) ? result.points : undefined;
  const scroll =
    typeof result.scroll === "object" && result.scroll !== null && !Array.isArray(result.scroll)
      ? (result.scroll as Record<string, unknown>)
      : undefined;
  const buckets = scroll && Array.isArray(scroll.buckets) ? scroll.buckets : undefined;
  return {
    ...result,
    ...(pages
      ? {
          pages: pages.slice(0, maxPages),
          pageLimit: maxPages,
          pagesTruncated: pages.length > maxPages,
          totalPages: pages.length,
        }
      : {}),
    ...(points
      ? {
          points: points.slice(0, maxPoints),
          pointLimit: maxPoints,
          pointsTruncated: points.length > maxPoints,
          totalPoints: points.length,
        }
      : {}),
    ...(scroll
      ? {
          scroll: {
            ...scroll,
            ...(buckets
              ? {
                  buckets: buckets.slice(0, maxBuckets),
                  bucketLimit: maxBuckets,
                  bucketsTruncated: buckets.length > maxBuckets,
                  totalBuckets: buckets.length,
                }
              : {}),
          },
        }
      : {}),
  };
}

function hasHeatmapData(
  value: Record<string, unknown>,
  mode: "click" | "scroll",
  urlPath: string | undefined,
): boolean {
  if (urlPath === undefined) return Array.isArray(value.pages) && value.pages.length > 0;
  if (mode === "click") return Array.isArray(value.points) && value.points.length > 0;
  const scroll =
    typeof value.scroll === "object" && value.scroll !== null && !Array.isArray(value.scroll)
      ? (value.scroll as Record<string, unknown>)
      : undefined;
  return Array.isArray(scroll?.buckets) && scroll.buckets.length > 0;
}

export const heatmapsModule: ToolModule = {
  id: "heatmaps",
  access: "read",
  register(server, { client, config }) {
    server.registerTool(
      "get_heatmap",
      {
        title: "Get an Umami heatmap",
        description:
          "Read click coordinates or scroll-depth buckets. Omit urlPath to list pages; provide it for bounded detail. Run the same request for device mobile and desktop to compare them. Successful responses distinguish empty results from access errors.",
        inputSchema: {
          websiteId: uuidSchema,
          start: timeSchema,
          end: timeSchema,
          mode: z.enum(["click", "scroll"]).default("click"),
          device: z
            .enum(["mobile", "desktop"])
            .optional()
            .describe(
              "Mobile phones or desktop computers including laptops. Tablets are separate. Use filters.device for exact Umami categories.",
            ),
          urlPath: z.string().min(1).max(500).optional(),
          maxPoints: z.number().int().min(1).max(1_000).default(500),
          maxBuckets: z.number().int().min(1).max(1_000).default(200),
          maxPages: z.number().int().min(1).max(500).default(100),
          filters: filtersSchema.optional(),
        },
        outputSchema: heatmapOutputSchema,
        annotations: READ_ONLY_ANNOTATIONS,
      },
      (
        { websiteId, start, end, mode, device, urlPath, maxPoints, maxBuckets, maxPages, filters },
        extra,
      ) =>
        runTool(
          async () => {
            const { startAt, endAt } = parseTimeRange(start, end, config.maxRangeDays);
            if (
              device &&
              (filters?.device !== undefined || filters?.match === "any" || filters?.segment)
            ) {
              throw new UmamiError(
                "VALIDATION_ERROR",
                "Heatmap device cannot be combined with filters.device, filters.match=any, or filters.segment.",
              );
            }
            const scopedFilters = reportFilters(
              device
                ? { ...filters, device: device === "desktop" ? "eq.desktop,laptop" : "eq.mobile" }
                : filters,
            );
            let rawResult: unknown;
            try {
              rawResult = await client.get(
                `websites/${encodeURIComponent(websiteId)}/heatmaps`,
                { ...scopedFilters, startAt, endAt, mode, urlPath },
                extra.signal,
              );
            } catch (error) {
              // Older Umami versions only expose the POST report. It also avoids proxy URL limits.
              if (!(error instanceof UmamiError && [404, 405, 414].includes(error.status ?? 0))) {
                throw error;
              }
              const body: HeatmapReportRequest = {
                websiteId,
                type: "heatmap",
                parameters: {
                  startDate: new Date(startAt).toISOString(),
                  endDate: new Date(endAt).toISOString(),
                  mode,
                  ...(urlPath === undefined ? {} : { urlPath }),
                },
                filters: scopedFilters,
              };
              rawResult = await client.getHeatmapReport(body, extra.signal);
            }
            const result = requireRecord(rawResult);
            const status = await describeRecorderDataStatus(
              client,
              websiteId,
              "heatmap",
              hasHeatmapData(result, mode, urlPath),
              urlPath === undefined ? "no_data_in_range" : "no_data_for_page",
              extra.signal,
            );
            return {
              ...(boundHeatmapResult(result, { maxBuckets, maxPages, maxPoints }) as Record<
                string,
                unknown
              >),
              ...status,
              ...(device === undefined ? {} : { device }),
            };
          },
          { websiteId, range: { start, end } },
        ),
    );
  },
};
