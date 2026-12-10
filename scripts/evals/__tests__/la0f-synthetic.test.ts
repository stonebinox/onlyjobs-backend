// The eval detects the server-run lookup from the request messages. This drives the REAL processMessage (OpenAI mocked)
// so that a change to how chatService marks that lookup fails here instead of silently skewing the eval.
jest.mock('openai', () => {
  const mockCreate = jest.fn();
  const MockConstructor = jest.fn().mockReturnValue({ chat: { completions: { create: mockCreate } } });
  (MockConstructor as any).__mockCreate = mockCreate;
  return { __esModule: true, default: MockConstructor };
});

import OpenAI from 'openai';
import mongoose from 'mongoose';
import User from '../../../src/models/User';
import { processMessage } from '../../../src/services/chatService';
import { sawSyntheticLookup } from '../la0f-judge';

const mockCreate = (OpenAI as unknown as { __mockCreate: jest.Mock }).__mockCreate;
const reply = (content: string) => ({ choices: [{ message: { role: 'assistant', content } }] });
const lookup = {
  choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'model_call', type: 'function', function: { name: 'load_user_history', arguments: '{}' } }] } }],
};

async function run(first: unknown): Promise<boolean[]> {
  const user = await User.create({ email: `synthetic-${new mongoose.Types.ObjectId()}@example.test`, password: 'hashed', name: 'S' });
  const seen: boolean[] = [];
  mockCreate.mockReset();
  mockCreate.mockImplementation(async (body: { messages: unknown }) => {
    seen.push(sawSyntheticLookup(body.messages));
    return seen.length === 1 ? first : reply('done');
  });
  await processMessage(user._id as mongoose.Types.ObjectId, 'hello');
  return seen;
}

describe('sawSyntheticLookup against the real chat loop', () => {
  it('true on the follow-up when the model ignored the forced lookup', async () => {
    expect(await run(reply('ignored the tool'))).toEqual([false, true]);
  });
  it('false when the model made the lookup call itself', async () => {
    expect(await run(lookup)).toEqual([false, false]);
  });
});
