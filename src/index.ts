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
const USER_AGENT =
  "PageMCP/0.1 (+https://modelcontextprotocol.io; LM Studio tool server)";

type PageLink = {
  text: string;
  href: string;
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
  markdown: string;
  plainText: string;
  textLength: number;
  totalTextLength: number;
  truncated: boolean;
  links: PageLink[];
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
    .find("h1, h2, h3, h4, h5, h6, p, li, blockquote, pre")
    .toArray()
    .map((element) => normalizeWhitespace($(element).text()))
    .filter(Boolean);

  if (blocks.length > 0) {
    return blocks;
  }

  const fallback = normalizeWhitespace(root.text());
  return fallback ? [fallback] : [];
}

function extractContentBlocks(
  $: cheerio.CheerioAPI,
  root: cheerio.Cheerio<Element>,
  baseUrl: string
): ContentBlock[] {
  return root
    .find("h1, h2, h3, h4, h5, h6, p, li, blockquote, pre")
    .toArray()
    .map((element) => {
      const tag = element.tagName.toLowerCase();
      const plainText = normalizeWhitespace($(element).text());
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

  if (tag === "h1" || tag === "h2" || tag === "h3" || tag === "h4") {
    const level = Number(tag.slice(1));
    const text = normalizeWhitespace(node.text());
    return text ? `${"#".repeat(level)} ${text}` : "";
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

function buildMarkdown(
  $: cheerio.CheerioAPI,
  root: cheerio.Cheerio<Element>,
  baseUrl: string,
  maxChars: number
): string {
  const blocks = extractContentBlocks($, root, baseUrl);
  const sections = splitIntoSections(blocks, "markdown");

  if (sections.length > 0) {
    return buildSectionAwareExcerpt(sections, maxChars);
  }

  return truncate(normalizeWhitespace(root.text()), maxChars);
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
}): PageAnalysis {
  const metadata = extractMetadata(params);
  const extractedHtml = extractReadableHtml(params.html, params.finalUrl) ?? params.html;
  const $ = cheerio.load(extractedHtml);
  cleanDocument($);

  const contentRoot = selectContentRoot($);
  const contentBlocks = extractContentBlocks($, contentRoot, params.finalUrl);
  const plainTextSections = splitIntoSections(contentBlocks, "plainText");
  const extractedPlainText =
    plainTextSections.length > 0
      ? plainTextSections.join("\n\n")
      : extractTextBlocks($, contentRoot).join("\n\n");
  const plainText =
    plainTextSections.length > 0
      ? buildSectionAwareExcerpt(plainTextSections, params.maxChars)
      : truncate(extractedPlainText, params.maxChars);
  const markdown = buildMarkdown($, contentRoot, params.finalUrl, params.maxChars);
  const links = extractLinks($, params.finalUrl, params.maxLinks);

  return {
    ...metadata,
    markdown,
    plainText,
    textLength: plainText.length,
    totalTextLength: extractedPlainText.length,
    truncated: extractedPlainText.length > params.maxChars,
    links
  };
}

async function fetchHtml(params: {
  url: string;
  timeoutMs: number;
}): Promise<{
  html: string;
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
        accept: "text/html,application/xhtml+xml"
      },
      redirect: "follow",
      signal: controller.signal
    });

    const contentType = response.headers.get("content-type");
    if (contentType && !contentType.includes("text/html")) {
      throw new Error(`Unsupported content type: ${contentType}`);
    }

    return {
      html: await response.text(),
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
        text: JSON.stringify(
          {
            url,
            error: message
          },
          null,
          2
        )
      }
    ],
    isError: true
  };
}

const server = new McpServer({
  name: "pagemcp",
  version: "0.2.0"
});

server.registerTool(
  "fetch_page",
  {
    title: "Fetch page content",
    description:
      "Fetches an HTML page from a URL and returns metadata, extracted markdown, plain text, and key links.",
    inputSchema: {
      url: z.string().url().describe("The page URL to fetch."),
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
        .describe("Maximum number of links to include in the result.")
    }
  },
  async ({ url, maxChars, timeoutMs, maxLinks }) => {
    try {
      const response = await fetchHtml({ url, timeoutMs });
      const analysis = analyzeHtml({
        sourceUrl: url,
        finalUrl: response.finalUrl,
        status: response.status,
        contentType: response.contentType,
        html: response.html,
        maxChars,
        maxLinks
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(analysis, null, 2)
          }
        ]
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
      "Fetches an HTML page from a URL and returns only lightweight metadata such as title, description, headings, and canonical URL.",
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
      const response = await fetchHtml({ url, timeoutMs });
      const metadata = extractMetadata({
        sourceUrl: url,
        finalUrl: response.finalUrl,
        status: response.status,
        contentType: response.contentType,
        html: response.html
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(metadata, null, 2)
          }
        ]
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
