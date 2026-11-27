import { interfaceDigest, type EnumCase, type ErrorItem, type EventItem, type FunctionItem, type Param, type Snapshot, type TypeItem } from "../../src/snapshot.ts";

/** Compact builders for synthetic snapshots. Everything built here is synthetic. */

export const fn = (name: string, inputs: readonly (readonly [string, string])[], output?: string): FunctionItem => ({
  name,
  inputs: inputs.map(([inputName, type]): Param => ({ name: inputName, type })),
  outputs: output === undefined ? [] : [output],
});

export const struct = (name: string, fields: readonly (readonly [string, string])[]): TypeItem => ({
  name,
  kind: "struct",
  fields: fields.map(([fieldName, type]): Param => ({ name: fieldName, type })),
});

export const union = (name: string, cases: readonly (readonly [string, ...string[]])[]): TypeItem => ({
  name,
  kind: "union",
  cases: cases.map(([caseName, ...types]) => ({ name: caseName, types })),
});

export const enumOf = (name: string, cases: readonly (readonly [string, number])[]): TypeItem => ({
  name,
  kind: "enum",
  cases: cases.map(([caseName, value]): EnumCase => ({ name: caseName, value })),
});

export const errorOf = (name: string, cases: readonly (readonly [string, number])[]): ErrorItem => ({
  name,
  cases: cases.map(([caseName, value]): EnumCase => ({ name: caseName, value })),
});

export const event = (name: string, topics: readonly string[], params: readonly (readonly [string, string, "topic" | "data"])[] = []): EventItem => ({
  name,
  prefixTopics: topics,
  dataFormat: "single-value",
  params: params.map(([paramName, type, location]) => ({ name: paramName, type, location })),
});

export function snap(parts: Partial<Snapshot> = {}): Snapshot {
  return { functions: [], types: [], errors: [], events: [], ...parts };
}

export const digestOf = interfaceDigest;
