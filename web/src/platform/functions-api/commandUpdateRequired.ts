export const COMMAND_UPDATE_REQUIRED_EVENT = 'household-account:command-update-required';
export const COMMAND_UPDATE_REQUIRED_MESSAGE =
  '이 버전에서는 저장할 수 없습니다. 입력한 내용을 따로 보관한 뒤 앱을 갱신해 주세요.';

export function isCommandUpdateRequired(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'UPDATE_REQUIRED';
}
