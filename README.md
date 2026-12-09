# PageMCP

LM Studio からツールとして使える、URL指定でページを取得・整形する軽量 MCP サーバーです。

HTML ページを取得し、ローカル LLM が扱いやすいメタデータ、Markdown、プレーンテキストに変換して返します。重いブラウザ操作や要約処理は持たせず、軽量な「取得と整形」に責務を絞っています。

Repository description:

> Lightweight MCP server for LM Studio that fetches web pages and returns metadata, markdown, and plain text.

## できること

- `fetch_page` ツールで Web ページを取得
- タイトル、description、canonical URL、見出し、主要リンクを抽出
- 本文を Markdown またはプレーンテキストから 1 つを選んで返却（`format` パラメータ）
- テーブルを Markdown テーブルに変換
- 大きいページでも Readability ベースで本文を優先抽出
- `fetch_page_metadata` で軽量にメタ情報だけ確認できる
- JSON API（`application/json` 系）も取得でき、整形済み JSON とルート型・最上位キーを返却
- `.txt` / `.md` のようなテキストファイルも取得でき、Markdown は見出し抽出つきで返却
- `stdio` で動くので LM Studio のローカル MCP と相性がよい

## セットアップ

```bash
npm install
npm run build
```

開発時は次でも起動できます。

```bash
npm run dev
```

## LM Studio 設定例

LM Studio の `mcp.json` に次のような設定を追加します。

```json
{
  "mcpServers": {
    "pagemcp": {
      "command": "node",
      "args": [
        "/path/to/pagemcp/dist/index.js"
      ]
    }
  }
}
```

ビルドせずに使う場合は `tsx` でも起動できます。

```json
{
  "mcpServers": {
    "pagemcp": {
      "command": "npx",
      "args": [
        "tsx",
        "/path/to/pagemcp/src/index.ts"
      ]
    }
  }
}
```

## ツール仕様

### `fetch_page`

入力:

```json
{
  "url": "https://example.com",
  "format": "markdown",
  "maxChars": 20000,
  "timeoutMs": 15000,
  "maxLinks": 20,
  "maxImages": 12
}
```

`format` は `markdown`（既定）または `text`。本文は選んだ形式のキー（`markdown` または `plainText`）1 つだけを返します。トークン消費を抑えるための設計です。JSON API・テキスト資源では無視されます。

返却例（`format: "markdown"`）:

```json
{
  "url": "https://example.com",
  "finalUrl": "https://example.com/",
  "status": 200,
  "contentType": "text/html; charset=UTF-8",
  "title": "Example Domain",
  "description": "",
  "canonicalUrl": "https://example.com/",
  "headings": [
    "Example Domain"
  ],
  "markdown": "# Example Domain\n\nThis domain is for use in illustrative examples in documents.\n\n| A | B |\n| --- | --- |\n| 1 | 2 |",
  "textLength": 74,
  "totalTextLength": 74,
  "truncated": false,
  "links": [
    {
      "text": "More information...",
      "href": "https://www.iana.org/domains/example"
    }
  ],
  "images": [
    {
      "src": "https://example.com/hero.png",
      "alt": "Example hero image",
      "title": "",
      "caption": "Overview of the example feature"
    }
  ]
}
```

JSON API（例: `https://example.com/api/todos/1`）の返却例:

```json
{
  "url": "https://example.com/api/todos/1",
  "finalUrl": "https://example.com/api/todos/1",
  "status": 200,
  "contentType": "application/json",
  "jsonRootType": "object",
  "jsonKeys": ["userId", "id", "title", "completed"],
  "json": "{\n  \"userId\": 1,\n  \"id\": 1,\n  \"title\": \"...\",\n  \"completed\": false\n}",
  "textLength": 84,
  "totalTextLength": 84,
  "truncated": false
}
```

`json` は整形（2スペースインデント）済みで、`maxChars` を超える場合は打ち切られます。配列の場合は `jsonKeys` に `length: N` が入ります。

テキストファイル（`.txt` / `.md`）の返却例:

```json
{
  "url": "https://example.com/README.md",
  "finalUrl": "https://example.com/README.md",
  "status": 200,
  "contentType": "text/plain; charset=utf-8",
  "title": "My Project",
  "headings": ["My Project", "Installing", "Usage"],
  "markdown": "# My Project\n\n...",
  "textLength": 1200,
  "totalTextLength": 1200,
  "truncated": false
}
```

- `text/plain` は `plainText` キー、`text/markdown`（および `.md` / `.mdx` 拡張子の `text/plain`）は `markdown` キーに入ります
- Markdown の場合は `#` 見出しから `title` と `headings`（最大20件）を抽出します。プレーンテキストの `title` は最初の非空行です
- 本文はそのまま（生テキスト）で、`maxChars` を超えると打ち切られます

### `fetch_page_metadata`

入力:

```json
{
  "url": "https://example.com",
  "timeoutMs": 15000
}
```

返却例（compact JSON）:

```json
{
  "url": "https://example.com",
  "finalUrl": "https://example.com/",
  "status": 200,
  "contentType": "text/html; charset=UTF-8",
  "title": "Example Domain",
  "description": "",
  "canonicalUrl": "https://example.com/",
  "headings": [
    "Example Domain"
  ]
}
```

JSON API の場合は本文を含めず、ライトウェイトな情報のみ返します:

```json
{
  "url": "https://example.com/api/todos",
  "finalUrl": "https://example.com/api/todos",
  "status": 200,
  "contentType": "application/json",
  "jsonRootType": "array",
  "jsonKeys": ["length: 20"],
  "textLength": 0,
  "totalTextLength": 2271,
  "truncated": false
}
```

テキスト資源の場合は `title`・`headings`・サイズのみを返します（本文なし）。

## 補足

- `text/html`、`application/xhtml+xml`、`application/json` 系（`application/hal+json` などのバリアント含む）、`text/plain`、`text/markdown` 以外の content-type はエラーにします
- JSON レスポンスがパースできない場合もエラーにはせず、生テキストのまま `jsonRootType: "unknown"` で返します
- HTTP status が 400 以上のときは `isError: true` で返します（本文解析結果はそのまま含まれます）
- JavaScript 実行後のレンダリングは行いません
- ログイン必須ページや bot 対策の強いサイトでは取得できない場合があります
- 軽量さ優先のため、要約やブラウザ操作は MCP サーバー側では行いません
- `fetch_page` は Readability による本文抽出を優先し、失敗時・見出しの大半が失われる場合は DOM ベース抽出にフォールバックします
- `format` で本文は Markdown かプレーンテキストのどちらか一方だけを返します
- `format: "markdown"` 时、テーブルはパイプ区切りの Markdown テーブルに変換されます（h5/h6 見出しも保持されます）
- 返却 JSON はインデントなしの compact 形式です（LM Studio 側のトークン節約）
- `textLength` は返却文字数、`totalTextLength` は抽出できた全文字数、`truncated` は `maxChars` により打ち切られたかを示します
- 既定の `maxChars` は 20000 です。長い技術文書でも後半セクションが落ちにくく、必要なら 500 から 50000 の範囲で調整できます
- `images` には本文領域から抽出した画像の `src`、`alt`、`title`、`figcaption` を返します
- `maxImages` の既定値は 12 です。画像そのもののダウンロードや OCR は行いません

必要なら次の拡張も入れられます。

- スクリーンショット取得
- Playwright を使った JS レンダリング対応
