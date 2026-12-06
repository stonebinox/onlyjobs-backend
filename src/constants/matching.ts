// Default minimum match score. Single source for the User schema default and every
// fallback for a missing/null preferences.minScore (use `??`, never `||`: 0 is valid).
export const DEFAULT_MIN_SCORE = 60;
