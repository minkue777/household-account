import type {
  ExternalTextHttpTransportPort,
  ExternalTextHttpTransportRequest,
  ExternalTextHttpTransportResult,
} from "../../platform/external-operations/application/ports/out/externalTextHttpTransportPort";

function decoderFor(contentType: string | null): TextDecoder {
  const charset = contentType
    ?.match(/charset\s*=\s*["']?([^;"']+)/iu)?.[1]
    ?.trim()
    .toLowerCase();
  try {
    return new TextDecoder(charset ?? "utf-8");
  } catch {
    return new TextDecoder("utf-8");
  }
}

async function readBoundedBody(
  response: Response,
  maxResponseBytes: number,
  captureSetCookies: boolean,
): Promise<ExternalTextHttpTransportResult> {
  const setCookieHeaders = captureSetCookies
    ? response.headers.getSetCookie()
    : [];
  const responseMetadata = {
    ...(response.headers.get("location") === null
      ? {}
      : { location: response.headers.get("location")! }),
    ...(setCookieHeaders.length === 0 ? {} : { setCookieHeaders }),
  };
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxResponseBytes) {
    await response.body?.cancel();
    return { kind: "response-too-large", bodyBytes: declared };
  }
  if (response.body === null) {
    return {
      kind: "response",
      status: response.status,
      body: "",
      bodyBytes: 0,
      ...responseMetadata,
    };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    bytes += next.value.byteLength;
    if (bytes > maxResponseBytes) {
      await reader.cancel();
      return { kind: "response-too-large", bodyBytes: bytes };
    }
    chunks.push(next.value);
  }
  const combined = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    kind: "response",
    status: response.status,
    body: decoderFor(response.headers.get("content-type")).decode(combined),
    bodyBytes: bytes,
    ...responseMetadata,
  };
}

export class NodeExternalTextHttpTransport
  implements ExternalTextHttpTransportPort
{
  constructor(private readonly fetcher: (url: string, init: {
    method: "GET" | "POST"; headers: Readonly<Record<string, string>>; body?: string;
    redirect: "manual"; signal: AbortSignal;
  }) => Promise<Response> = globalThis.fetch) {}
  async execute(
    request: ExternalTextHttpTransportRequest,
  ): Promise<ExternalTextHttpTransportResult> {
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), request.timeoutMs);
    try {
      const response = await this.fetcher(request.url, {
        method: request.method,
        headers: request.headers,
        ...(request.body === undefined ? {} : { body: request.body }),
        redirect: "manual",
        signal: abort.signal,
      });
      return await readBoundedBody(
        response,
        request.maxResponseBytes,
        request.captureSetCookies === true,
      );
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        return { kind: "timeout" };
      }
      return { kind: "network-failure", code: "FETCH_FAILED" };
    } finally {
      clearTimeout(timeout);
    }
  }
}
