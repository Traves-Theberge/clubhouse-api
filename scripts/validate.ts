import SwaggerParser from '@apidevtools/swagger-parser';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { compileContract, describeTools, loadSpecification, OUTPUT_SCHEMA, SPEC_FILE } from '../src/contract.js';

try {
  const spec = await loadSpecification();
  await SwaggerParser.validate(SPEC_FILE, { resolve: { external: false } });
  const operations = compileContract(spec);
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  if (!ajv.validateSchema(OUTPUT_SCHEMA)) throw new Error('Invalid MCP output schema.');
  for (const { id, operation, ai, inputSchema, validate } of operations.values()) {
    if (!operation.summary || !operation.description) throw new Error(`${id} needs a useful summary and description.`);
    if (!operation.responses || !Object.keys(operation.responses).length) throw new Error(`${id} needs documented responses.`);
    if (!ajv.validateSchema(inputSchema)) throw new Error(`${id} has an invalid request schema.`);
    const examples = inputSchema.examples ?? [];
    if (!Array.isArray(examples)) throw new Error(`${id} needs an array of request examples.`);
    const checkedExamples: readonly unknown[] = examples;
    for (const example of checkedExamples) {
      if (!validate(example)) throw new Error(`${id} has an example that violates its request schema.`);
    }
    if (ai.expose && !ai.prerequisites.length) throw new Error(`${id} needs explicit prerequisites.`);
    if (ai.readOnly && ai.destructive) throw new Error(`${id} cannot be both read-only and destructive.`);
    if (ai.expose && operation.requestBody?.content?.['multipart/form-data']) throw new Error(`${id} multipart operations must remain hidden.`);
  }
  const readonly = describeTools(operations);
  const all = describeTools(operations, true);
  process.stdout.write(`Validated OpenAPI 3.1.0: ${operations.size} unique operations; ${readonly.length} default read-only MCP tools; ${all.length - readonly.length} opt-in write tools.\n`);
} catch (error) {
  process.stderr.write(`Validation failed: ${error instanceof Error ? error.message : 'Unknown specification failure.'}\n`);
  process.exitCode = 1;
}
