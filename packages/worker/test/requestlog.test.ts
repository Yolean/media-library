import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { agentClass, refererHost } from '../src/requestlog.ts';

describe('request log classes', () => {
  it('tells mail proxies, Outlook, automated clients and browsers apart, coarsely', () => {
    const cases: Array<[string | null, string]> = [
      ['Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)', 'gmail-proxy'],
      ['YahooMailProxy; https://help.yahoo.com/kb/yahoo-mail-proxy-SLN28749.html', 'yahoo-proxy'],
      ['Mozilla/4.0 (compatible; ms-office; MSOffice 16)', 'outlook'],
      ['Microsoft Office/16.0 (Windows NT 10.0; Microsoft Outlook 16.0.17928; Pro)', 'outlook'],
      ['Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', 'automated'],
      ['Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)', 'automated'],
      ['curl/8.7.1', 'automated'],
      ['node', 'automated'],
      ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)', 'browser'],
      ['SomethingElse/1.0', 'other'],
      ['', 'none'],
      [null, 'none'],
    ];
    for (const [ua, agent] of cases) assert.equal(agentClass(ua), agent, String(ua));
  });

  it('keeps only the host of a Referer', () => {
    assert.equal(refererHost('https://mail.google.com/mail/u/0/#inbox/abc'), 'mail.google.com');
    assert.equal(refererHost('not a url'), undefined);
    assert.equal(refererHost(null), undefined);
  });
});
