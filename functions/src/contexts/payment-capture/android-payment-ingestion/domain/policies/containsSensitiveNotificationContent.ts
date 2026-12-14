/** 파싱에 실패한 원문도 인증·접근 정보가 섞이면 진단에 남기지 않는다. */
export function containsSensitiveNotificationContent(text: string): boolean {
  const normalized = text.normalize("NFKC").replace(/[\s\p{Cf}]/gu, "");
  return /인증|비밀번호|암호|보안코드|보안번호|본인확인|일회용|로그인|OTP|passcode|password|verification|securitycode|one[-_]?timecode|hca-shortcut\.v\d+\.|bearer/iu.test(normalized);
}
