import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { Type, Static } from "@sinclair/typebox";

// ===================== 限流器 =====================
class RateLimiter {
  private queue: Promise<void> = Promise.resolve();
  private readonly minIntervalMs: number;

  constructor(rps = 1) {
    this.minIntervalMs = 1000 / rps;
  }

  async wait(): Promise<void> {
    this.queue = this.queue.then(
      () => new Promise<void>(resolve => setTimeout(resolve, this.minIntervalMs))
    );
    return this.queue;
  }
}

const limiter = new RateLimiter(1);

// ===================== 类型 =====================
interface PluginConfig {
  defaultSources?: string[];
  maxResults?: number;
  semanticScholarApiKey?: string;
}

interface Paper {
  paperId: string;
  title: string;
  authors: string[];
  year: number | null;
  citations: number;
  venue: string | null;
  url: string | null;
  doi: string | null;
}

interface SearchResult {
  success: boolean;
  source: string;
  papers?: Paper[];
  total?: number;
  rawTotal?: number | null;
  error?: string;
  usedApiKey: boolean;
}

// ===================== 输入校验 =====================
function validateQuery(query: string): string {
  if (!query || query.trim().length < 3) {
    throw new Error("query 太短");
  }
  return query.trim().slice(0, 200);
}

function validateSources(sources: string[] | undefined, defaults: string[]): string[] {
  const valid = ["semantic", "arxiv", "pubmed"];
  const src = (sources?.length ? sources : defaults).filter(s => valid.includes(s));
  if (src.length === 0) throw new Error("无有效数据源");
  return src;
}

function normalizeYear(
  startYear?: number,
  endYear?: number,
  yearRange?: string
) {
  if (yearRange) {
    const match = yearRange.match(/last(\d+)/);
    if (match) {
      const now = new Date().getFullYear();
      return {
        start: now - parseInt(match[1], 10),
        end: now
      };
    }
  }
  return { start: startYear, end: endYear };
}

// ===================== Semantic Scholar =====================
async function searchSemanticScholar(
  query: string,
  maxResults: number,
  apiKey?: string,
  startYear?: number,
  endYear?: number
): Promise<SearchResult> {

  const params = new URLSearchParams();
  params.append("query", query);
  params.append("limit", String(Math.min(maxResults, 50)));
  params.append(
    "fields",
    "paperId,title,authors,year,citationCount,url,venue,externalIds"
  );

  if (startYear && endYear) {
    params.append("year", `${startYear}-${endYear}`);
  }

  const url = `https://api.semanticscholar.org/graph/v1/paper/search?${params}`;

  const headers: Record<string, string> = {};
  let usedApiKey = false;

  if (apiKey?.trim()) {
    headers["x-api-key"] = apiKey.trim();
    usedApiKey = true;
  }

  try {
    await limiter.wait();

    const res = await fetch(url, { headers });

    let data: unknown;
    try {
      data = await res.json();
    } catch {
      return {
        success: false,
        source: "semantic",
        error: "API返回非JSON",
        usedApiKey
      };
    }

    if (!res.ok) {
      const err = (data as any)?.error;
      return {
        success: false,
        source: "semantic",
        error: err || `HTTP ${res.status}`,
        usedApiKey
      };
    }

    const d = data as {
      data?: any[];
      total?: number;
    };

    if (!d || !Array.isArray(d.data)) {
      return {
        success: false,
        source: "semantic",
        error: "返回结构异常",
        usedApiKey
      };
    }

    const papers: Paper[] = d.data.map((p: any) => {
      const doi =
        typeof p?.externalIds?.DOI === "string"
          ? p.externalIds.DOI
          : null;

      return {
        paperId: typeof p?.paperId === "string" ? p.paperId : "",
        title: typeof p?.title === "string" ? p.title : "无标题",
        authors: Array.isArray(p?.authors)
          ? p.authors.slice(0, 3).map((a: any) => a?.name || "未知")
          : [],
        year: typeof p?.year === "number" ? p.year : null,
        citations: typeof p?.citationCount === "number" ? p.citationCount : 0,
        venue: typeof p?.venue === "string" ? p.venue : null,
        url: typeof p?.url === "string" ? p.url : null,
        doi
      };
    });

    return {
      success: true,
      source: "semantic",
      papers,
      total: papers.length,
      rawTotal: typeof d.total === "number" ? d.total : null,
      usedApiKey
    };

  } catch (e) {
    return {
      success: false,
      source: "semantic",
      error: e instanceof Error ? e.message : "未知错误",
      usedApiKey
    };
  }
}

// ===================== 预留接口 =====================
async function searchArxiv(): Promise<SearchResult> {
  return {
    success: false,
    source: "arxiv",
    error: "未实现",
    usedApiKey: false
  };
}

async function searchPubmed(): Promise<SearchResult> {
  return {
    success: false,
    source: "pubmed",
    error: "未实现",
    usedApiKey: false
  };
}

// ===================== 主搜索 =====================
async function searchPapers(
  query: string,
  sources: string[],
  maxResults: number,
  apiKey?: string,
  startYear?: number,
  endYear?: number,
  yearRange?: string
) {

  const safeQuery = validateQuery(query);
  const safeSources = validateSources(sources, ["semantic"]);
  const { start, end } = normalizeYear(startYear, endYear, yearRange);

  const tasks: Promise<SearchResult>[] = [];

  if (safeSources.includes("semantic")) {
    tasks.push(
      searchSemanticScholar(safeQuery, maxResults, apiKey, start, end)
    );
  }

  if (safeSources.includes("arxiv")) {
    tasks.push(searchArxiv());
  }

  if (safeSources.includes("pubmed")) {
    tasks.push(searchPubmed());
  }

  const results = await Promise.all(tasks);

  const successResults = results.filter(r => r.success);
  const failedResults = results.filter(r => !r.success);

  const dedupMap = new Map<string, Paper>();

  for (const r of successResults) {
    for (const p of r.papers ?? []) {
      const key = p.paperId || `${p.title}_${p.year ?? "null"}`;
      if (!dedupMap.has(key)) {
        dedupMap.set(key, p);
      }
    }
  }

  const allPapers = Array.from(dedupMap.values());

  let text = `🔍 查询: ${safeQuery}\n\n`;

  if (allPapers.length === 0) {
    text += "⚠️ 未找到结果\n";
  } else {
    allPapers.forEach((p, i) => {
      text += `${i + 1}. ${p.title}\n`;
      text += `   作者: ${p.authors.join(", ") || "未知"}\n`;
      text += `   年份: ${p.year ?? "未知"} | 引用: ${p.citations}\n`;
      if (p.doi) text += `   DOI: https://doi.org/${p.doi}\n`;
      text += `   ${p.url ?? "无链接"}\n\n`;
    });
  }

  if (failedResults.length > 0) {
    text += "\n---\n⚠️ 部分数据源失败：\n";
    failedResults.forEach(f => {
      text += `- ${f.source}: ${f.error}\n`;
    });
  }

  return {
    content: [
      { type: "text", text },
      {
        type: "json",
        data: {
          success: successResults.length > 0,
          partial: failedResults.length > 0,
          query: safeQuery,
          total: allPapers.length,
          papers: allPapers.map(p => ({
            ...p,
            doi_url: p.doi ? `https://doi.org/${p.doi}` : null
          }))
        }
      }
    ]
  };
}

// ===================== 插件入口 =====================
export default definePluginEntry({
  id: "paper-search",
  name: "Paper Search",
  description: "Search academic papers from sources like Semantic Scholar",

  register(api) {
    const cfg = (api.config ?? {}) as { plugins?: { entries?: Record<string, { config?: PluginConfig }> } };

    const pluginCfg: PluginConfig =
      cfg.plugins?.entries?.["paper-search"]?.config ?? {};

    const defaultSources = pluginCfg.defaultSources ?? ["semantic"];
    const maxResults = Math.min(pluginCfg.maxResults ?? 10, 50);
    const apiKey = pluginCfg.semanticScholarApiKey;

    api.registerTool({
      name: "search_papers",

      description:
        "Search academic papers by keywords. Returns title, authors, year, citations, and links. Use for literature review and research discovery.",

      parameters: Type.Object({
        query: Type.String({ description: "Search keywords" }),
        startYear: Type.Optional(Type.Number()),
        endYear: Type.Optional(Type.Number()),
        yearRange: Type.Optional(Type.String({ description: "e.g., last5" })),
        sources: Type.Optional(Type.Array(Type.String()))
      }),

      async execute(_, params: Static<typeof this.parameters>) {
        try {
          return await searchPapers(
            params.query,
            params.sources ?? defaultSources,
            maxResults,
            apiKey,
            params.startYear,
            params.endYear,
            params.yearRange
          );
        } catch (e) {
          return {
            content: [
              {
                type: "json",
                data: {
                  success: false,
                  error: e instanceof Error ? e.message : "未知错误"
                }
              }
            ]
          };
        }
      }
    });
  }
});
