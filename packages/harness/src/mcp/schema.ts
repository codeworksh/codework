/** Property names every provider accepts: Anthropic rejects a whole request with a tool schema that has another. */
const PROPERTY_NAME = /^[a-zA-Z0-9_.-]{1,64}$/;

/**
 * Whether every property name in the input schema, at any depth, is one LLM tool APIs accept.
 * A tool with another name (`$vectorSearch`, `StartTime<`) cannot be declared to the model.
 */
export const isMcpInputSchemaDeclarable = (schema: unknown): boolean => {
	// The server's schema is wire input of any JSON shape.
	if (Array.isArray(schema)) return schema.every(isMcpInputSchemaDeclarable);
	if (typeof schema !== "object" || schema === null) return true;
	return Object.entries(schema).every(([key, value]) => {
		if (key === "properties" && typeof value === "object" && value !== null && !Array.isArray(value)) {
			return Object.entries(value).every(
				([name, property]) => PROPERTY_NAME.test(name) && isMcpInputSchemaDeclarable(property),
			);
		}
		return (
			key === "const" ||
			key === "enum" ||
			key === "default" ||
			key === "examples" ||
			isMcpInputSchemaDeclarable(value)
		);
	});
};
