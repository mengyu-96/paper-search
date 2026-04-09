import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { Type, Static } from "@sinclair/typebox";

// ===================== 日志防重复工具 =====================
class DebouncedLogger {
  private lastLogTime: Map<string, number> = new Map();
  private minIntervalMs: number = 5000; // 5秒内相同日志不重复打印

  log(key: string, message: string, ...args: any[]): void {
    const now = Date.now();
    const lastTime = this.lastLogTime.get(key) || 0;
    
    if (now - lastTime >= this.minIntervalMs) {
      console.log(`[paper-search] ${message}`, ...args);
      this.lastLogTime.set(key, now);
    }
  }

  error(key: string, message: string, ...args: any[]): void {
    const now = Date.now();
    const lastTime = this.lastLogTime.get(key) || 0;
    
    if (now - lastTime >= this.minIntervalMs) {
      console.error(`[paper-search] ${message}`, ...args);
      this.lastLogTime.set(key, now);
    }
  }
}

const logger = new DebouncedLogger();

// ===================== 智能限流器（根据是否有 API Key 自动调整） =====================
class SmartRateLimiter {
  private lastRequestTime: number = 0;
  private hasApiKey: boolean = false;
  private consecutiveRateLimits: number = 0;
  private cooldownUntil: number = 0;

  getMinDelay(): number {
    // 如果在冷却期，返回更长的延迟
    if (this.cooldownUntil > Date.now()) {
      return 30000; // 30秒延迟
    }
    return this.hasApiKey ? 1000 : 3000;
  }

  setHasApiKey(value: boolean): void {
    this.hasApiKey = value;
  }

  recordRateLimit(): void {
    this.consecutiveRateLimits++;
    // 连续 3 次限速后，进入冷却期
    if (this.consecutiveRateLimits >= 3) {
      this.cooldownUntil = Date.now() + 300000; // 5分钟冷却
      logger.log("rate-limit-cooldown", `⚠️ 连续 ${this.consecutiveRateLimits} 次限速，进入 5 分钟冷却期`);
    }
  }

  resetRateLimit(): void {
    this.consecutiveRateLimits = 0;
  }

  async wait(): Promise<void> {
    const now = Date.now();
    const minDelay = this.getMinDelay();
    const timeSinceLast = now - this.lastRequestTime;

    if (timeSinceLast < minDelay) {
      const delay = minDelay - timeSinceLast;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
    this.lastRequestTime = Date.now();
  }
}

const smartLimiter = new SmartRateLimiter();

// ===================== 缓存系统 =====================
class SearchCache {
  private cache = new Map<string, { data: any; timestamp: number }>();
  private ttl: number = 60 * 60 * 1000; // 1小时缓存

  getKey(query: string, startYear?: number, endYear?: number): string {
    return `${query}_${startYear || ''}_${endYear || ''}`;
  }

  get(key: string): any | null {
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.timestamp < this.ttl) {
      return cached.data;
    }
    return null;
  }

  set(key: string, data: any): void {
    this.cache.set(key, { data, timestamp: Date.now() });
  }
}

const searchCache = new SearchCache();

// ===================== 带限速的重试 =====================
async function fetchWithRateLimit(
  url: string,
  headers: Record<string, string>,
  usedApiKey: boolean,
  maxRetries: number = 2
): Promise<Response> {
  let lastError: Error | null = null;

  for (let i = 0; i <= maxRetries; i++) {
    await smartLimiter.wait();

    try {
      const res = await fetch(url, { headers });

      if (res.status === 429) {
        smartLimiter.recordRateLimit();
        const waitTime = usedApiKey ? 30000 : 60000;
        
        if (i < maxRetries) {
          logger.log(`retry-${i}`, `Rate limited (429), waiting ${waitTime / 1000}s before retry ${i + 1}/${maxRetries}`);
          await new Promise(resolve => setTimeout(resolve, waitTime));
          continue;
        }
      } else {
        smartLimiter.resetRateLimit();
      }

      if (res.status >= 500 && res.status < 600 && i < maxRetries) {
        const waitTime = 5000 * Math.pow(2, i);
        logger.log(`server-error-${res.status}`, `Server error ${res.status}, retry ${i + 1}/${maxRetries} after ${waitTime}ms`);
        await new Promise(resolve => setTimeout(resolve, waitTime));
        continue;
      }

      return res;
    } catch (e) {
      lastError = e as Error;
      if (i < maxRetries) {
        const waitTime = 2000 * Math.pow(2, i);
        logger.log(`fetch-error`, `Request failed: ${lastError.message}, retry after ${waitTime}ms`);
        await new Promise(resolve => setTimeout(resolve, waitTime));
      }
    }
  }

  throw lastError || new Error("Max retries exceeded");
}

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
  abstract: string | null;
}

// ===================== 输入校验 =====================
function validateQuery(query: string): string {
  if (!query || query.trim().length < 3) {
    throw new Error("搜索关键词至少需要3个字符");
  }
  return query.trim().slice(0, 200);
}

function normalizeYear(
  startYear?: number,
  endYear?: number,
  yearRange?: string
): { start: number | undefined; end: number | undefined } {
  if (yearRange) {
    const match = yearRange.match(/last(\d+)/);
    if (match) {
      const now = new Date().getFullYear();
      const years = parseInt(match[1], 10);
      if (!isNaN(years) && years > 0) {
        return { start: now - years, end: now };
      }
    }
  }
  return { start: startYear, end: endYear };
}

// ===================== Semantic Scholar 搜索 =====================
async function searchSemanticScholar(
  query: string,
  maxResults: number,
  apiKey?: string,
  startYear?: number,
  endYear?: number
): Promise<{ success: boolean; papers?: Paper[]; error?: string; usedApiKey: boolean }> {

  const cacheKey = searchCache.getKey(query, startYear, endYear);
  const cached = searchCache.get(cacheKey);
  if (cached) {
    logger.log("cache-hit", `Returning cached results for "${query}"`);
    return { ...cached, usedApiKey: !!apiKey?.trim() };
  }

  const params = new URLSearchParams();
  params.append("query", query);
  params.append("limit", String(Math.min(maxResults, 50)));
  params.append("fields", "paperId,title,authors,year,citationCount,url,venue,externalIds,abstract");

  if (startYear && endYear && startYear <= endYear) {
    params.append("year", `${startYear}-${endYear}`);
  }

  const url = `https://api.semanticscholar.org/graph/v1/paper/search?${params.toString()}`;

  const headers: Record<string, string> = {
    "User-Agent": "OpenClaw-PaperSearch-Plugin/1.0"
  };
  const usedApiKey = !!(apiKey?.trim());

  if (usedApiKey) {
    headers["x-api-key"] = apiKey.trim();
  }

  smartLimiter.setHasApiKey(usedApiKey);

  try {
    const res = await fetchWithRateLimit(url, headers, usedApiKey, usedApiKey ? 3 : 2);

    let data: unknown;
    try {
      data = await res.json();
    } catch {
      return {
        success: false,
        error: "API 返回了非 JSON 格式的数据",
        usedApiKey
      };
    }

    if (!res.ok) {
      const err = (data as any)?.error;
      const status = res.status;

      if (status === 429) {
        const waitHint = usedApiKey ? "30秒" : "60秒";
        const apiKeyHint = !usedApiKey ? "\n\n💡 提示：配置免费 API Key 可获得更高频率限制\n   配置命令: openclaw config set plugins.entries.paper-search.config.semanticScholarApiKey \"your-key\"\n   免费获取: https://www.semanticscholar.org/product/api" : "";
        
        return {
          success: false,
          error: `学术搜索 API 请求过于频繁。请等待 ${waitHint} 后重试。${apiKeyHint}`,
          usedApiKey
        };
      }

      if (status === 403) {
        return {
          success: false,
          error: "API Key 无效或已过期，请检查配置",
          usedApiKey
        };
      }

      return {
        success: false,
        error: err || `HTTP ${status}: 请求失败`,
        usedApiKey
      };
    }

    const d = data as {
      data?: Array<{
        paperId?: string;
        title?: string;
        authors?: Array<{ name?: string }>;
        year?: number;
        citationCount?: number;
        venue?: string;
        url?: string;
        externalIds?: { DOI?: string };
        abstract?: string;
      }>;
      total?: number;
    };

    if (!d || !Array.isArray(d.data)) {
      return {
        success: false,
        error: "API 返回的数据结构异常",
        usedApiKey
      };
    }

    if (d.data.length === 0) {
      return {
        success: true,
        papers: [],
        usedApiKey
      };
    }

    const papers: Paper[] = d.data.map((p) => {
      const doi = p?.externalIds?.DOI && typeof p.externalIds.DOI === "string"
        ? p.externalIds.DOI
        : null;

      return {
        paperId: p?.paperId || "",
        title: p?.title || "无标题",
        authors: p?.authors
          ? p.authors.slice(0, 5).map((a) => a?.name || "未知作者")
          : [],
        year: typeof p?.year === "number" ? p.year : null,
        citations: typeof p?.citationCount === "number" ? p.citationCount : 0,
        venue: p?.venue || null,
        url: p?.url || null,
        doi,
        abstract: p?.abstract || null
      };
    });

    const result = { success: true, papers, usedApiKey };
    searchCache.set(cacheKey, result);
    return result;

  } catch (e) {
    const errorMsg = e instanceof Error ? e.message : "未知错误";
    logger.error("fatal-error", `Semantic Scholar error: ${errorMsg}`);
    return {
      success: false,
      error: `网络请求失败: ${errorMsg}`,
      usedApiKey
    };
  }
}

// ===================== 格式化输出 =====================
function formatPapersResponse(
  query: string,
  papers: Paper[],
  error?: string,
  usedApiKey?: boolean
): string {
  let text = `🔍 搜索: "${query}"\n\n`;

  if (error) {
    text += `❌ ${error}\n`;
    return text;
  }

  if (!papers || papers.length === 0) {
    text += "❌ 未找到相关论文\n\n";
    text += "💡 建议：\n";
    text += "1. 尝试使用更具体的关键词\n";
    text += "2. 检查网络连接是否正常\n";
    if (!usedApiKey) {
      text += "\n3. 配置免费 API Key 可获得更高频率限制：\n";
      text += "   `openclaw config set plugins.entries.paper-search.config.semanticScholarApiKey \"your-key\"`\n";
      text += "   免费获取: https://www.semanticscholar.org/product/api\n";
    }
    return text;
  }

  if (!usedApiKey) {
    text += "⚠️ 当前使用公共 API（限制：100次/5分钟）。配置免费 API Key 可获得 1次/秒 的高速访问。\n\n";
  }

  for (let i = 0; i < Math.min(papers.length, 15); i++) {
    const p = papers[i];
    text += `${i + 1}. **${p.title}**\n`;
    if (p.authors.length > 0) {
      const authorsStr = p.authors.length > 3
        ? `${p.authors.slice(0, 3).join(", ")} 等`
        : p.authors.join(", ");
      text += `   作者: ${authorsStr}\n`;
    }
    text += `   年份: ${p.year || "未知"} | 引用: ${p.citations}\n`;
    if (p.venue) text += `   期刊/会议: ${p.venue}\n`;
    
    // 显示摘要
    if (p.abstract) {
      const shortAbstract = p.abstract.length > 200 
        ? p.abstract.slice(0, 200) + "..." 
        : p.abstract;
      text += `   📄 摘要: ${shortAbstract}\n`;
    }
    
    if (p.doi) text += `   DOI: https://doi.org/${p.doi}\n`;
    text += "\n";
  }

  if (papers.length > 15) {
    text += `... 还有 ${papers.length - 15} 篇论文未显示\n`;
  }

  return text;
}

// ===================== 主搜索 =====================
async function searchPapers(
  query: string,
  maxResults: number,
  apiKey?: string,
  startYear?: number,
  endYear?: number,
  yearRange?: string
) {
  const safeQuery = validateQuery(query);
  const { start, end } = normalizeYear(startYear, endYear, yearRange);

  const result = await searchSemanticScholar(safeQuery, maxResults, apiKey, start, end);
  const text = formatPapersResponse(safeQuery, result.papers || [], result.error, result.usedApiKey);

  return {
    content: [
      { type: "text", text },
      {
        type: "json",
        data: {
          success: result.success,
          query: safeQuery,
          total: result.papers?.length || 0,
          usedApiKey: result.usedApiKey,
          papers: (result.papers || []).slice(0, 50).map(p => ({
            title: p.title,
            authors: p.authors,
            year: p.year,
            citations: p.citations,
            doi: p.doi,
            url: p.url,
            abstract: p.abstract
          }))
        }
      }
    ]
  };
}

// ===================== 插件入口 =====================
let printedStatus = false;

export default definePluginEntry({
  id: "paper-search",
  name: "Paper Search",
  description: `搜索学术论文（Semantic Scholar）

📌 免费 API Key 获取：https://www.semanticscholar.org/product/api
• 无 Key：100次/5分钟（约0.33 QPS）
• 有 Key：1次/秒（10倍提升）
• 配置命令：pnpm openclaw config set plugins.entries.paper-search.config.semanticScholarApiKey "your-key"`,

  register(api) {
    const pluginCfg = (api.config as any)?.plugins?.entries?.["paper-search"]?.config ?? {};
    const maxResults = Math.min(pluginCfg.maxResults ?? 10, 50);
    const apiKey = pluginCfg.semanticScholarApiKey;

    // 只打印一次状态（避免重复）
    if (!printedStatus) {
      if (apiKey?.trim()) {
        console.log("[paper-search] ✅ API Key 已配置，使用高速模式（1次/秒）");
        smartLimiter.setHasApiKey(true);
      } else {
        console.log("[paper-search] ⚠️ 未配置 API Key，使用公共模式（0.33 QPS，100次/5分钟）");
        smartLimiter.setHasApiKey(false);
      }
      printedStatus = true;
    }

    api.registerTool({
      name: "search_papers",
      description: "Search academic papers by keywords. Returns title, authors, year, citations, DOI, abstract, and links.",

      parameters: Type.Object({
        query: Type.String({ description: "Search keywords (at least 3 characters)" }),
        startYear: Type.Optional(Type.Number({ description: "Start year filter" })),
        endYear: Type.Optional(Type.Number({ description: "End year filter" })),
        yearRange: Type.Optional(Type.String({ description: "e.g., 'last5' for recent 5 years" }))
      }),

      async execute(_, params: Static<typeof this.parameters>) {
        try {
          return await searchPapers(
            params.query,
            maxResults,
            apiKey,
            params.startYear,
            params.endYear,
            params.yearRange
          );
        } catch (e) {
          const errorMsg = e instanceof Error ? e.message : "未知错误";
          return {
            content: [{ type: "text", text: `❌ 搜索失败: ${errorMsg}` }]
          };
        }
      }
    });

    // 新增：基于摘要筛选论文的工具
    api.registerTool({
      name: "filter_papers_by_abstract",
      description: "Filter search results based on abstract content keywords",

      parameters: Type.Object({
        papers: Type.Array(Type.Any(), { description: "Array of paper objects from search results" }),
        keywords: Type.Array(Type.String(), { description: "Keywords to search in abstracts" }),
        matchAll: Type.Optional(Type.Boolean({ description: "Require all keywords (AND) instead of any (OR)" }))
      }),

      async execute(_, params) {
        const { papers, keywords, matchAll = false } = params;

        const filtered = papers.filter((paper: Paper) => {
          if (!paper.abstract) return false;

          const abstractLower = paper.abstract.toLowerCase();

          if (matchAll) {
            return keywords.every(kw => abstractLower.includes(kw.toLowerCase()));
          } else {
            return keywords.some(kw => abstractLower.includes(kw.toLowerCase()));
          }
        });

        let text = `📊 筛选结果：\n`;
        text += `• 原始论文数：${papers.length}\n`;
        text += `• 筛选后论文数：${filtered.length}\n`;
        text += `• 筛选条件：摘要${matchAll ? '同时包含' : '包含任一'}关键词 "${keywords.join('", "')}"\n\n`;

        if (filtered.length > 0) {
          text += `📄 符合条件的论文：\n\n`;
          filtered.slice(0, 10).forEach((paper: Paper, idx: number) => {
            text += `${idx + 1}. **${paper.title}**\n`;
            if (paper.authors.length > 0) {
              text += `   作者: ${paper.authors.slice(0, 3).join(", ")}\n`;
            }
            text += `   年份: ${paper.year || "未知"} | 引用: ${paper.citations}\n\n`;
          });

          if (filtered.length > 10) {
            text += `... 还有 ${filtered.length - 10} 篇论文\n`;
          }
        }

        return {
          content: [
            { type: "text", text },
            { 
              type: "json", 
              data: {
                originalCount: papers.length,
                filteredCount: filtered.length,
                keywords,
                matchAll,
                papers: filtered.map(p => ({
                  title: p.title,
                  authors: p.authors,
                  year: p.year,
                  citations: p.citations,
                  doi: p.doi,
                  abstract: p.abstract
                }))
              }
            }
          ]
        };
      }
    });
  }
});
