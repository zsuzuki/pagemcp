# PageMCP

LM Studio からツールとして使える、URL指定でページを取得・整形する軽量 MCP サーバーです。

HTML ページを取得し、ローカル LLM が扱いやすいメタデータ、Markdown、プレーンテキストに変換して返します。重いブラウザ操作や要約処理は持たせず、軽量な「取得と整形」に責務を絞っています。

Repository description:

> Lightweight MCP server for LM Studio that fetches web pages and returns metadata, markdown, and plain text.

## できること

- `fetch_page` ツールで Web ページを取得
- タイトル、description、canonical URL、見出し、主要リンクを抽出
- 本文を Markdown とプレーンテキストの両方で返却
- `fetch_page_metadata` で軽量にメタ情報だけ確認できる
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
  "maxChars": 12000,
  "timeoutMs": 15000,
  "maxLinks": 20
}
```

返却例:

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
  "markdown": "# Example Domain\n\nThis domain is for use in illustrative examples in documents.",
  "plainText": "Example Domain\n\nThis domain is for use in illustrative examples in documents.",
  "textLength": 74,
  "links": [
    {
      "text": "More information...",
      "href": "https://www.iana.org/domains/example"
    }
  ]
}
```

### `fetch_page_metadata`

入力:

```json
{
  "url": "https://example.com",
  "timeoutMs": 15000
}
```

返却例:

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

## 補足

- HTML 以外の content-type はエラーにします
- JavaScript 実行後のレンダリングは行いません
- ログイン必須ページや bot 対策の強いサイトでは取得できない場合があります
- 軽量さ優先のため、要約やブラウザ操作は MCP サーバー側では行いません

必要なら次の拡張も入れられます。

- Readability ベースの本文抽出
- スクリーンショット取得
- Playwright を使った JS レンダリング対応
