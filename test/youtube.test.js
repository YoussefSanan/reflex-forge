'use strict';
const test = require('node:test');
const assert = require('node:assert');
const yt = require('../lib/agent/youtube');
const { Browser } = require('../lib/agent/cdp');
const { DESKTOP_INSTRUCTIONS } = require('../lib/agent/loop');

test('youtube: exact owner phrasing detected', () => {
  assert.equal(yt.wantsNewChannel('خد التحكم علي جهازي واعملي قناه يوتيوب من الصفر ولو لقيت قناه موجود اخرج منها واعملي واحده جديده'), true);
  assert.equal(yt.wantsLeaveExisting('ولو لقيت قناه موجود اخرج منها'), true);
  assert.equal(yt.wantsNewChannel('افتح يوتيوب وشغل اغنية'), false);
});

test('youtube: existing Youssef Sanan channel classified, route = switcher', () => {
  const c = yt.classifyPage('https://www.youtube.com/channel/UCAbX78IBNdpIDAn5l2Yq1jw',
    'Youssef Sanan @YoussefSanan تخصيص القناة إدارة الفيديوهات');
  assert.equal(c.state, 'existing_channel');
  assert.equal(c.handle, '@YoussefSanan');
  assert.match(c.next, /channel_switcher/);
  assert.match(c.next, /do NOT retry/);
});

test('youtube: switcher / create form / signin states', () => {
  assert.equal(yt.classifyPage(yt.CHANNEL_SWITCHER, 'إنشاء قناة جديدة').state, 'channel_switcher');
  assert.equal(yt.classifyPage(yt.CREATE_CHANNEL, 'إنشاء قناتك اختر اسم').state, 'create_form');
  assert.equal(yt.classifyPage('https://accounts.google.com/signin', 'Sign in').state, 'signin');
});

test('youtube: repeat navigate deduped, no tab loop', async () => {
  const b = new Browser({ send: async () => ({}), once: async () => {} }, 's', null, null, null, false);
  b.call = async () => ({});
  b.detectChallenge = async () => ({ blocked: false });
  b.detectSignIn = async () => ({ blocked: false });
  b.url = async () => 'https://www.youtube.com/channel/UCAbX78IBNdpIDAn5l2Yq1jw';
  b.evaluate = async () => 'Youssef Sanan';
  b.text = async () => 'Youssef Sanan @YoussefSanan تخصيص القناة إدارة الفيديوهات';
  const first = await b.navigate(yt.CREATE_CHANNEL);
  assert.equal(first.youtubeState, 'existing_channel');
  const second = await b.navigate(yt.CREATE_CHANNEL);
  assert.equal(second.deduped, true);
  assert.match(second.note, /loop blocked/);
  assert.match(second.note, /channel_switcher/);
});

test('obstacle protocol + playbook in instructions', () => {
  assert.match(DESKTOP_INSTRUCTIONS, /OBSTACLE PROTOCOL/);
  assert.match(DESKTOP_INSTRUCTIONS, /NEVER repeat an op/);
  assert.match(DESKTOP_INSTRUCTIONS, /channel_switcher/);
  assert.match(DESKTOP_INSTRUCTIONS, /ONE TAB ONLY/);
  assert.match(DESKTOP_INSTRUCTIONS, /user\.ask for it/);
});

test('youtube: studio + consent states classified', () => {
  assert.equal(yt.classifyPage('https://studio.youtube.com/channel/UCx', 'إنشاء').state, 'studio');
  assert.match(yt.classifyPage('https://studio.youtube.com/', '').next, /browser\.upload/);
  assert.equal(yt.classifyPage('https://www.youtube.com/', 'Reject all Accept all').state, 'consent');
  assert.match(yt.PLAYBOOK, /browser\.upload/);
  assert.match(yt.PLAYBOOK, /unlisted first/);
});
