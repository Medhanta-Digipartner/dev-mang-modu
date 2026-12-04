import { describe, expect, it } from 'vitest';
import { trendLink } from '../web/src/trendlink.js';

describe('R10-2 Historian trend link in a description', () => {
  it('finds the https link on its own line', () => {
    const t = 'Pressure high.\n\nOpen the trend in Historian: https://historian.example.test/trend?tag=PT-1&from=1';
    expect(trendLink(t)).toEqual({ before: 'Pressure high.\n\nOpen the trend in Historian: ', url: 'https://historian.example.test/trend?tag=PT-1&from=1', after: '' });
  });
  it('leaves everything else as text', () => {
    expect(trendLink('See https://example.test for more')).toBeNull();
    expect(trendLink('Open the trend in Historian: http://historian.example.test/x')).toBeNull();
    expect(trendLink('Open the trend in Historian: javascript:alert(1)')).toBeNull();
    expect(trendLink('Open the trend in Historian: https://a.test/"><script>')).toBeNull();
  });
});
