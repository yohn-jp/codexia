import { ApiError, isVersionConflict, requestErrorMessage } from '../api-error';

export function messageOf(error: unknown): string {
  if (error instanceof ApiError && isVersionConflict(error))
    return '保存先が更新されています。保護された下書きを残して競合を確認してください。';
  return requestErrorMessage(error);
}
