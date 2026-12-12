'use strict';
/** appmap.js — common apps by Arabic/English name -> real launch
 * target per OS + process name to VERIFY it actually opened.
 * Owner live test 2026-12-12: «افتح الاله في جهازي» ran
 * `start Calculator` -> "Windows cannot find 'Calculator'",
 * yet success was claimed. Names users say are not executables. */
const APPS = [
  { keys: ['calculator', 'calc', 'الة حاسبة', 'الالة الحاسبة', 'الاله', 'الة', 'حاسبة'], win: 'calc.exe', mac: 'Calculator', linux: 'gnome-calculator', proc: ['CalculatorApp', 'Calculator', 'gnome-calculator'] },
  { keys: ['notepad', 'مفكرة', 'المفكرة', 'نوت باد'], win: 'notepad.exe', mac: 'TextEdit', linux: 'gedit', proc: ['notepad', 'TextEdit', 'gedit'] },
  { keys: ['whatsapp', 'واتساب', 'واتس'], win: 'whatsapp:', mac: 'WhatsApp', linux: 'whatsapp', proc: ['WhatsApp'], url: 'https://web.whatsapp.com' },
  { keys: ['chrome', 'google chrome', 'كروم', 'جوجل كروم'], win: 'chrome.exe', mac: 'Google Chrome', linux: 'google-chrome', proc: ['chrome', 'Google Chrome'] },
  { keys: ['edge', 'microsoft edge', 'ايدج'], win: 'msedge.exe', mac: 'Microsoft Edge', linux: 'microsoft-edge', proc: ['msedge'] },
  { keys: ['firefox', 'فايرفوكس'], win: 'firefox.exe', mac: 'Firefox', linux: 'firefox', proc: ['firefox'] },
  { keys: ['excel', 'اكسل', 'إكسل', 'الاكسل'], win: 'excel.exe', mac: 'Microsoft Excel', linux: 'libreoffice --calc', proc: ['EXCEL', 'soffice'] },
  { keys: ['word', 'وورد', 'الوورد'], win: 'winword.exe', mac: 'Microsoft Word', linux: 'libreoffice --writer', proc: ['WINWORD', 'soffice'] },
  { keys: ['powerpoint', 'باوربوينت'], win: 'powerpnt.exe', mac: 'Microsoft PowerPoint', linux: 'libreoffice --impress', proc: ['POWERPNT', 'soffice'] },
  { keys: ['paint', 'الرسام', 'رسام'], win: 'mspaint.exe', mac: 'Preview', linux: 'gimp', proc: ['mspaint', 'gimp'] },
  { keys: ['explorer', 'files', 'file explorer', 'الملفات', 'مستكشف الملفات', 'مدير الملفات'], win: 'explorer.exe', mac: 'Finder', linux: 'nautilus', proc: ['explorer', 'Finder', 'nautilus'] },
  { keys: ['settings', 'الاعدادات', 'الإعدادات', 'اعدادات'], win: 'ms-settings:', mac: 'System Settings', linux: 'gnome-control-center', proc: ['SystemSettings', 'gnome-control-center'] },
  { keys: ['telegram', 'تيليجرام', 'تليجرام'], win: 'telegram:', mac: 'Telegram', linux: 'telegram-desktop', proc: ['Telegram'], url: 'https://web.telegram.org' },
  { keys: ['vscode', 'vs code', 'visual studio code', 'فيجوال ستوديو كود'], win: 'code.cmd', mac: 'Visual Studio Code', linux: 'code', proc: ['Code'] },
  { keys: ['spotify', 'سبوتيفاي'], win: 'spotify:', mac: 'Spotify', linux: 'spotify', proc: ['Spotify'], url: 'https://open.spotify.com' },
  { keys: ['zoom', 'زووم'], win: 'zoom.exe', mac: 'zoom.us', linux: 'zoom', proc: ['Zoom'] },
  { keys: ['teams', 'تيمز'], win: 'ms-teams.exe', mac: 'Microsoft Teams', linux: 'teams', proc: ['ms-teams', 'Teams'] },
  { keys: ['outlook', 'اوتلوك'], win: 'outlook.exe', mac: 'Microsoft Outlook', linux: 'thunderbird', proc: ['OUTLOOK', 'thunderbird'] },
  { keys: ['vlc'], win: 'vlc.exe', mac: 'VLC', linux: 'vlc', proc: ['vlc'] },
  { keys: ['photos', 'الصور'], win: 'ms-photos:', mac: 'Photos', linux: 'eog', proc: ['Photos', 'eog'] },
  { keys: ['terminal', 'cmd', 'command prompt', 'الطرفية', 'موجه الاوامر'], win: 'cmd.exe', mac: 'Terminal', linux: 'gnome-terminal', proc: ['cmd', 'Terminal', 'gnome-terminal'] },
  { keys: ['task manager', 'مدير المهام'], win: 'taskmgr.exe', mac: 'Activity Monitor', linux: 'gnome-system-monitor', proc: ['Taskmgr', 'gnome-system-monitor'] },
];
function norm(s) {
  return String(s || '').trim().toLowerCase()
    .replace(/[ً-ٰٟ]/g, '').replace(/إ|أ|آ/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
    .replace(/^ال/, '').replace(/\s+/g, ' ');
}
function resolveApp(name, platform) {
  const plat = platform || process.platform;
  const n = norm(name);
  for (const a of APPS) {
    if (a.keys.some((k) => norm(k) === n)) {
      const target = plat === 'win32' ? a.win : plat === 'darwin' ? a.mac : a.linux;
      return { known: true, name: String(name), target, proc: a.proc, url: a.url || null };
    }
  }
  return { known: false, name: String(name), target: String(name), proc: [String(name)], url: null };
}
module.exports = { APPS, resolveApp, norm };
