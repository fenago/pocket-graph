/** pocket-graph schema (lane WP2): compile a schema, check nodes and edges, quarantine what doesn't fit. */
export { defineSchema, schemaProblems, relFits, relsBetween, SchemaDefinitionError } from './define';
export { checkDerived, checkOne, quarantineId, violationText, SchemaViolationError, type CheckOpts, type CheckResult } from './check';
