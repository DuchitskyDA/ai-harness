import type { Register } from './renderer.d.ts';
import { registerAnswers } from './answers.ts';

export const register: Register = (on) => {
  registerAnswers(on);
};
