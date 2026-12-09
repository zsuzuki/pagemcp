import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Readability } from "@mozilla/readability";
import * as cheerio from "cheerio";
import type { Element } from "domhandler";
import { JSDOM } from "jsdom";
import { z } from "zod";

const DEFAULT_MAX_CHARS = 20_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_LINKS = 20;
const DEFAULT_MAX_IMAGES = 12;
const USER_AGENT =
  "PageMCP/0.5 (+https://modelcontextprotocol.io; LM Studio tool server)";

const CONTENT_BLOCK_SELECTOR =
  "h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, table";

const HTML_CONTENT_TYPE_PATTERN = /text\/html|application\/xhtml\+xml/i;
const JSON_CONTENT_TYPE_PATTERN = /application\/[\w.+-]*json/i;
const TEXT_CONTENT_TYPE_PATTERN = /text\/plain|text\/(x-)?markdown/i;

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

  return `${value.slice(0, maxChars)}...`;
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

function extractReadableHtml(html: string, url: string): string | null {
  try {
    const dom = new JSDOM(sanitizeHtml(html), { url });
    const article = new Readability(dom.window.document).parse();
    return article?.content?.trim() || null;
  } catch {
    return null;
  }
}

// Readability can drop most headings on some markup (e.g. Parsoid HTML used by
// Wikipedia). When it loses the majority of headings, prefer the raw HTML so
// that DOM-based extraction keeps the section structure.
function chooseExtractedHtml(html: string, url: string): string {
  const readableHtml = extractReadableHtml(html, url);
  if (!readableHtml) {
    return html;
  }

  const headingSelector = "h1, h2, h3";
  const readableHeadings = cheerio.load(readableHtml)(headingSelector).length;
  const originalHeadings = cheerio.load(html)(headingSelector).length;

  if (readableHeadings >= 6 || readableHeadings * 2 >= originalHeadings) {
    return readableHtml;
  }

  return html;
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
  baseUrl: string
): ContentBlock[] {
  return root
    .find(CONTENT_BLOCK_SELECTOR)
    .toArray()
    .filter((element) => isBlockElement($, element))
    .map((element) => {
      const tag = element.tagName.toLowerCase();
      const matrix =
        tag === "table" ? tableCellMatrix($, $(element)) : null;
      const plainText = matrix
        ? renderTableToPlainText(matrix)
        : normalizeWhitespace($(element).text());
      const markdown = renderNodeToMarkdown($, element, baseUrl);

      if (!plainText || !markdown) {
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
    const budget = Math.max(
      Math.floor((remaining - separatorLength) / sectionsLeft),
      80
    );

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
): string {
  const sections = splitIntoSections(
    contentBlocks,
    format === "markdown" ? "markdown" : "plainText"
  );

  if (sections.length > 0) {
    return buildSectionAwareExcerpt(sections, maxChars);
  }

  return truncate(normalizeWhitespace(fallbackText), maxChars);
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

function extractMetadata(params: {
  sourceUrl: string;
  finalUrl: string;
  status: number;
  contentType: string | null;
  html: string;
}): PageMetadata {
  const $ = cheerio.load(params.html);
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

function analyzeHtml(params: {
  sourceUrl: string;
  finalUrl: string;
  status: number;
  contentType: string | null;
  html: string;
  maxChars: number;
  maxLinks: number;
  maxImages: number;
  format: "markdown" | "text";
}): PageAnalysis {
  const metadata = extractMetadata(params);
  const extractedHtml = chooseExtractedHtml(params.html, params.finalUrl);
  const $ = cheerio.load(extractedHtml);
  cleanDocument($);

  const contentRoot = selectContentRoot($);
  const contentBlocks = extractContentBlocks($, contentRoot, params.finalUrl);
  const fallbackText =
    contentBlocks.length > 0
      ? splitIntoSections(contentBlocks, "plainText").join("\n\n")
      : extractTextBlocks($, contentRoot).join("\n\n");
  const body = buildBody(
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
    totalTextLength: fallbackText.length,
    truncated: fallbackText.length > params.maxChars,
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
  const isMarkdown = isMarkdownResource(params.contentType, params.sourceUrl);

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

  const truncated = params.body.length > params.maxChars;
  const analysis: TextAnalysis = {
    url: params.sourceUrl,
    finalUrl: params.finalUrl,
    status: params.status,
    contentType: params.contentType,
    title,
    headings,
    textLength: params.includeBody
      ? Math.min(params.body.length, params.maxChars)
      : 0,
    totalTextLength: params.body.length,
    truncated
  };

  if (params.includeBody) {
    const body = truncated
      ? `${params.body.slice(0, params.maxChars)}...`
      : params.body;

    if (isMarkdown) {
      analysis.markdown = body;
    } else {
      analysis.plainText = body;
    }
  }

  return analysis;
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
        formatted: JSON.stringify(parsed, null, 2),
        jsonRootType: "array",
        jsonKeys: [`length: ${parsed.length}`]
      };
    }

    if (parsed !== null && typeof parsed === "object") {
      return {
        formatted: JSON.stringify(parsed, null, 2),
        jsonRootType: "object",
        jsonKeys: Object.keys(parsed)
      };
    }

    return {
      formatted: JSON.stringify(parsed),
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
  const truncated = formatted.length > params.maxChars;
  const analysis: JsonAnalysis = {
    url: params.sourceUrl,
    finalUrl: params.finalUrl,
    status: params.status,
    contentType: params.contentType,
    jsonRootType,
    jsonKeys,
    textLength: params.includeJson
      ? Math.min(formatted.length, params.maxChars)
      : 0,
    totalTextLength: formatted.length,
    truncated
  };

  if (params.includeJson) {
    analysis.json = truncated ? truncate(formatted, params.maxChars) : formatted;
  }

  return analysis;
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
      throw new Error(`Unsupported content type: ${contentType}`);
    }

    return {
      body: await response.text(),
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

      const analysis = analyzeHtml({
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
          : extractMetadata({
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
