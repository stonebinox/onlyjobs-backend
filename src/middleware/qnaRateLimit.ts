import { Request, Response, NextFunction } from "express";

const WINDOW_MS = 60 * 60 * 1000;
const MAX_REQUESTS = 150;
const SWEEP_EVERY = 500;

// Sliding window: userId -> timestamps (ms) of accepted requests, oldest first.
const hits = new Map<string, number[]>();
let sinceSweep = 0;

const prune = (timestamps: number[], cutoff: number): number[] => {
  let i = 0;
  while (i < timestamps.length && timestamps[i] <= cutoff) i++;
  return i === 0 ? timestamps : timestamps.slice(i);
};

const sweep = (cutoff: number): void => {
  for (const [id, timestamps] of hits) {
    const kept = prune(timestamps, cutoff);
    if (kept.length === 0) hits.delete(id);
    else if (kept !== timestamps) hits.set(id, kept);
  }
};

export const qnaLimiter = (
  req: Request,
  res: Response,
  next: NextFunction,
): void => {
  const now = Date.now();
  const cutoff = now - WINDOW_MS;
  const userId = req.user!.id;

  if (++sinceSweep >= SWEEP_EVERY) {
    sinceSweep = 0;
    sweep(cutoff);
  }

  const timestamps = prune(hits.get(userId) ?? [], cutoff);

  if (timestamps.length >= MAX_REQUESTS) {
    hits.set(userId, timestamps);
    res.setHeader(
      "Retry-After",
      String(Math.max(1, Math.ceil((timestamps[0] + WINDOW_MS - now) / 1000))),
    );
    res.status(429).json({
      message:
        "You've answered a lot of questions in the last hour. Please take a break and try again later.",
    });
    return;
  }

  timestamps.push(now);
  hits.set(userId, timestamps);
  next();
};
