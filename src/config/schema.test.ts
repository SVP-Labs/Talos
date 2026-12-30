import { describe, expect, it } from 'vitest';
import { talosConfigSchema } from './schema.js';

function messages(exclude: string[]): string[] {
  const result = talosConfigSchema.safeParse({ name: 'x', prefix: 'X', exclude });
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
}

describe('a path in talos.yml', () => {
  it('says why a backslash or a path outside the repository is refused', () => {
    expect(messages(['a\\b'])).toEqual(['must use / between directories']);
    expect(messages(['/etc'])).toEqual(['must be a path inside the repository']);
    expect(messages(['a/../../b'])).toEqual(['must be a path inside the repository']);
  });

  it('takes a path inside the repository in its canonical form', () => {
    expect(
      talosConfigSchema.parse({ name: 'x', prefix: 'X', exclude: ['./a//b/'] }).exclude,
    ).toEqual(['a/b']);
  });
});
