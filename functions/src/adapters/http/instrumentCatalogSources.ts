import type { CatalogInstrument } from "../../contexts/portfolio/holdings/domain/model/instrumentSearch";

const NAVER_MARKET_API = "https://m.stock.naver.com/api/stocks/marketValue";
const NAVER_ETF_API =
  "https://finance.naver.com/api/sise/etfItemList.nhn?etfType=0&targetColumn=market_sum&sortOrder=desc";
const KRX_CORPORATION_LIST =
  "https://kind.krx.co.kr/corpgeneral/corpList.do?method=download&searchType=13";
const NASDAQ_LISTED =
  "https://www.nasdaqtrader.com/dynamic/symdir/nasdaqlisted.txt";
const OTHER_LISTED =
  "https://www.nasdaqtrader.com/dynamic/symdir/otherlisted.txt";
const PAGE_SIZE = 100;

interface NaverMarketRow {
  readonly itemCode?: unknown;
  readonly stockName?: unknown;
  readonly stockEndType?: unknown;
}

interface NaverMarketResponse {
  readonly totalCount?: unknown;
  readonly stocks?: readonly NaverMarketRow[];
}

function requestHeaders(): Record<string, string> {
  return {
    "User-Agent": "Mozilla/5.0 (compatible; HouseholdAccountCatalog/1.0)",
    Accept: "application/json,text/plain,text/html,*/*",
  };
}

async function fetchBytes(url: string): Promise<Buffer> {
  const response = await fetch(url, { headers: requestHeaders() });
  if (!response.ok) throw new Error(`CATALOG_SOURCE_HTTP_${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function fetchJson<T>(url: string): Promise<T> {
  return JSON.parse((await fetchBytes(url)).toString("utf8")) as T;
}

async function fetchNaverMarket(market: "KOSPI" | "KOSDAQ") {
  const page = (number: number) =>
    fetchJson<NaverMarketResponse>(
      `${NAVER_MARKET_API}/${market}?page=${number}&pageSize=${PAGE_SIZE}`,
    );
  const first = await page(1);
  const total = Number(first.totalCount);
  if (!Number.isSafeInteger(total) || total <= 0) {
    throw new Error("CATALOG_DOMESTIC_COUNT_INVALID");
  }
  const pageCount = Math.ceil(total / PAGE_SIZE);
  const payloads: NaverMarketResponse[] = [first];
  for (let start = 2; start <= pageCount; start += 6) {
    payloads.push(
      ...(await Promise.all(
        Array.from(
          { length: Math.min(6, pageCount - start + 1) },
          (_, index) => page(start + index),
        ),
      )),
    );
  }
  const rows = payloads.flatMap(({ stocks }) => stocks ?? []);
  if (rows.length !== total) throw new Error("CATALOG_DOMESTIC_PAGE_INCOMPLETE");
  return rows.map((row) => {
    const code = String(row.itemCode ?? "").trim();
    const name = String(row.stockName ?? "").trim();
    if (code === "" || name === "") throw new Error("CATALOG_DOMESTIC_ROW_INVALID");
    return { code, name, kind: String(row.stockEndType ?? "").toUpperCase() };
  });
}

function decodeHtmlText(value: string): string {
  return value
    .replace(/<[^>]+>/gu, "")
    .replace(/&amp;/giu, "&")
    .replace(/&nbsp;/giu, " ")
    .replace(/&#39;/giu, "'")
    .replace(/&quot;/giu, '"')
    .replace(/\s+/gu, " ")
    .trim();
}

async function fetchListedCorporations() {
  const html = new TextDecoder("euc-kr").decode(
    await fetchBytes(KRX_CORPORATION_LIST),
  );
  return [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/giu)]
    .slice(1)
    .map((match) =>
      [...match[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/giu)].map((cell) =>
        decodeHtmlText(cell[1]),
      ),
    )
    .filter((cells) =>
      cells.length >= 3 &&
      (cells[1] === "유가" || cells[1] === "코스닥") &&
      /^[0-9A-Z]{6}$/u.test(cells[2] ?? ""),
    )
    .map((cells) => ({ code: cells[2], name: cells[0], kind: "STOCK" }));
}

async function fetchEtfCodes(): Promise<ReadonlySet<string>> {
  const text = new TextDecoder("euc-kr").decode(await fetchBytes(NAVER_ETF_API));
  const parsed = JSON.parse(text) as {
    result?: { etfItemList?: readonly { itemcode?: unknown }[] };
  };
  const rows = parsed.result?.etfItemList;
  if (!Array.isArray(rows) || rows.length < 500) {
    throw new Error("CATALOG_ETF_SOURCE_INVALID");
  }
  return new Set(rows.map(({ itemcode }) => String(itemcode ?? "").trim()));
}

function headerIndex(line: string): Readonly<Record<string, number>> {
  return Object.fromEntries(
    line.split("|").map((field, index) => [field.trim(), index]),
  );
}

function field(
  columns: readonly string[],
  index: Readonly<Record<string, number>>,
  name: string,
): string {
  const position = index[name];
  return position === undefined ? "" : (columns[position] ?? "").trim();
}

function parseUsSymbols(
  text: string,
  kind: "nasdaq" | "other",
): readonly CatalogInstrument[] {
  const lines = text
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const index = headerIndex(lines[0] ?? "");
  return lines
    .slice(1)
    .filter((line) => !line.startsWith("File Creation Time"))
    .map((line) => line.split("|"))
    .filter((columns) => field(columns, index, "Test Issue") !== "Y")
    .map((columns): CatalogInstrument | undefined => {
      const code =
        kind === "nasdaq"
          ? field(columns, index, "Symbol")
          : field(columns, index, "ACT Symbol") ||
            field(columns, index, "NASDAQ Symbol") ||
            field(columns, index, "CQS Symbol");
      const name = field(columns, index, "Security Name");
      if (code === "" || name === "") return undefined;
      return {
        market: "US",
        instrumentType:
          field(columns, index, "ETF") === "Y" ? "ETF" : "STOCK",
        code,
        name,
      };
    })
    .filter((value): value is CatalogInstrument => value !== undefined);
}

export async function loadDomesticCatalog(): Promise<readonly CatalogInstrument[]> {
  const [kospi, kosdaq, corporations, etfCodes] = await Promise.all([
    fetchNaverMarket("KOSPI"),
    fetchNaverMarket("KOSDAQ"),
    fetchListedCorporations(),
    fetchEtfCodes(),
  ]);
  const unique = new Map<string, CatalogInstrument>();
  for (const row of [...kospi, ...kosdaq, ...corporations]) {
    const instrumentType = etfCodes.has(row.code) || row.kind === "ETF"
      ? "ETF"
      : row.kind.includes("ETN")
        ? "ETN"
        : "STOCK";
    unique.set(row.code, {
      market: "KRX",
      instrumentType,
      code: row.code,
      name: row.name,
    });
  }
  for (const code of etfCodes) {
    if (!unique.has(code)) throw new Error("CATALOG_ETF_MARKET_MISMATCH");
  }
  return [...unique.values()].sort((left, right) =>
    left.code.localeCompare(right.code),
  );
}

export async function loadUsCatalog(): Promise<readonly CatalogInstrument[]> {
  const [nasdaq, other] = await Promise.all([
    fetchBytes(NASDAQ_LISTED),
    fetchBytes(OTHER_LISTED),
  ]);
  const unique = new Map<string, CatalogInstrument>();
  for (const item of [
    ...parseUsSymbols(nasdaq.toString("utf8"), "nasdaq"),
    ...parseUsSymbols(other.toString("utf8"), "other"),
  ]) {
    const previous = unique.get(item.code);
    if (previous === undefined || previous.instrumentType !== "ETF") {
      unique.set(item.code, item);
    }
  }
  return [...unique.values()].sort((left, right) =>
    left.code.localeCompare(right.code),
  );
}
