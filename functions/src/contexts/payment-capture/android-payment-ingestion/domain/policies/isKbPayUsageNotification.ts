const USAGE_HEADER = /^(?:\[Web발신\]\s*)?\[KB *Pay +사용 +알림\](?=\s|$)/iu;

/** 중복 안내의 실패 진단만 제외합니다. 일반 문자나 대화에 언급된 앱 이름은 근거로 쓰지 않습니다. */
export function isKbPayUsageNotification(message: string): boolean {
  const text = message.replace(/\p{Cf}/gu, "").trim();
  if (!text.startsWith("[카드알림]")) return USAGE_HEADER.test(text);
  const [marker, title = "", ...body] = text.split(/\r\n|[\r\n\u2028\u2029]/u).map(line => line.trim());
  return marker === "[카드알림]" && (
    /^KB *Pay$/iu.test(title) || USAGE_HEADER.test(title) || USAGE_HEADER.test(body.join("\n").trim())
  );
}
