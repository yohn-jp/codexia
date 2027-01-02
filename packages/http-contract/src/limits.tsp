import "./limits.js";

namespace Codexia.Http;

// Values live in `@codexia/contracts/limits`; each decorator applies them as standard TypeSpec constraints.
extern dec documentTitleLength(target: TypeSpec.Reflection.ModelProperty);
extern dec literalSearchQueryLength(target: TypeSpec.Reflection.ModelProperty);
extern dec nativeOperationText(target: TypeSpec.Reflection.Scalar);
extern dec nativeChangeSetOperations(target: TypeSpec.Reflection.ModelProperty);
extern dec activeDocumentItems(target: TypeSpec.Reflection.ModelProperty);
