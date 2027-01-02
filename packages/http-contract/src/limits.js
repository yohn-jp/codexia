import {
  DOCUMENT_TITLE_MAX_LENGTH,
  LITERAL_SEARCH_QUERY_MAX_LENGTH,
  MAX_ACTIVE_DOCUMENTS_PER_PROJECT,
  NATIVE_CHANGE_SET_LIMITS,
  NATIVE_OPERATION_TEXT,
} from '@codexia/contracts/limits';
import { $doc, $maxItems, $maxLength, $minLength, $pattern, Numeric } from '@typespec/compiler';

/** Standard constraint decorators take TypeSpec numerics, not JavaScript numbers. */
const numeric = value => Numeric(String(value));

export const $decorators = {
  'Codexia.Http': {
    documentTitleLength(context, target) {
      context.call($maxLength, target, numeric(DOCUMENT_TITLE_MAX_LENGTH));
    },
    literalSearchQueryLength(context, target) {
      context.call($maxLength, target, numeric(LITERAL_SEARCH_QUERY_MAX_LENGTH));
    },
    nativeOperationText(context, target) {
      context.call($minLength, target, numeric(NATIVE_OPERATION_TEXT.minLength));
      context.call($maxLength, target, numeric(NATIVE_OPERATION_TEXT.maxLength));
      context.call($pattern, target, NATIVE_OPERATION_TEXT.pattern);
    },
    // The byte limit of the JSON array has no schema keyword; the service and the MCP input enforce it.
    nativeChangeSetOperations(context, target) {
      context.call($maxItems, target, numeric(NATIVE_CHANGE_SET_LIMITS.operations));
      const bytes = NATIVE_CHANGE_SET_LIMITS.operationsJsonBytes.toLocaleString('en-US');
      context.call(
        $doc,
        target,
        `Every command targets the path project; native write identities are unique, and operations are limited to ${bytes} UTF-8 JSON bytes.`,
      );
    },
    activeDocumentItems(context, target) {
      context.call($maxItems, target, numeric(MAX_ACTIVE_DOCUMENTS_PER_PROJECT));
    },
  },
};
