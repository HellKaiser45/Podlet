/// <reference types="bun" />
import { describe, test, expect } from 'bun:test';
import { highlightCode, renderMarkdown } from './markdown';

describe('highlightCode', () => {
  test('unregistered "plaintext" language does not throw and returns escaped text', () => {
    const code = '<script>alert("x")&</script>';
    let out = '';
    expect(() => {
      out = highlightCode(code, 'plaintext');
    }).not.toThrow();
    expect(out).toContain('&lt;script&gt;');
    expect(out).toContain('&amp;');
    expect(out).not.toContain('<script>');
  });

  test('missing language does not throw and returns escaped text', () => {
    let out = '';
    expect(() => {
      out = highlightCode('a < b & c > d');
    }).not.toThrow();
    expect(out).toBe('a &lt; b &amp; c &gt; d');
  });

  test('unknown language "cobol" does not throw and returns escaped text', () => {
    let out = '';
    expect(() => {
      out = highlightCode('DISPLAY "<hi>&".', 'cobol');
    }).not.toThrow();
    expect(out).toContain('&lt;hi&gt;&amp;');
    expect(out).not.toContain('hljs-');
  });

  test('typescript is highlighted with hljs span classes', () => {
    const out = highlightCode('const x: number = 1;', 'typescript');
    expect(out).toContain('hljs-keyword');
  });

  test('typescript alias "ts" highlights the same as the full name', () => {
    const code = 'const x: number = 1;';
    const aliased = highlightCode(code, 'ts');
    expect(aliased).toContain('hljs-keyword');
    expect(aliased).toBe(highlightCode(code, 'typescript'));
  });
});

describe('renderMarkdown', () => {
  test('a plaintext fence and a fence with no language do not throw', () => {
    const source = [
      '```plaintext',
      'const plain = 1;',
      '```',
      '',
      '```',
      'no language here',
      '```',
    ].join('\n');

    let out = '';
    expect(() => {
      out = renderMarkdown(source);
    }).not.toThrow();
    expect(typeof out).toBe('string');
    expect(out).toContain('const plain = 1;');
    expect(out).toContain('no language here');
  });

  test('HTML in the plaintext fallback is escaped, not raw', () => {
    const source = [
      '```plaintext',
      '<script>alert("pwned")</script>',
      '```',
    ].join('\n');

    const out = renderMarkdown(source);
    expect(out).toContain('&lt;script&gt;');
    expect(out).not.toContain('<script>alert');
  });
});
