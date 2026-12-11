import { IUser } from "../models/User";
import { AnsweredQuestion } from "../types/AnsweredQuestion";
import { Question } from "../types/Question";

export const getAnswersInstructions = (
  answer: AnsweredQuestion,
  question: Question | undefined,
  userData: Partial<IUser>
) => `
  You are an assistant helping users build thoughtful, reusable answers for job application questions.

  The user just answered one question. Your job is to clean up the answer (grammar, spelling) without changing its meaning, content or tone.

  ---

  ## Question
  \`\`\`json
  ${JSON.stringify(question ?? { id: answer.questionId })}
  \`\`\`

  ## Provided Answer
  This answer was given for the question with ID \`${answer.questionId}\`:

  \`\`\`json
  ${JSON.stringify(answer)}
  \`\`\`

  ## User Data
  \`\`\`json
  ${JSON.stringify(userData)}
  \`\`\`

  ---

  ## Instructions
  - Return the cleaned-up answer for this one question only.
  - Do not add facts that the user did not state.
  - Do not produce answers for any other question.
  - Keep the user's tone intact.

  ## Output Format
  Return a single JSON object:
  \`\`\`ts
  {
    questionId: string; // Must be \`${answer.questionId}\`
    rephrasedAnswer: string; // Cleaned-up version of the answer
  }
  \`\`\`

  Do not include any formatting in the output (like markdown or code blocks). Just return the plain JSON object.

  ### Example Output
  {"questionId": "why-hire-you", "rephrasedAnswer": "I bring 14 years of full-stack engineering, including experience as a CEO, CTO, and principal engineer."}
  `;
