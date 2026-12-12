import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type * as cheerio from "cheerio";
let htmlModules: Promise<typeof import("cheerio")> | undefined;
function loadCheerio() { return htmlModules ??= import("cheerio"); }
import type { Element } from "domhandler";
import { z } from "zod";

const DEFAULT_MAX_CHARS = 20_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_LINKS = 20;
const DEFAULT_MAX_IMAGES = 12;
const USER_AGENT =
  "PageMCP/0.5 (+https://modelcontextprotocol.io; LM Studio tool server)";

const CONTENT_BLOCK_SELECTOR =
  "h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, table";

const HTML_CONTENT_TYPE_PATTERN = /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|\s*$)/i;
const JSON_CONTENT_TYPE_PATTERN = /^application\/(?:json|[\w.+-]+\+json)(?:\s*;|\s*$)/i;
const TEXT_CONTENT_TYPE_PATTERN = /^text\/(?:plain|(?:x-)?markdown)(?:\s*;|\s*$)/i;
const MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024;

type PageLink = {
  text: string;
  href: string;
};

type PageImage = {
  src: string;
  alt: string;
  title: string;
  caption: string;
};

type ContentBlock = {
  plainText: string;
  markdown: string;
  isHeading: boolean;
};

type PageMetadata = {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string | null;
  title: string;
  description: string;
  canonicalUrl: string;
  headings: string[];
};

type PageAnalysis = PageMetadata & {
  markdown?: string;
  plainText?: string;
  textLength: number;
  totalTextLength: number;
  truncated: boolean;
  links: PageLink[];
  images: PageImage[];
};

type TextAnalysis = {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string | null;
  title: string;
  headings: string[];
  markdown?: string;
  plainText?: string;
  textLength: number;
  totalTextLength: number;
  truncated: boolean;
};

type JsonAnalysis = {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string | null;
  jsonRootType: string;
  jsonKeys: string[];
  json?: string;
  textLength: number;
  totalTextLength: number;
  truncated: boolean;
};

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function sanitizeHtml(html: string): string {
  return html.replace(/\0/g, "");
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }

  if (maxChars <= 0) return "";
  const marker = "...".slice(0, maxChars);
  let end = maxChars - marker.length;
  if (end > 0 && /[\uD800-\uDBFF]/.test(value[end - 1]) && /[\uDC00-\uDFFF]/.test(value[end])) end--;
  return value.slice(0, end) + marker;
}

function toAbsoluteUrl(value: string | undefined, baseUrl: string): string {
  if (!value) {
    return "";
  }

  try {
    return new URL(value, baseUrl).toString();
  } catch {
    return "";
  }
}

function extractDescription($: cheerio.CheerioAPI): string {
  const candidates = [
    $('meta[name="description"]').attr("content"),
    $('meta[property="og:description"]').attr("content"),
    $('meta[name="twitter:description"]').attr("content")
  ];

  for (const candidate of candidates) {
    if (candidate) {
      return normalizeWhitespace(candidate);
    }
  }

  return "";
}

function cleanDocument($: cheerio.CheerioAPI): void {
  $(
    [
      "script",
      "style",
      "noscript",
      "svg",
      "canvas",
      "iframe",
      "form",
      "button",
      "input",
      "select",
      "textarea",
      "template",
      "nav",
      "aside",
      "footer",
      "[role='navigation']",
      "[role='complementary']",
      ".sidebar",
      ".share",
      ".social",
      ".advertisement",
      ".ads",
      ".cookie",
      ".modal"
    ].join(", ")
  ).remove();
}

async function extractReadableHtml(html: string, url: string): Promise<string | null> {
  try {
    const [{ JSDOM }, { Readability }] = await Promise.all([import("jsdom"), import("@mozilla/readability")]);
    const dom = new JSDOM(sanitizeHtml(html), { url });
    try { return new Readability(dom.window.document).parse()?.content?.trim() || null; }
    finally { dom.window.close(); }
  } catch { return null; }
}

// Readability can drop most headings on some markup (e.g. Parsoid HTML used by
// Wikipedia). When it loses the majority of headings, prefer the raw HTML so
// that DOM-based extraction keeps the section structure.
async function chooseExtractedDocument(html: string, url: string, original: cheerio.CheerioAPI, originalHeadings: number): Promise<cheerio.CheerioAPI> {
  const readable = await extractReadableHtml(html, url);
  if (!readable) return original;
  const $ = (await loadCheerio()).load(readable);
  const count = $("h1, h2, h3").length;
  return count >= 6 || count * 2 >= originalHeadings ? $ : original;
}

function scoreCandidate($: cheerio.CheerioAPI, element: Element): number {
  const node = $(element);
  const text = normalizeWhitespace(node.text());
  if (text.length < 200) {
    return -1;
  }

  const paragraphs = node.find("p").length;
  const headings = node.find("h1, h2, h3").length;
  const links = node.find("a").length;
  const textNodes = Math.max(text.length / 100, 1);
  const linkDensity = links / textNodes;

  return text.length + paragraphs * 120 + headings * 80 - linkDensity * 200;
}

function selectContentRoot($: cheerio.CheerioAPI): cheerio.Cheerio<Element> {
  const preferredSelectors = [
    "main",
    "article",
    "[role='main']",
    ".post-content",
    ".entry-content",
    ".article-body",
    ".content"
  ];

  for (const selector of preferredSelectors) {
    const node = $(selector).first() as cheerio.Cheerio<Element>;
    if (node.length > 0 && normalizeWhitespace(node.text()).length > 200) {
      return node;
    }
  }

  let bestElement: Element | null = null;
  let bestScore = -1;

  $("main, article, section, div").each((_, element) => {
    const score = scoreCandidate($, element);
    if (score > bestScore) {
      bestScore = score;
      bestElement = element;
    }
  });

  if (bestElement) {
    return $(bestElement);
  }

  return $("body").first() as cheerio.Cheerio<Element>;
}

function extractTextBlocks(
  $: cheerio.CheerioAPI,
  root: cheerio.Cheerio<Element>
): string[] {
  const blocks = root
    .find(CONTENT_BLOCK_SELECTOR)
    .toArray()
    .filter((element) => isBlockElement($, element))
    .map((element) => normalizeWhitespace($(element).text()))
    .filter(Boolean);

  if (blocks.length > 0) {
    return blocks;
  }

  const fallback = normalizeWhitespace(root.text());
  return fallback ? [fallback] : [];
}

function isBlockElement(
  $: cheerio.CheerioAPI,
  element: Element
): boolean {
  const tag = element.tagName.toLowerCase();
  return tag === "table" || $(element).closest("table").length === 0;
}

function tableCellMatrix(
  $: cheerio.CheerioAPI,
  node: cheerio.Cheerio<Element>
): string[][] {
  return node
    .find("tr")
    .toArray()
    .map((row) =>
      $(row)
        .find("th, td")
        .toArray()
        .map((cell) => normalizeWhitespace($(cell).text()))
    )
    .filter((row) => row.length > 0);
}

function renderTableToPlainText(matrix: string[][]): string {
  return matrix.map((row) => row.join(" | ")).join("\n");
}

function renderTableToMarkdown(
  $: cheerio.CheerioAPI,
  node: cheerio.Cheerio<Element>
): string {
  const matrix = tableCellMatrix($, node);
  if (matrix.length === 0) {
    return "";
  }

  const columnCount = Math.max(...matrix.map((row) => row.length));
  const renderRow = (row: string[]): string =>
    `| ${[
      ...row,
      ...Array(Math.max(columnCount - row.length, 0)).fill("")
    ]
      .map((cell) => cell.replace(/\|/g, "\\|"))
      .join(" | ")} |`;

  return [
    renderRow(matrix[0]),
    `| ${Array(columnCount).fill("---").join(" | ")} |`,
    ...matrix.slice(1).map(renderRow)
  ].join("\n");
}

function extractContentBlocks(
  $: cheerio.CheerioAPI,
  root: cheerio.Cheerio<Element>,
  baseUrl: string,
  format: "markdown" | "text"
): ContentBlock[] {
  return root
    .find(CONTENT_BLOCK_SELECTOR)
    .toArray()
    .filter((element) => isBlockElement($, element))
    .map((element) => {
      const tag = element.tagName.toLowerCase();
      const matrix = format === "text" && tag === "table" ? tableCellMatrix($, $(element)) : null;
      const plainText = format === "text" ? (matrix ? renderTableToPlainText(matrix) : tag === "pre" ? $(element).text().trim() : normalizeWhitespace($(element).text())) : "";
      const markdown = format === "markdown" ? renderNodeToMarkdown($, element, baseUrl) : "";
      if (!plainText && !markdown) {
        return null;
      }

      return {
        plainText,
        markdown,
        isHeading: /^h[1-6]$/.test(tag)
      };
    })
    .filter((block): block is ContentBlock => block !== null);
}

function splitIntoSections(
  blocks: ContentBlock[],
  format: "plainText" | "markdown"
): string[] {
  const sections: string[] = [];
  let current: string[] = [];

  for (const block of blocks) {
    if (block.isHeading && current.length > 0) {
      sections.push(current.join("\n\n"));
      current = [];
    }

    current.push(block[format]);
  }

  if (current.length > 0) {
    sections.push(current.join("\n\n"));
  }

  return sections.filter(Boolean);
}

function buildSectionAwareExcerpt(
  sections: string[],
  maxChars: number
): string {
  const fullText = sections.join("\n\n");
  if (fullText.length <= maxChars) {
    return fullText;
  }

  if (sections.length === 0) {
    return truncate(fullText, maxChars);
  }

  const result: string[] = [];
  let remaining = maxChars;

  for (let index = 0; index < sections.length && remaining > 0; index += 1) {
    const separatorLength = result.length > 0 ? 2 : 0;
    const sectionsLeft = sections.length - index;
    const available = remaining - separatorLength;
    if (available <= 0) break;
    const budget = Math.min(available, Math.max(Math.floor(available / sectionsLeft), 80));

    const piece = truncate(sections[index], budget);
    const consumed = piece.length + separatorLength;

    if (consumed > remaining) {
      result.push(truncate(sections[index], remaining - separatorLength));
      break;
    }

    result.push(piece);
    remaining -= consumed;
  }

  return result.join("\n\n");
}

function renderNodeToMarkdown(
  $: cheerio.CheerioAPI,
  element: Element,
  baseUrl: string
): string {
  const node = $(element);
  const tag = element.tagName.toLowerCase();

  if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag.slice(1));
    const text = normalizeWhitespace(node.text());
    return text ? `${"#".repeat(level)} ${text}` : "";
  }

  if (tag === "table") {
    return renderTableToMarkdown($, node);
  }

  if (tag === "p" || tag === "blockquote") {
    const text = renderInlineMarkdown($, element, baseUrl);
    if (!text) {
      return "";
    }

    return tag === "blockquote"
      ? text
          .split("\n")
          .map((line) => `> ${line}`)
          .join("\n")
      : text;
  }

  if (tag === "li") {
    const text = renderInlineMarkdown($, element, baseUrl);
    return text ? `- ${text}` : "";
  }

  if (tag === "pre") {
    const text = node.text().trim();
    return text ? `\`\`\`\n${text}\n\`\`\`` : "";
  }

  return "";
}

function renderInlineMarkdown(
  $: cheerio.CheerioAPI,
  element: Element,
  baseUrl: string
): string {
  const parts: string[] = [];

  for (const child of element.children) {
    if (child.type === "text") {
      const text = normalizeWhitespace(child.data ?? "");
      if (text) {
        parts.push(text);
      }
      continue;
    }

    if (child.type !== "tag") {
      continue;
    }

    const childNode = $(child);
    const childTag = child.tagName.toLowerCase();

    if (childTag === "a") {
      const text = normalizeWhitespace(childNode.text());
      const href = toAbsoluteUrl(childNode.attr("href"), baseUrl);
      if (text && href) {
        parts.push(`[${text}](${href})`);
      } else if (text) {
        parts.push(text);
      }
      continue;
    }

    if (childTag === "strong" || childTag === "b") {
      const text = renderInlineMarkdown($, child, baseUrl);
      if (text) {
        parts.push(`**${text}**`);
      }
      continue;
    }

    if (childTag === "em" || childTag === "i") {
      const text = renderInlineMarkdown($, child, baseUrl);
      if (text) {
        parts.push(`*${text}*`);
      }
      continue;
    }

    if (childTag === "code") {
      const text = normalizeWhitespace(childNode.text());
      if (text) {
        parts.push(`\`${text}\``);
      }
      continue;
    }

    const text = renderInlineMarkdown($, child, baseUrl);
    if (text) {
      parts.push(text);
    }
  }

  if (parts.length === 0) {
    return normalizeWhitespace($(element).text());
  }

  return normalizeWhitespace(parts.join(" "));
}

function buildBody(
  contentBlocks: ContentBlock[],
  fallbackText: string,
  format: "markdown" | "text",
  maxChars: number
): { body: string; totalTextLength: number } {
  const sections = splitIntoSections(
    contentBlocks,
    format === "markdown" ? "markdown" : "plainText"
  );

  if (sections.length > 0) {
    return { body: buildSectionAwareExcerpt(sections, maxChars), totalTextLength: sections.reduce((n, section) => n + section.length, 0) + (sections.length - 1) * 2 };
  }

  const full = normalizeWhitespace(fallbackText);
  return { body: truncate(full, maxChars), totalTextLength: full.length };
}

function extractLinks(
  $: cheerio.CheerioAPI,
  finalUrl: string,
  maxLinks: number
): PageLink[] {
  return $("a[href]")
    .toArray()
    .map((element) => {
      const text = normalizeWhitespace($(element).text());
      const href = toAbsoluteUrl($(element).attr("href"), finalUrl);
      if (!text || !href) {
        return null;
      }

      return { text, href };
    })
    .filter((link): link is PageLink => link !== null)
    .slice(0, maxLinks);
}

function extractImages(
  $: cheerio.CheerioAPI,
  root: cheerio.Cheerio<Element>,
  finalUrl: string,
  maxImages: number
): PageImage[] {
  const seen = new Set<string>();

  return root
    .find("img[src]")
    .toArray()
    .map((element) => {
      const node = $(element);
      const src = toAbsoluteUrl(node.attr("src"), finalUrl);
      if (!src || seen.has(src)) {
        return null;
      }

      seen.add(src);

      const alt = normalizeWhitespace(node.attr("alt") ?? "");
      const title = normalizeWhitespace(node.attr("title") ?? "");
      const figure = node.closest("figure");
      const caption = normalizeWhitespace(figure.find("figcaption").first().text());

      return {
        src,
        alt,
        title,
        caption
      };
    })
    .filter((image): image is PageImage => image !== null)
    .slice(0, maxImages);
}

async function extractMetadata(params: {
  sourceUrl: string;
  finalUrl: string;
  status: number;
  contentType: string | null;
  html: string;
}, document?: cheerio.CheerioAPI): Promise<PageMetadata> {
  const $ = document ?? (await loadCheerio()).load(params.html);
  cleanDocument($);

  const title = normalizeWhitespace($("title").first().text());
  const description = extractDescription($);
  const canonicalUrl =
    toAbsoluteUrl($('link[rel="canonical"]').attr("href"), params.finalUrl) ||
    params.finalUrl;
  const headings = $("h1, h2, h3")
    .toArray()
    .map((element) => normalizeWhitespace($(element).text()))
    .filter(Boolean)
    .slice(0, 20);

  return {
    url: params.sourceUrl,
    finalUrl: params.finalUrl,
    status: params.status,
    contentType: params.contentType,
    title,
    description,
    canonicalUrl,
    headings
  };
}

async function analyzeHtml(params: {
  sourceUrl: string;
  finalUrl: string;
  status: number;
  contentType: string | null;
  html: string;
  maxChars: number;
  maxLinks: number;
  maxImages: number;
  format: "markdown" | "text";
 } ): Promise<PageAnalysis> {
  const original = (await loadCheerio()).load(params.html);
  const originalHeadings = original("h1, h2, h3").length;
  const metadata = await extractMetadata(params, original);
  const $ = await chooseExtractedDocument(params.html, params.finalUrl, original, originalHeadings);
  cleanDocument($);

  const contentRoot = selectContentRoot($);
  const contentBlocks = extractContentBlocks($, contentRoot, params.finalUrl, params.format);
  const fallbackText =
    contentBlocks.length > 0 ? "" : extractTextBlocks($, contentRoot).join("\n\n");
  const { body, totalTextLength } = buildBody(
    contentBlocks,
    fallbackText,
    params.format,
    params.maxChars
  );
  const links = extractLinks($, params.finalUrl, params.maxLinks);
  const images = extractImages($, contentRoot, params.finalUrl, params.maxImages);

  const analysis: PageAnalysis = {
    ...metadata,
    textLength: body.length,
    totalTextLength,
    truncated: totalTextLength > params.maxChars,
    links,
    images
  };

  if (params.format === "markdown") {
    analysis.markdown = body;
  } else {
    analysis.plainText = body;
  }

  return analysis;
}

function isMarkdownResource(contentType: string | null, url: string): boolean {
  if (contentType && /text\/(x-)?markdown/i.test(contentType)) {
    return true;
  }

  // Many servers (e.g. raw.githubusercontent.com) serve .md files as text/plain.
  try {
    return /text\/plain/i.test(contentType ?? "") && /\.mdx?$/i.test(
      new URL(url).pathname
    );
  } catch {
    return false;
  }
}

function analyzeText(params: {
  sourceUrl: string;
  finalUrl: string;
  status: number;
  contentType: string | null;
  body: string;
  maxChars: number;
  includeBody: boolean;
}): TextAnalysis {
  const isMarkdown = isMarkdownResource(params.contentType, params.finalUrl);

  const headings = isMarkdown
    ? (params.body.match(/^#{1,6}\s+.+$/gm) ?? [])
        .map((line) => normalizeWhitespace(line.replace(/^#{1,6}\s+/, "")))
        .filter(Boolean)
        .slice(0, 20)
    : [];

  const firstHeading = headings[0] ?? "";
  const firstLine =
    (params.body.match(/^\s*\S.*$/m) ?? [""])[0].replace(/^\s+/, "");
  const title = normalizeWhitespace(firstHeading || firstLine).slice(0, 200);

  const body = params.includeBody ? truncate(params.body, params.maxChars) : "";
  const truncated = params.includeBody && params.body.length > params.maxChars;
  const analysis: TextAnalysis = {
    url: params.sourceUrl,
    finalUrl: params.finalUrl,
    status: params.status,
    contentType: params.contentType,
    title,
    headings,
    textLength: body.length,
    totalTextLength: params.body.length,
    truncated
  };

  if (params.includeBody) {
    if (isMarkdown) {
      analysis.markdown = body;
    } else {
      analysis.plainText = body;
    }
  }

  return analysis;
}

function formatJsonLossless(body: string): string {
  const tokens = body.match(/"(?:\\[\s\S]|[^"\\])*"|[^\s{}\[\],:"]+|[{}\[\],:]/g) ?? [];
  if (tokens.length > 100_000) return body;
  const out: string[] = [];
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i], prev = tokens[i-1], next = tokens[i+1];
    if (t === "{" || t === "[") {
      out.push(t); depth++;
      if (depth > 64) return body;
      if (next !== (t === "{" ? "}" : "]")) out.push("\n", "  ".repeat(depth));
    } else if (t === "}" || t === "]") {
      depth--;
      if (prev !== (t === "}" ? "{" : "[")) out.push("\n", "  ".repeat(depth));
      out.push(t);
    } else if (t === ",") out.push(",\n", "  ".repeat(depth));
    else if (t === ":") out.push(": ");
    else out.push(t);
  }
  return out.join("");
}

function describeJson(body: string): {
  formatted: string;
  jsonRootType: string;
  jsonKeys: string[];
} {
  try {
    const parsed = JSON.parse(body);

    if (Array.isArray(parsed)) {
      return {
        formatted: formatJsonLossless(body),
        jsonRootType: "array",
        jsonKeys: [`length: ${parsed.length}`]
      };
    }

    if (parsed !== null && typeof parsed === "object") {
      return {
        formatted: formatJsonLossless(body),
        jsonRootType: "object",
        jsonKeys: Object.keys(parsed)
      };
    }

    return {
      formatted: formatJsonLossless(body),
      jsonRootType: parsed === null ? "null" : typeof parsed,
      jsonKeys: []
    };
  } catch {
    return {
      formatted: body,
      jsonRootType: "unknown",
      jsonKeys: []
    };
  }
}

function analyzeJson(params: {
  sourceUrl: string;
  finalUrl: string;
  status: number;
  contentType: string | null;
  body: string;
  maxChars: number;
  includeJson: boolean;
}): JsonAnalysis {
  const { formatted, jsonRootType, jsonKeys } = describeJson(params.body);
  const body = params.includeJson ? truncate(formatted, params.maxChars) : "";
  const truncated = params.includeJson && formatted.length > params.maxChars;
  const analysis: JsonAnalysis = {
    url: params.sourceUrl,
    finalUrl: params.finalUrl,
    status: params.status,
    contentType: params.contentType,
    jsonRootType,
    jsonKeys,
    textLength: body.length,
    totalTextLength: formatted.length,
    truncated
  };

  if (params.includeJson) {
    analysis.json = body;
  }

  return analysis;
}

async function readBody(response: Response, contentType: string | null): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_DOWNLOAD_BYTES) throw new Error("Response exceeds 16 MiB download limit");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
  const charset = /;\s*charset\s*=\s*["']?([^;\s"']+)/i.exec(contentType ?? "")?.[1];
  return new TextDecoder(charset ?? "utf-8").decode(Buffer.concat(chunks, size));
}

async function fetchResource(params: {
  url: string;
  timeoutMs: number;
}): Promise<{
  body: string;
  finalUrl: string;
  status: number;
  contentType: string | null;
}> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), params.timeoutMs);

  try {
    const response = await fetch(params.url, {
      headers: {
        "user-agent": USER_AGENT,
        accept:
          "text/html,application/xhtml+xml,application/json,text/plain,text/markdown"
      },
      redirect: "follow",
      signal: controller.signal
    });

    const contentType = response.headers.get("content-type");
    if (
      contentType &&
      !HTML_CONTENT_TYPE_PATTERN.test(contentType) &&
      !JSON_CONTENT_TYPE_PATTERN.test(contentType) &&
      !TEXT_CONTENT_TYPE_PATTERN.test(contentType)
    ) {
      await response.body?.cancel();
      throw new Error(`Unsupported content type: ${contentType}`);
    }

    return {
      body: await readBody(response, contentType),
      finalUrl: response.url,
      status: response.status,
      contentType
    };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error(`Request timed out after ${params.timeoutMs}ms`);
    }

    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function createErrorResult(url: string, error: unknown) {
  const message = error instanceof Error ? error.message : "Unknown fetch error";

  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          url,
          error: message
        })
      }
    ],
    isError: true
  };
}

const server = new McpServer({
  name: "pagemcp",
  version: "0.5.0"
});

server.registerTool(
  "fetch_page",
  {
    title: "Fetch page content",
    description:
      "Fetches a resource from a URL. HTML pages return metadata, the body as either markdown or plain text (selected via format), and key links; tables are converted to markdown tables. JSON endpoints (application/json and variants) return a prettified json body plus root type and top-level keys. Plain text and markdown files return the raw text body with a detected title and headings for markdown. Returns isError when the HTTP status is 400 or higher.",
    inputSchema: {
      url: z.string().url().describe("The page URL to fetch."),
      format: z
        .enum(["markdown", "text"])
        .default("markdown")
        .describe(
          "Body format to return for HTML pages. Only one of markdown or plainText is included to save tokens. Ignored for JSON and text resources."
        ),
      maxChars: z
        .number()
        .int()
        .min(500)
        .max(50_000)
        .default(DEFAULT_MAX_CHARS)
        .describe("Maximum number of extracted characters to return."),
      timeoutMs: z
        .number()
        .int()
        .min(1_000)
        .max(60_000)
        .default(DEFAULT_TIMEOUT_MS)
        .describe("Fetch timeout in milliseconds."),
      maxLinks: z
        .number()
        .int()
        .min(0)
        .max(100)
        .default(DEFAULT_MAX_LINKS)
        .describe("Maximum number of links to include in the result."),
      maxImages: z
        .number()
        .int()
        .min(0)
        .max(100)
        .default(DEFAULT_MAX_IMAGES)
        .describe("Maximum number of images to include in the result.")
    }
  },
  async ({ url, format, maxChars, timeoutMs, maxLinks, maxImages }) => {
    try {
      const response = await fetchResource({ url, timeoutMs });
      const isJson =
        response.contentType !== null &&
        JSON_CONTENT_TYPE_PATTERN.test(response.contentType);

      if (isJson) {
        const analysis = analyzeJson({
          sourceUrl: url,
          finalUrl: response.finalUrl,
          status: response.status,
          contentType: response.contentType,
          body: response.body,
          maxChars,
          includeJson: true
        });

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(analysis)
            }
          ],
          isError: response.status >= 400
        };
      }

      if (
        response.contentType !== null &&
        TEXT_CONTENT_TYPE_PATTERN.test(response.contentType)
      ) {
        const analysis = analyzeText({
          sourceUrl: url,
          finalUrl: response.finalUrl,
          status: response.status,
          contentType: response.contentType,
          body: response.body,
          maxChars,
          includeBody: true
        });

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(analysis)
            }
          ],
          isError: response.status >= 400
        };
      }

      const analysis = await analyzeHtml({
        sourceUrl: url,
        finalUrl: response.finalUrl,
        status: response.status,
        contentType: response.contentType,
        html: response.body,
        maxChars,
        maxLinks,
        maxImages,
        format
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(analysis)
          }
        ],
        isError: response.status >= 400
      };
    } catch (error) {
      return createErrorResult(url, error);
    }
  }
);

server.registerTool(
  "fetch_page_metadata",
  {
    title: "Fetch page metadata",
    description:
      "Fetches a resource from a URL and returns only lightweight metadata. HTML pages return title, description, headings, and canonical URL; JSON endpoints return root type, top-level keys, and payload size; text resources return a detected title, markdown headings, and payload size. Returns isError when the HTTP status is 400 or higher.",
    inputSchema: {
      url: z.string().url().describe("The page URL to fetch."),
      timeoutMs: z
        .number()
        .int()
        .min(1_000)
        .max(60_000)
        .default(DEFAULT_TIMEOUT_MS)
        .describe("Fetch timeout in milliseconds.")
    }
  },
  async ({ url, timeoutMs }) => {
    try {
      const response = await fetchResource({ url, timeoutMs });
      const isJson =
        response.contentType !== null &&
        JSON_CONTENT_TYPE_PATTERN.test(response.contentType);

      const payload = isJson
        ? analyzeJson({
            sourceUrl: url,
            finalUrl: response.finalUrl,
            status: response.status,
            contentType: response.contentType,
            body: response.body,
            maxChars: DEFAULT_MAX_CHARS,
            includeJson: false
          })
        : response.contentType !== null &&
            TEXT_CONTENT_TYPE_PATTERN.test(response.contentType)
          ? analyzeText({
              sourceUrl: url,
              finalUrl: response.finalUrl,
              status: response.status,
              contentType: response.contentType,
              body: response.body,
              maxChars: DEFAULT_MAX_CHARS,
              includeBody: false
            })
          : await extractMetadata({
            sourceUrl: url,
            finalUrl: response.finalUrl,
            status: response.status,
            contentType: response.contentType,
            html: response.body
          });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(payload)
          }
        ],
        isError: response.status >= 400
      };
    } catch (error) {
      return createErrorResult(url, error);
    }
  }
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error("Failed to start pagemcp:", error);
  process.exit(1);
});
