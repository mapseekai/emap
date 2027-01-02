import { expectTypeOf } from 'vitest';
import type { OperationCalls } from '../../../src/runtime/contracts';
import { describeAgentTools, invokeAgentTool, parseAgentRequest } from '../../../src/runtime/ai';
import type { AgentRequest } from '../../../src/runtime/ai';

declare const operations: OperationCalls;
expectTypeOf(describeAgentTools(operations)[0]!.version).toEqualTypeOf<number>();
expectTypeOf(parseAgentRequest({})).toEqualTypeOf<AgentRequest>();
expectTypeOf(invokeAgentTool(operations, {})).resolves.toMatchTypeOf<{
  runId: string;
  value: unknown;
}>();
