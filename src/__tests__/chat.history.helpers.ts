// Shared helpers for tests that drive the forced load_user_history round (onlyjobs-la0f).
// Not a test file (does not match *.test.ts).

export const HISTORY_TOOL_CALL_ID = 'tc_history';

export const historyToolCallResponse = {
  choices: [{
    message: {
      role: 'assistant' as const,
      content: null,
      tool_calls: [{
        id: HISTORY_TOOL_CALL_ID,
        type: 'function' as const,
        function: { name: 'load_user_history', arguments: '{}' },
      }],
    },
    finish_reason: 'tool_calls' as const,
  }],
};

export const plainReply = (content: string) => ({
  choices: [{
    message: { role: 'assistant' as const, content, tool_calls: undefined },
    finish_reason: 'stop' as const,
  }],
});

/** Queue: completion 1 calls load_user_history, completion 2 returns `final`. */
export function queueHistoryLookup(mockCreate: jest.Mock, final: unknown = plainReply('Test response')): void {
  mockCreate.mockResolvedValueOnce(historyToolCallResponse).mockResolvedValueOnce(final);
}

/** The tool message the model saw for load_user_history, as the raw string. */
export function historyToolMessage(mockCreate: jest.Mock): string {
  const secondCall = mockCreate.mock.calls[1];
  if (!secondCall) throw new Error('second completion was never made - lookup round did not happen');
  const msgs = secondCall[0].messages as any[];
  const tool = msgs.find((m: any) => m.role === 'tool' && m.tool_call_id === HISTORY_TOOL_CALL_ID);
  if (!tool) throw new Error('no load_user_history tool message in second completion');
  return tool.content as string;
}

export function historyPayload(mockCreate: jest.Mock): any {
  return JSON.parse(historyToolMessage(mockCreate));
}

export function systemPromptOf(mockCreate: jest.Mock, callIndex = 0): string {
  const msgs = mockCreate.mock.calls[callIndex][0].messages as any[];
  return msgs.find((m: any) => m.role === 'system').content as string;
}
