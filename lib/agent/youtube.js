'use strict';
/**
 * youtube.js — deterministic YouTube channel-creation route.
 *
 * Live defect 2026-12-13: user said «اعملي قناة يوتيوب من الصفر
 * ولو لقيت قناة اخرج منها واعملي واحدة جديدة». The model had no
 * fixed route, kept navigating youtube.com/create_channel (which
 * redirects to the EXISTING channel when one exists) and opening
 * more YouTube tabs, stuck on the Youssef Sanan channel page.
 *
 * Facts this encodes:
 * - /create_channel only creates when the Google account has NO
 *   channel; with an existing channel it redirects to that channel.
 * - A second/new channel on the same Google account is a Brand
 *   Account channel, created from youtube.com/channel_switcher
 *   («إنشاء قناة جديدة» / "Create a new channel"). That IS
 *   "leaving" the old channel — switch away, never sign out,
 *   never delete the old channel unless explicitly ordered.
 * - One tab only: all steps in the same browser tab via
 *   browser.navigate; open.url for YouTube is rerouted there.
 */

const CHANNEL_SWITCHER = 'https://www.youtube.com/channel_switcher';
const CREATE_CHANNEL = 'https://www.youtube.com/create_channel';

/** Does the task ask to create a (new) YouTube channel? */
function wantsNewChannel(taskText) {
  const t = String(taskText || '');
  if (!/(يوتيوب|youtube)/i.test(t)) return false;
  return /(قناة|قناه)\s*(جديدة|جديده|جديد)?\s*(من الصفر)?/i.test(t) &&
    (/(اعمل|اعملي|انشئ|أنشئ|إنشاء|انشاء)\s+(لي\s+)?(قناة|قناه)/i.test(t) ||
     /(قناة|قناه)\s+(جديدة|جديده|جديد)/i.test(t) ||
     /(قناة|قناه)[^.]{0,20}من الصفر/i.test(t) ||
     /\b(create|make|start)\s+(a\s+)?(new\s+)?(youtube\s+)?channel\b/i.test(t) ||
     /\bnew\s+(youtube\s+)?channel\b/i.test(t));
}

/** User said leave/exit the existing channel if one exists. */
function wantsLeaveExisting(taskText) {
  return /(اخرج منها|أخرج منها|سيبها|سيب القناة|اتركها|leave|exit|switch away)/i.test(String(taskText || ''));
}

/**
 * Classify a YouTube page from url + visible text.
 * -> {state, channelName?, next}
 * states: signin | existing_channel | channel_switcher |
 *         create_form | channel_home | other
 */
function classifyPage(url, text) {
  const u = String(url || '');
  const t = String(text || '');
  if (/accounts\.google\.com/i.test(u)) {
    return { state: 'signin', next: 'browser.waitSignIn — user signs in himself, then resume THIS task in the same tab. Never fail, never ask credentials in chat.' };
  }
  if (/youtube\.com\/channel_switcher/i.test(u)) {
    return { state: 'channel_switcher', next: 'This page lists existing channels AND «إنشاء قناة جديدة»/"Create a new channel". Click that ONCE (browser.click text), then fill the name the user chose and confirm. Do not navigate anywhere else.' };
  }
  if (/youtube\.com\/create_channel/i.test(u) &&
      /(إنشاء قناتك|create your channel|اختر اسم|choose.*name|اسم القناة|channel name)/i.test(t)) {
    return { state: 'create_form', next: 'Creation form is open. Type the channel name the user chose (ask via user.ask first if unknown), then click إنشاء/Create ONCE and verify the new channel page + URL.' };
  }
  const channelUrl = /youtube\.com\/(channel\/UC[\w-]+|@[\w.-]+)/i.test(u);
  const ownChannelMarks = /(تخصيص القناة|customize channel|إدارة الفيديوهات|manage videos|إنشاء\s*\+|your channel|قناتك)/i.test(t);
  if (channelUrl && ownChannelMarks) {
    const m = t.match(/@[\w.-]+/);
    return { state: 'existing_channel', handle: m ? m[0] : '',
      next: 'An EXISTING channel is open. If the task asked to USE this channel (upload/post on it), REUSE it — stay here, do not create anything. Only if the task asked for a NEW channel: /create_channel will only redirect back here, do NOT retry it and do NOT open new tabs; browser.navigate ONCE to ' + CHANNEL_SWITCHER + ' in this same tab, click «إنشاء قناة جديدة», ask the user the new channel name if not given. Never sign out or delete the old channel unless explicitly ordered.' };
  }
  if (/studio\.youtube\.com/i.test(u)) {
    return { state: 'studio', next: 'YouTube Studio. Upload: click إنشاء/Create -> رفع فيديو/Upload video, then browser.upload {path} with the local video file (NEVER shell or OS file picker), fill title/description/hashtags, audience = not made for kids unless told, visibility: unlisted/draft first, public ONLY with explicit user approval (browser.submit approval). Wait for processing + checks, report the real watch URL.' };
  }
  if (/(قبل الكل|accept all|reject all|رفض الكل|consent|cookies)/i.test(t) && /youtube|google/i.test(u)) {
    return { state: 'consent', next: 'Cookie/consent dialog: click رفض الكل/Reject all (or Accept if no reject) ONCE, then continue the same route.' };
  }
  if (/youtube\.com/i.test(u)) {
    return { state: 'other', next: 'On YouTube but not a creation page. For a new channel navigate ONCE (same tab) to ' + CHANNEL_SWITCHER + ' — never open.url, never new tabs, never repeat a navigation that already landed.' };
  }
  return { state: 'other', next: '' };
}

/** Fixed playbook injected into the desktop instructions. */
const PLAYBOOK = [
  'YOUTUBE NEW-CHANNEL PLAYBOOK (deterministic — follow exactly, never improvise):',
  '1) ONE TAB ONLY: use browser.navigate in the same tab for every YouTube step. NEVER open.url for youtube.com (it spawns tabs), NEVER navigate to a URL you already landed on.',
  '2) If the new channel NAME is not in the task, FIRST user.ask for it with 3 smart options; do not invent a name.',
  '3) Navigate ONCE to https://www.youtube.com/channel_switcher . Sign-in page = browser.waitSignIn pause (user signs in himself), then resume same task same tab.',
  '4) Existing channel open (e.g. a channel page with تخصيص القناة) is EXPECTED, not a failure: «اخرج منها واعمل جديدة» means switch away and create a Brand channel — never sign out, never delete the old channel. /create_channel only redirects to the existing channel; do NOT retry it.',
  '5) On channel_switcher click «إنشاء قناة جديدة»/"Create a new channel" ONCE, type the chosen name, click إنشاء/Create ONCE.',
  '6) task.note progress each stage in Arabic (لقيت قناة موجودة، بعمل قناة جديدة من نفس الحساب…). Verify the NEW channel page and report its real URL; done only with that URL.',
  '7) If a click/navigation does not change the page, READ browser.text + screenshot and take the NEXT different step — repeating the same op is a loop and is blocked.',
  '8) UPLOAD (channel+publish tasks): after the channel exists, navigate ONCE to https://studio.youtube.com , إنشاء/Create -> رفع فيديو/Upload, browser.upload {path: local video file} — NEVER shell commands or OS file-picker clicking for upload. Title/description/hashtags from the task; not-made-for-kids unless told; visibility unlisted first, public only on explicit approval. Wait processing/checks, verify watch URL, done only with channel URL + video URL.',
  '10) REUSE: if the task says upload/post on MY/existing channel («قناتي», «القناة الموجودة»), reuse the existing channel — never create a new one. Create only when a new channel was explicitly asked.',
  '9) OBSTACLES: consent dialog = Reject all once; handle/name taken = ask user for another, never loop; phone verification / CAPTCHA / OTP = pause for user (browser.waitSignIn), resume same task; daily upload limit / copyright block = report exactly, keep draft, never claim published.',
].join('\n');

module.exports = { CHANNEL_SWITCHER, CREATE_CHANNEL, wantsNewChannel, wantsLeaveExisting, classifyPage, PLAYBOOK };
