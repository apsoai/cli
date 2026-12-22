import * as ts from "typescript";
import { GeneratedFile } from "../../src/lib/types";

/**
 * Find a generated REST guard and its request adapter.
 * @param {GeneratedFile[]} files - The generated files.
 * @param {string} guard - The guard module name.
 * @returns {object} The source of both modules.
 */
export function restGuardSources(files: GeneratedFile[], guard: string) {
  const source = (name: string) => {
    const file = files.find((entry) => entry.path === `guards/${name}.ts`);
    if (!file) throw new Error(`Missing generated guard file: ${name}.ts`);
    return file.content;
  };
  return { guard: source(guard), request: source("request") };
}

/**
 * Load the generated REST request adapter.
 * @param {string} source - The adapter source.
 * @returns {Record<string, unknown>} The adapter exports.
 */
export function loadRestRequest(source: string): Record<string, unknown> {
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const exports = {};
  // eslint-disable-next-line no-new-func -- Run the generated REST request adapter.
  new Function("exports", js)(exports);
  return exports;
}
